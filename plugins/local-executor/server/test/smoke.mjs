/**
 * End-to-end smoke test. No real models needed:
 *   - fake LM Studio and fake mlx_lm.server HTTP endpoints
 *   - fake `opencode`, `mlx_lm.server`, `mlx_lm.generate` binaries on PATH
 *   - drives server.mjs over real MCP stdio (initialize → tools/list → tools/call)
 *   - runs scripts/verify-diff.mjs against a throwaway git repo
 *
 * Run: npm test   (from the plugin root)
 */
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { mkdir, writeFile, chmod, mkdtemp, rm, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(here, "..", "..");
const serverPath = path.join(pluginRoot, "server", "server.mjs");
const hookPath = path.join(pluginRoot, "scripts", "verify-diff.mjs");

const LMS_PORT = 41234;
const MLX_PORT = 41235;
const MLX_MANAGED_PORT = 41236;

const tmp = await mkdtemp(path.join(os.tmpdir(), "local-exec-smoke-"));
const stateDir = path.join(tmp, "state");
const fakebin = path.join(tmp, "bin");
await mkdir(fakebin, { recursive: true });

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${detail ? " — " + detail : ""}`);
  if (!ok) failures++;
};

/* ---------- fake OpenAI-compatible endpoint factory ---------- */
function fakeOpenAI(port, models, tag) {
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/v1/models") {
        res.end(JSON.stringify({ object: "list", data: models.map((id) => ({ id, object: "model" })) }));
      } else if (req.url === "/v1/chat/completions") {
        const parsed = JSON.parse(body);
        res.end(JSON.stringify({
          choices: [{ message: { content: `${tag}(${parsed.model}): ${parsed.messages.at(-1).content.slice(0, 60)}` } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }));
      } else { res.statusCode = 404; res.end("{}"); }
    });
  });
  return new Promise((r) => srv.listen(port, "127.0.0.1", () => r(srv)));
}

const fakeLms = await fakeOpenAI(LMS_PORT, ["openai/gpt-oss-120b", "bonsai-27b"], "LMS");
const fakeMlx = await fakeOpenAI(MLX_PORT, ["mlx-community/fake-model-4bit"], "MLX");

/* ---------- fake binaries ---------- */
// fake mlx_lm.server: a tiny OpenAI-compatible server on --port that stays up until killed
await writeFile(path.join(fakebin, "fake-mlx-server.mjs"), `
import http from "node:http";
const a = process.argv.slice(2); const port = Number(a[a.indexOf("--port") + 1]); const model = a[a.indexOf("--model") + 1];
setTimeout(() => {
  http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/models") res.end(JSON.stringify({ data: [{ id: model }] }));
    else res.end(JSON.stringify({ choices: [{ message: { content: "managed-ok" } }] }));
  }).listen(port, "127.0.0.1", () => console.log("fake mlx_lm.server listening", port));
}, 1500); // simulate load time
`);
const IS_WIN = process.platform === "win32";
// On Windows, extensionless bash fakes cannot be spawned (ENOENT), so use
// Node fakes behind .cmd shims and point the *_BIN env vars at the shims.
// On POSIX keep the bash fakes on PATH as before.
const fakeEnv = {};
if (IS_WIN) {
  const shim = (name, script) => {
    const cmd = path.join(fakebin, `${name}.cmd`);
    return writeFile(cmd, `@node "%~dp0${script}" %*\r\n`);
  };
  await writeFile(path.join(fakebin, "opencode-fake.mjs"), `if (process.argv[2] === "--version") { console.log("0.0.0-fake"); process.exit(0); }\nconsole.log("FAKE-OPENCODE args:", process.argv.slice(2).join(" "));\nconsole.log("cwd:", process.cwd());\n`);
  await writeFile(path.join(fakebin, "generate-fake.mjs"), `let prompt = "";\nprocess.stdin.on("data", (d) => (prompt += d)).on("end", () => {\n  const model = process.argv[3] ?? "";\n  console.log("==========");\n  console.log("GEN-CLI(model=" + model + "): " + prompt.slice(0, 40));\n  console.log("==========");\n  console.log("Prompt: 12 tokens, 100.0 tokens-per-sec");\n  console.log("Generation: 8 tokens, 20.0 tokens-per-sec");\n  console.log("Peak memory: 1.0 GB");\n});\n`);
  await shim("opencode", "opencode-fake.mjs");
  await shim("mlx_lm.generate", "generate-fake.mjs");
  await shim("mlx_lm.server", "fake-mlx-server.mjs");
  fakeEnv.OPENCODE_BIN = path.join(fakebin, "opencode.cmd");
  fakeEnv.MLX_GENERATE_BIN = path.join(fakebin, "mlx_lm.generate.cmd");
  fakeEnv.MLX_SERVER_BIN = path.join(fakebin, "mlx_lm.server.cmd");
} else {
  await writeFile(path.join(fakebin, "opencode"), `#!/bin/bash\nif [ "$1" = "--version" ]; then echo "0.0.0-fake"; exit 0; fi\necho "FAKE-OPENCODE args: $@"\necho "cwd: $(pwd)"\n`);
  await writeFile(path.join(fakebin, "mlx_lm.generate"), `#!/bin/bash
PROMPT=$(cat)
echo "=========="
echo "GEN-CLI(model=$2): \${PROMPT:0:40}"
echo "=========="
echo "Prompt: 12 tokens, 100.0 tokens-per-sec"
echo "Generation: 8 tokens, 20.0 tokens-per-sec"
echo "Peak memory: 1.0 GB"
`);
  await writeFile(path.join(fakebin, "mlx_lm.server"), `#!/bin/bash\nexec node "${path.join(fakebin, "fake-mlx-server.mjs")}" "$@"\n`);
  for (const f of ["opencode", "mlx_lm.generate", "mlx_lm.server"]) await chmod(path.join(fakebin, f), 0o755);
}

/* ---------- drive the MCP server over stdio ---------- */
const child = spawn("node", [serverPath], {
  cwd: pluginRoot,
  env: {
    ...process.env,
    PATH: `${fakebin}${path.delimiter}${process.env.PATH}`,
    ...fakeEnv,
    LMSTUDIO_BASE_URL: `http://127.0.0.1:${LMS_PORT}/v1`,
    MLX_BASE_URL: `http://127.0.0.1:${MLX_MANAGED_PORT}/v1`, // start unreachable; mlx_server start brings it up
    LOCAL_EXEC_STATE_DIR: stateDir,
    LOCAL_EXEC_ALLOW_MLX: "1", // exercise MLX tools against fakes on Windows, where real mlx-lm is unavailable
    OPENCODE_MODEL: "lmstudio/openai/gpt-oss-120b",
    LMSTUDIO_MODEL: "",
    MLX_MODEL: "",
  },
});
let buf = "";
const pending = new Map();
child.stdout.on("data", (d) => {
  buf += d;
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id != null && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  }
});
child.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));

let nextId = 1;
function rpc(method, params, timeoutMs = 30000) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    setTimeout(() => reject(new Error(`timeout on ${method}`)), timeoutMs);
  });
}
const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
const call = async (name, args = {}, timeoutMs) => {
  const r = await rpc("tools/call", { name, arguments: args }, timeoutMs);
  return { text: r.result?.content?.[0]?.text ?? "", isError: r.result?.isError === true, raw: r };
};

const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
check("initialize", init.result?.serverInfo?.name === "local-executor", JSON.stringify(init.result?.serverInfo));
notify("notifications/initialized", {});

const tools = await rpc("tools/list", {});
const names = tools.result.tools.map((t) => t.name).sort();
const expected = ["delegate_to_lmstudio", "delegate_to_mlx", "delegate_to_opencode", "lmstudio_models", "local_stats", "local_status", "mlx_models", "mlx_server"];
check("tools/list", JSON.stringify(names) === JSON.stringify(expected), names.join(", "));

// LM Studio
let r = await call("lmstudio_models");
check("lmstudio_models", !r.isError && r.text.includes("bonsai-27b"), r.text.replace(/\n/g, " | "));
r = await call("delegate_to_lmstudio", { task: "Say hi", files: [path.join(pluginRoot, "package.json")] });
check("delegate_to_lmstudio (first loaded model, files inlined)", !r.isError && r.text.includes("LMS(openai/gpt-oss-120b)"), r.text.split("\n")[0]);
check("ledger footer on result (exact usage)", r.text.includes("📊 Session: 1 delegation ·") && r.text.includes("~15 tokens handled locally") && !r.text.includes("estimated"), r.text.split("\n").at(-1));
const outFile = path.join(tmp, "out", "result.txt");
r = await call("delegate_to_lmstudio", { task: "write it", model: "bonsai-27b", output_file: outFile });
check("delegate_to_lmstudio output_file", !r.isError && r.text.startsWith("Wrote ") && r.text.includes(outFile), r.text.split("\n")[0]);

// OpenCode
r = await call("delegate_to_opencode", { task: "do the thing", directory: tmp, timeout_sec: 30 });
check("delegate_to_opencode", !r.isError && r.text.includes("FAKE-OPENCODE args: run -m lmstudio/openai/gpt-oss-120b do the thing"), r.text.split("\n")[0]);
check("opencode marks ledger as estimated", r.text.includes("(some figures estimated)"), r.text.split("\n").at(-1));
r = await call("delegate_to_opencode", { task: "x", directory: "/nope/nope" });
check("delegate_to_opencode bad dir → isError", r.isError, r.text);

// MLX: unreachable first
r = await call("mlx_models");
check("mlx_models unreachable → isError + hint", r.isError && r.text.includes("mlx_server"), r.text.split("\n")[0]);
r = await call("mlx_server", { action: "status" });
check("mlx_server status (down)", !r.isError && r.text.includes("NOT reachable"), r.text.split("\n")[0]);

// MLX: cli mode (no server)
r = await call("delegate_to_mlx", { task: "Convert this", mode: "cli", model: "mlx-community/fake-4bit", timeout_sec: 30 });
check("delegate_to_mlx mode=cli parses mlx_lm.generate output", !r.isError && r.text.includes("GEN-CLI(model=mlx-community/fake-4bit)") && !r.text.includes("Peak memory"), r.text.replace(/\n/g, " | "));
check("delegate_to_mlx cli reads exact token stats", r.text.includes("(12 in / 8 out"), r.text.split("\n")[0]);
r = await call("delegate_to_mlx", { task: "x", mode: "cli" });
check("delegate_to_mlx cli without model → isError", r.isError && r.text.includes("needs a `model`"), r.text.split("\n")[0]);

// MLX: managed server lifecycle
r = await call("mlx_server", { action: "start", model: "mlx-community/managed-4bit", startup_timeout_sec: 30 }, 60000);
check("mlx_server start", !r.isError && r.text.includes("up at") && r.text.includes("managed-4bit"), r.text.split("\n")[0]);
r = await call("mlx_server", { action: "status" });
check("mlx_server status (up, pid alive)", !r.isError && r.text.includes("reachable") && r.text.includes("alive"), r.text.replace(/\n/g, " | "));
r = await call("mlx_models");
check("mlx_models after start", !r.isError && r.text.includes("managed-4bit"), r.text.replace(/\n/g, " | "));
r = await call("delegate_to_mlx", { task: "hello" });
check("delegate_to_mlx server mode", !r.isError && r.text.includes("managed-ok"), r.text.replace(/\n/g, " | "));
r = await call("mlx_server", { action: "start", model: "other" });
check("mlx_server start while running → no-op", !r.isError && r.text.includes("already answering"), r.text.split("\n")[0]);
r = await call("mlx_server", { action: "stop" }, 30000);
check("mlx_server stop", !r.isError && r.text.startsWith("Stopped"), r.text);
r = await call("mlx_server", { action: "status" });
check("mlx_server status (down again)", !r.isError && r.text.includes("NOT reachable"), r.text.split("\n")[0]);

// Point the server at the always-up fake MLX endpoint via a second instance? Simpler: local_status covers both.
r = await call("local_status");
check("local_status", !r.isError && r.text.includes("✅ LM Studio") && r.text.includes("❌ MLX") && r.text.includes("✅ OpenCode"), r.text.replace(/\n/g, " | "));

// Session switch: flag file → server refuses; local_status reflects it
await mkdir(stateDir, { recursive: true });
await writeFile(path.join(stateDir, "delegation.off"), "off\n");
r = await call("delegate_to_lmstudio", { task: "blocked?" });
check("gate: delegate_to_lmstudio refused while OFF", r.isError && r.text.includes("OFF for this session"), r.text.split("\n")[0]);
r = await call("delegate_to_opencode", { task: "blocked?", directory: tmp });
check("gate: delegate_to_opencode refused while OFF", r.isError && r.text.includes("OFF"), r.text.split("\n")[0]);
r = await call("local_status");
check("local_status shows OFF", r.text.includes("⛔ Delegation: OFF"), r.text.split("\n")[0]);
await rm(path.join(stateDir, "delegation.off"));
r = await call("delegate_to_lmstudio", { task: "unblocked" });
check("gate: works again after flag removed", !r.isError && r.text.includes("LMS("), r.text.split("\n")[0]);

// Ledger
r = await call("local_stats");
check("local_stats session", !r.isError && /delegations: \d+/.test(r.text) && r.text.includes("by tool:") && r.text.includes("delegate_to_opencode") && r.text.includes("(est.)"), r.text.replace(/\n/g, " | ").slice(0, 160));
const ledgerLines = (await readFile(path.join(stateDir, "ledger.jsonl"), "utf8")).trim().split("\n");
const ledgerN = Number(r.text.match(/delegations: (\d+)/)[1]);
check("ledger.jsonl has one line per delegation", ledgerLines.length === ledgerN, `${ledgerLines.length} lines vs ${ledgerN} reported`);
const first = JSON.parse(ledgerLines[0]);
check("ledger entry shape", first.tool === "delegate_to_lmstudio" && first.local_prompt === 10 && first.local_completion === 5 && first.estimated === false && typeof first.returned_tokens === "number", JSON.stringify(first));
r = await call("local_stats", { scope: "all" });
check("local_stats all", !r.isError && r.text.includes("All time (1 session)") && r.text.includes("(current)"), r.text.split("\n")[0]);

child.kill();
fakeLms.close();
fakeMlx.close();

/* ---------- hook script: verify-diff.mjs ---------- */
const repo = path.join(tmp, "repo");
await mkdir(repo, { recursive: true });
execFileSync("git", ["-C", repo, "init", "-q"]);
execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-q", "-m", "init"]);
await writeFile(path.join(repo, "a.txt"), "hello\n");
execFileSync("git", ["-C", repo, "add", "a.txt"]);
execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "a"]);
await writeFile(path.join(repo, "a.txt"), "hello world\n");
await writeFile(path.join(repo, "b.txt"), "new\n");

const hookInput = JSON.stringify({
  hook_event_name: "PostToolUse",
  tool_name: "mcp__plugin_local-executor_exec__delegate_to_opencode",
  tool_input: { task: "x", directory: repo },
  tool_response: { content: [{ type: "text", text: "ok" }] },
});
const hookOut = execFileSync("node", [hookPath], { input: hookInput }).toString();
let hookJson = null;
try { hookJson = JSON.parse(hookOut); } catch {}
const ctx = hookJson?.hookSpecificOutput?.additionalContext ?? "";
check("verify-diff hook emits additionalContext with status + diffstat", ctx.includes("M a.txt") && ctx.includes("?? b.txt") && ctx.includes("1 file changed"), ctx.replace(/\n/g, " | ").slice(0, 200));

const noopOut = execFileSync("node", [hookPath], { input: JSON.stringify({ tool_name: "Read", tool_input: {} }) }).toString();
check("verify-diff hook is silent for other tools", noopOut.trim() === "", JSON.stringify(noopOut));

/* ---------- toggle / gate / session-start / stats scripts ---------- */
const scriptEnv = { ...process.env, LOCAL_EXEC_STATE_DIR: stateDir };
const runScript = (name, input = "") => execFileSync("node", [path.join(pluginRoot, "scripts", name)], { input, env: scriptEnv }).toString();
const gateInput = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "mcp__plugin_local-executor_exec__delegate_to_mlx", tool_input: {} });

check("toggle off", runScript("toggle.mjs", "").length > 0 && execFileSync("node", [path.join(pluginRoot, "scripts", "toggle.mjs"), "off"], { env: scriptEnv }).toString().includes("OFF"));
let gate = runScript("delegation-gate.mjs", gateInput);
let gateJson = null; try { gateJson = JSON.parse(gate); } catch {}
check("gate hook denies while OFF", gateJson?.hookSpecificOutput?.permissionDecision === "deny" && gateJson.hookSpecificOutput.permissionDecisionReason.includes("/local-executor:on"), gate.slice(0, 120));
check("gate hook ignores other tools", runScript("delegation-gate.mjs", JSON.stringify({ tool_name: "Bash" })).trim() === "");
let ss = runScript("session-start.mjs", JSON.stringify({ hook_event_name: "SessionStart", source: "resume" }));
check("session-start on resume warns while OFF, keeps flag", ss.includes("OFF") && existsSync(path.join(stateDir, "delegation.off")), ss.slice(0, 80));
ss = runScript("session-start.mjs", JSON.stringify({ hook_event_name: "SessionStart", source: "startup" }));
check("session-start on startup clears flag silently", ss.trim() === "" && !existsSync(path.join(stateDir, "delegation.off")), JSON.stringify(ss));
gate = runScript("delegation-gate.mjs", gateInput);
check("gate hook silent when ON", gate.trim() === "", JSON.stringify(gate));
check("toggle on/status", execFileSync("node", [path.join(pluginRoot, "scripts", "toggle.mjs"), "on"], { env: scriptEnv }).toString().includes("ON") && runScript("toggle.mjs").includes("🟢"));
const statsOut = runScript("stats.mjs");
check("stats.mjs prints latest + all time", statsOut.includes("Latest session (") && statsOut.includes("All time (1 session)") && statsOut.includes("delegate_to_mlx"), statsOut.split("\n")[0]);

await rm(tmp, { recursive: true, force: true });

if (failures) { console.log(`\n${failures} SMOKE TEST(S) FAILED`); process.exit(1); }
console.log("\nALL SMOKE TESTS PASSED");
process.exit(0);
