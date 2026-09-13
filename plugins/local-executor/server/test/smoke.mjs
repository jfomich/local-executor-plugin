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
import { mkdir, writeFile, chmod, mkdtemp, rm } from "node:fs/promises";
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
await writeFile(path.join(fakebin, "opencode"), `#!/bin/bash\nif [ "$1" = "--version" ]; then echo "0.0.0-fake"; exit 0; fi\necho "FAKE-OPENCODE args: $@"\necho "cwd: $(pwd)"\n`);

// fake mlx_lm.generate: reads prompt from stdin, prints in mlx_lm's verbose format
await writeFile(path.join(fakebin, "mlx_lm.generate"), `#!/bin/bash
PROMPT=$(cat)
echo "=========="
echo "GEN-CLI(model=$2): \${PROMPT:0:40}"
echo "=========="
echo "Prompt: 12 tokens, 100.0 tokens-per-sec"
echo "Generation: 8 tokens, 20.0 tokens-per-sec"
echo "Peak memory: 1.0 GB"
`);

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
await writeFile(path.join(fakebin, "mlx_lm.server"), `#!/bin/bash\nexec node "${path.join(fakebin, "fake-mlx-server.mjs")}" "$@"\n`);
for (const f of ["opencode", "mlx_lm.generate", "mlx_lm.server"]) await chmod(path.join(fakebin, f), 0o755);

/* ---------- drive the MCP server over stdio ---------- */
const child = spawn("node", [serverPath], {
  cwd: pluginRoot,
  env: {
    ...process.env,
    PATH: `${fakebin}:${process.env.PATH}`,
    LMSTUDIO_BASE_URL: `http://127.0.0.1:${LMS_PORT}/v1`,
    MLX_BASE_URL: `http://127.0.0.1:${MLX_MANAGED_PORT}/v1`, // start unreachable; mlx_server start brings it up
    MLX_STATE_DIR: path.join(tmp, "state"),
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
const expected = ["delegate_to_lmstudio", "delegate_to_mlx", "delegate_to_opencode", "lmstudio_models", "local_status", "mlx_models", "mlx_server"];
check("tools/list", JSON.stringify(names) === JSON.stringify(expected), names.join(", "));

// LM Studio
let r = await call("lmstudio_models");
check("lmstudio_models", !r.isError && r.text.includes("bonsai-27b"), r.text.replace(/\n/g, " | "));
r = await call("delegate_to_lmstudio", { task: "Say hi", files: [path.join(pluginRoot, "package.json")] });
check("delegate_to_lmstudio (first loaded model, files inlined)", !r.isError && r.text.includes("LMS(openai/gpt-oss-120b)"), r.text.split("\n")[0]);
const outFile = path.join(tmp, "out", "result.txt");
r = await call("delegate_to_lmstudio", { task: "write it", model: "bonsai-27b", output_file: outFile });
check("delegate_to_lmstudio output_file", !r.isError && r.text.startsWith("Wrote ") && r.text.includes(outFile), r.text.split("\n")[0]);

// OpenCode
r = await call("delegate_to_opencode", { task: "do the thing", directory: tmp, timeout_sec: 30 });
check("delegate_to_opencode", !r.isError && r.text.includes("FAKE-OPENCODE args: run -m lmstudio/openai/gpt-oss-120b do the thing"), r.text.split("\n")[0]);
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

await rm(tmp, { recursive: true, force: true });

if (failures) { console.log(`\n${failures} SMOKE TEST(S) FAILED`); process.exit(1); }
console.log("\nALL SMOKE TESTS PASSED");
process.exit(0);
