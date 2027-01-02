#!/usr/bin/env node
/**
 * local-executor — MCP server
 *
 * Claude Code stays the orchestrator; this server gives it local executors:
 *
 *   OpenCode  (agentic — edits files, runs commands)      delegate_to_opencode
 *   LM Studio (OpenAI-compatible server, :1234)          delegate_to_lmstudio, lmstudio_models
 *   MLX       (mlx-lm's OpenAI-compatible server, :8080) delegate_to_mlx, mlx_models, mlx_server
 *   Status    (what's reachable / what was saved)        local_status, local_stats
 *
 * Session switch: if <state dir>/delegation.off exists (written by /local-executor:off), every
 * delegate_to_* tool refuses. The PreToolUse hook enforces the same flag at the harness level.
 *
 * Token ledger: every delegation is recorded (exact usage where the backend reports it) and
 * each result ends with a running session total. `local_stats` prints the breakdown.
 *
 * Config (env, all optional — the plugin's userConfig fills these in):
 *   LMSTUDIO_BASE_URL     default http://localhost:1234/v1
 *   LMSTUDIO_MODEL        default: first model returned by /v1/models
 *   MLX_BASE_URL          default http://127.0.0.1:8080/v1   (mlx_lm.server)
 *   MLX_MODEL             default: whatever mlx_lm.server was started with
 *   MLX_SERVER_BIN        default "mlx_lm.server"   (pip/uv install mlx-lm)
 *   MLX_GENERATE_BIN      default "mlx_lm.generate"
 *   LOCAL_EXEC_STATE_DIR  flag + ledger + managed-server pid/log (default CLAUDE_PLUGIN_DATA, else $TMPDIR/local-executor)
 *   MLX_STATE_DIR         override for the mlx pid/log dir (default <state dir>/mlx)
 *   OPENCODE_MODEL        default model ref for opencode, e.g. lmstudio/openai/gpt-oss-120b or mlx/<model>
 *   OPENCODE_BIN          default "opencode"
 *   OPENCODE_ATTACH_URL   optional, e.g. http://localhost:4096 (reuses a warm `opencode serve`)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFile, writeFile, appendFile, stat, mkdir, unlink, open } from "node:fs/promises";
import { spawn, execFileSync } from "node:child_process";
import path from "node:path";
import { stateDir, offFlagPath, ledgerPath } from "../scripts/lib/state.mjs";
import { estTokens, summarize, footer, formatSummary, readLedger, groupBySession } from "../scripts/lib/ledger.mjs";

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

const env = (k, d = null) => {
  const v = process.env[k];
  return v == null || v.trim() === "" || v.includes("${") ? d : v.trim();
};

// Windows: spawning .cmd/.bat shims (npm-installed opencode, venv entry
// points) without a shell throws EINVAL on modern Node. Native .exe files
// spawn directly; shims go through cmd.exe with args pre-quoted (shell:true
// alone concatenates args unescaped).
const IS_WIN = process.platform === "win32";
const cmdQuote = (a) => /[\s"&|<>^%!()]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a;
function spawnShell(bin, args, opts) {
  if (!IS_WIN || /\.(exe|com|msi)$/i.test(bin)) return spawn(bin, args, opts);
  return spawn(bin, args.map(cmdQuote), { ...opts, shell: true });
}

const STATE_DIR = stateDir();
const OFF_FLAG = offFlagPath();
const LEDGER_FILE = ledgerPath();

const BACKENDS = {
  lmstudio: {
    key: "lmstudio",
    label: "LM Studio",
    baseUrl: env("LMSTUDIO_BASE_URL", "http://localhost:1234/v1").replace(/\/$/, ""),
    model: env("LMSTUDIO_MODEL"),
    startHint: "Start it in LM Studio → Developer tab → Start Server (and load a model).",
  },
  mlx: {
    key: "mlx",
    label: "MLX (mlx_lm.server)",
    baseUrl: env("MLX_BASE_URL", "http://127.0.0.1:8080/v1").replace(/\/$/, ""),
    model: env("MLX_MODEL"),
    startHint:
      "Start it with the `mlx_server` tool (action: \"start\", model: \"<hf-repo-or-local-path>\") " +
      "or manually: `mlx_lm.server --model <model> --port 8080`.",
  },
};

const OPENCODE = {
  bin: env("OPENCODE_BIN", "opencode"),
  model: env("OPENCODE_MODEL"),
  attachUrl: env("OPENCODE_ATTACH_URL"),
};

const MLX = {
  serverBin: env("MLX_SERVER_BIN", "mlx_lm.server"),
  generateBin: env("MLX_GENERATE_BIN", "mlx_lm.generate"),
  stateDir: env("MLX_STATE_DIR", path.join(STATE_DIR, "mlx")),
};
MLX.pidFile = path.join(MLX.stateDir, "mlx-server.pid");
MLX.logFile = path.join(MLX.stateDir, "mlx-server.log");

const MAX_RETURN_CHARS = 60_000; // cap what flows back into the orchestrator's context

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const text = (t) => ({ content: [{ type: "text", text: t }] });
const errText = (t) => ({ isError: true, content: [{ type: "text", text: t }] });

function tail(s, n = MAX_RETURN_CHARS) {
  if (s.length <= n) return s;
  return `[... truncated ${s.length - n} chars ...]\n` + s.slice(-n);
}

/** Kill a child and, on Windows, its whole tree (shell wrappers orphan children). */
function killTree(child) {
  if (!child?.pid) return;
  if (IS_WIN) {
    try { execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  } else {
    try { child.kill("SIGKILL"); } catch {}
  }
}

/** MLX (mlx-lm) is Apple Silicon only. On Windows, say so plainly instead of
 *  failing with a misleading "install mlx-lm" hint. The smoke test sets
 *  LOCAL_EXEC_ALLOW_MLX=1 to exercise the MLX tools against fakes. */
function mlxWindowsErr() {
  if (!IS_WIN || process.env.LOCAL_EXEC_ALLOW_MLX === "1") return null;
  return errText(
    "MLX is not available on Windows — mlx-lm runs on Apple Silicon only. " +
      "Use delegate_to_lmstudio (LM Studio) or delegate_to_opencode instead."
  );
}
/** Session switch — refuse delegation while the off-flag exists. */
async function delegationGate() {
  try {
    await stat(OFF_FLAG);
    return errText(
      `Local delegation is OFF for this session (flag: ${OFF_FLAG}). ` +
        `Do the task yourself, or ask the user to run /local-executor:on.`
    );
  } catch {
    return null;
  }
}

/* ---- token ledger ---- */
const SESSION_ID = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
const sessionEntries = [];

async function record(entry) {
  const e = { ts: new Date().toISOString(), session: SESSION_ID, ...entry };
  sessionEntries.push(e);
  try {
    await mkdir(STATE_DIR, { recursive: true });
    await appendFile(LEDGER_FILE, JSON.stringify(e) + "\n", "utf8");
  } catch (err) {
    console.error(`local-executor: could not write ledger: ${err.message}`);
  }
  return footer(summarize(sessionEntries));
}

/** Append the running session total to a tool result and log the delegation. */
async function withLedger(res, meta) {
  const body = res.content[0].text;
  const foot = await record({ ...meta, returned_tokens: estTokens(body) });
  res.content[0].text = `${body}\n\n${foot}`;
  return res;
}

async function apiFetch(backend, route, init = {}, timeoutMs = 15_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${backend.baseUrl}${route}`, { ...init, signal: ctrl.signal });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`${backend.label} ${res.status} ${res.statusText}: ${body.slice(0, 500)}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function listModels(backend) {
  const data = await apiFetch(backend, "/models");
  return (data?.data ?? []).map((m) => m.id).filter(Boolean);
}

async function resolveModel(backend, explicit) {
  if (explicit) return explicit;
  if (backend.model) return backend.model;
  const ids = await listModels(backend);
  if (!ids.length) throw new Error(`No model loaded on ${backend.label}. Load one (or set ${backend.key.toUpperCase()}_MODEL).`);
  return ids[0];
}

async function buildUserContent(task, files) {
  if (!files?.length) return task;
  const blocks = [];
  for (const f of files) {
    const p = path.resolve(f);
    const content = await readFile(p, "utf8").catch((e) => {
      throw new Error(`Cannot read ${p}: ${e.message}`);
    });
    blocks.push(`<file path="${p}">\n${content}\n</file>`);
  }
  return `${task}\n\n${blocks.join("\n\n")}`;
}

function unreachableHint(backend, e) {
  return /fetch failed|ECONNREFUSED|abort|ENOTFOUND/i.test(String(e?.message))
    ? `\n\nIs ${backend.label} running at ${backend.baseUrl}? ${backend.startHint}`
    : "";
}

async function finishCompletion({ modelLabel, completion, usage, output_file }) {
  if (output_file) {
    const outPath = path.resolve(output_file);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, completion, "utf8");
    return text(
      `Wrote ${completion.length} chars from ${modelLabel}${usage} to ${outPath}.\n\n` +
        `Preview:\n${completion.slice(0, 1500)}${completion.length > 1500 ? "\n[...]" : ""}\n\n` +
        `Next step for orchestrator: read/verify that file before using it.`
    );
  }
  return text(`[${modelLabel}${usage}]\n\n${tail(completion)}`);
}

/** One chat completion against an OpenAI-compatible backend (LM Studio or mlx_lm.server). */
async function completeViaServer(backend, toolName, { task, files, system, model, temperature, max_tokens, output_file, timeout_sec }) {
  const modelId = await resolveModel(backend, model);
  const userContent = await buildUserContent(task, files);

  const messages = [];
  if (system) messages.push({ role: "system", content: system });
  messages.push({ role: "user", content: userContent });

  const body = { model: modelId, messages, temperature: temperature ?? 0.2, stream: false };
  if (max_tokens) body.max_tokens = max_tokens;

  const started = Date.now();
  const data = await apiFetch(
    backend,
    "/chat/completions",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
    (timeout_sec ?? 600) * 1000
  );
  const seconds = (Date.now() - started) / 1000;

  const completion = data?.choices?.[0]?.message?.content ?? "";
  const u = data?.usage;
  const exact = Number.isFinite(u?.prompt_tokens) && Number.isFinite(u?.completion_tokens);
  const usage = exact ? ` (${u.prompt_tokens} in / ${u.completion_tokens} out)` : "";

  const res = await finishCompletion({ modelLabel: `${backend.key}:${modelId}`, completion, usage, output_file });
  return withLedger(res, {
    tool: toolName,
    model: `${backend.key}:${modelId}`,
    local_prompt: exact ? u.prompt_tokens : estTokens(system ?? "") + estTokens(userContent),
    local_completion: exact ? u.completion_tokens : estTokens(completion),
    estimated: !exact,
    seconds,
  });
}

function runProcess(bin, args, { cwd, stdin, timeoutMs, env: extraEnv } = {}) {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let timedOut = false;
    const started = Date.now();
    const child = spawnShell(bin, args, {
      cwd,
      env: { ...process.env, ...(extraEnv ?? {}) },
      stdio: [stdin != null ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);

    child.stdout.on("data", (d) => { out += d; if (out.length > 400_000) out = out.slice(-400_000); });
    child.stderr.on("data", (d) => { err += d; if (err.length > 100_000) err = err.slice(-100_000); });
    child.on("error", (e) => { clearTimeout(timer); resolve({ launchError: e, out, err, code: null, timedOut, secs: 0 }); });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ launchError: null, out, err, code, timedOut, secs: (Date.now() - started) / 1000 });
    });
    if (stdin != null) { child.stdin.end(stdin); }
  });
}

/* ------------------------------------------------------------------ */
/* Shared schema for the two "single completion" tools                 */
/* ------------------------------------------------------------------ */

const completionSchema = {
  task: z.string().describe("The instruction. State the exact output format (e.g. 'output only the Swift file, no prose, no fences')."),
  files: z.array(z.string()).optional().describe("Absolute paths of files to inline into the prompt as context."),
  system: z.string().optional().describe("Optional system prompt."),
  temperature: z.number().min(0).max(2).optional().describe("Default 0.2 (deterministic-ish for code)."),
  max_tokens: z.number().int().positive().optional().describe("Optional cap on generated tokens."),
  output_file: z.string().optional().describe("If set, write the completion to this absolute path and return only a short confirmation + preview."),
  timeout_sec: z.number().int().min(10).max(3600).optional().describe("Default 600 (big local models are slow)."),
};

const server = new McpServer({ name: "local-executor", version: "1.3.0" });

/* ------------------------------------------------------------------ */
/* Tool: OpenCode as agentic executor                                  */
/* ------------------------------------------------------------------ */
server.registerTool(
  "delegate_to_opencode",
  {
    title: "Delegate to OpenCode (local agentic executor)",
    description:
      "Run a coding task through OpenCode headlessly (`opencode run`) on a local model. " +
      "OpenCode can read/edit files and run commands inside `directory` — use this for mechanical " +
      "implementation work: bulk renames, boilerplate, test scaffolds, applying a written spec. " +
      "Write the task as a tight, unambiguous spec with explicit acceptance criteria; the local " +
      "model does not infer intent. Review the resulting diff afterwards (git diff).",
    inputSchema: {
      task: z.string().describe("Full task spec. Be explicit: files to touch, exact behavior, acceptance criteria, what NOT to change."),
      directory: z.string().describe("Absolute path to the project/working directory OpenCode should operate in."),
      model: z.string().optional().describe("OpenCode model ref as provider/model (e.g. lmstudio/openai/gpt-oss-120b or mlx/<model>). Defaults to OPENCODE_MODEL."),
      continue_session: z.boolean().optional().describe("Continue OpenCode's previous session in this directory (adds -c) for follow-up fixes."),
      timeout_sec: z.number().int().min(30).max(7200).optional().describe("Kill the run after this many seconds. Default 900."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  async ({ task, directory, model, continue_session, timeout_sec }) => {
    const off = await delegationGate();
    if (off) return off;

    const cwd = path.resolve(directory);
    try {
      const st = await stat(cwd);
      if (!st.isDirectory()) return errText(`Not a directory: ${cwd}`);
    } catch {
      return errText(`Directory does not exist: ${cwd}`);
    }

    const modelRef = model || OPENCODE.model;
    const args = ["run"];
    if (modelRef) args.push("-m", modelRef);
    if (continue_session) args.push("-c");
    if (OPENCODE.attachUrl) args.push("--attach", OPENCODE.attachUrl);
    args.push(task);

    const r = await runProcess(OPENCODE.bin, args, { cwd, timeoutMs: (timeout_sec ?? 900) * 1000 });
    if (r.launchError) {
      return errText(
        `Failed to launch \`${OPENCODE.bin}\`: ${r.launchError.message}\n` +
          `Is OpenCode installed and on PATH? ` +
          (IS_WIN ? `(npm i -g opencode-ai)` : `(brew install sst/tap/opencode or npm i -g opencode-ai)`)
      );
    }
    const header = r.timedOut
      ? `⚠️ OpenCode killed after ${timeout_sec ?? 900}s timeout. Partial output below — verify repo state with git status/diff.`
      : `OpenCode exited ${r.code} in ${Math.round(r.secs)}s (model: ${modelRef ?? "opencode default"}, cwd: ${cwd}).`;
    const body = [header, "", "--- output ---", tail(r.out.trim() || "(no stdout)")];
    if (r.code !== 0 && r.err.trim()) body.push("", "--- stderr ---", tail(r.err.trim(), 10_000));
    body.push("", `Next step for orchestrator: run \`git -C ${cwd} diff\` (or inspect changed files) and verify against the acceptance criteria before accepting.`);

    const res = r.code === 0 || r.timedOut ? text(body.join("\n")) : errText(body.join("\n"));
    // OpenCode doesn't expose its token usage through `opencode run`; estimate from what went in/out.
    return withLedger(res, {
      tool: "delegate_to_opencode",
      model: modelRef ?? "opencode default",
      local_prompt: estTokens(task),
      local_completion: estTokens(r.out),
      estimated: true,
      seconds: r.secs,
    });
  }
);

/* ------------------------------------------------------------------ */
/* Tool: LM Studio single completion                                   */
/* ------------------------------------------------------------------ */
server.registerTool(
  "delegate_to_lmstudio",
  {
    title: "Delegate to LM Studio (local model, single completion)",
    description:
      "Send one prompt to the model loaded in LM Studio and return its completion. No tools, no file " +
      "editing — pure text in/out. Use for bounded transforms: generate/convert code from an exact spec, " +
      "summarize or document provided files, produce test data, translate formats. Pass source files via " +
      "`files` (contents are inlined) and specify the EXACT output format. Use `output_file` to write " +
      "large results straight to disk instead of returning them.",
    inputSchema: {
      ...completionSchema,
      model: z.string().optional().describe("LM Studio model id (from /v1/models). Defaults to LMSTUDIO_MODEL, else first loaded model."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async (args) => {
    const off = await delegationGate();
    if (off) return off;
    try {
      return await completeViaServer(BACKENDS.lmstudio, "delegate_to_lmstudio", args);
    } catch (e) {
      return errText(`delegate_to_lmstudio failed: ${e.message}${unreachableHint(BACKENDS.lmstudio, e)}`);
    }
  }
);

server.registerTool(
  "lmstudio_models",
  {
    title: "List LM Studio models",
    description: "List model ids currently available on the LM Studio server (GET /v1/models). Use to pick the `model` arg for delegate_to_lmstudio.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => {
    try {
      const ids = await listModels(BACKENDS.lmstudio);
      return text(ids.length ? `Models on ${BACKENDS.lmstudio.baseUrl}:\n- ${ids.join("\n- ")}` : `LM Studio reachable at ${BACKENDS.lmstudio.baseUrl} but no models loaded.`);
    } catch (e) {
      return errText(`Cannot reach LM Studio at ${BACKENDS.lmstudio.baseUrl}: ${e.message}\n${BACKENDS.lmstudio.startHint}`);
    }
  }
);

/* ------------------------------------------------------------------ */
/* Tool: MLX single completion (server mode or direct CLI mode)        */
/* ------------------------------------------------------------------ */

/** Direct generation with `mlx_lm.generate` — no server needed, but weights reload every call. */
async function completeViaMlxCli({ task, files, system, model, temperature, max_tokens, output_file, timeout_sec }) {
  const modelId = model || BACKENDS.mlx.model;
  if (!modelId) throw new Error("mode \"cli\" needs a `model` (HF repo like mlx-community/... or a local path), or set MLX_MODEL.");

  const prompt = await buildUserContent(task, files);
  const args = ["--model", modelId, "--prompt", "-", "--max-tokens", String(max_tokens ?? 4096), "--temp", String(temperature ?? 0.2)];
  if (system) args.push("--system-prompt", system);

  const r = await runProcess(MLX.generateBin, args, { stdin: prompt, timeoutMs: (timeout_sec ?? 600) * 1000 });
  if (r.launchError) {
    throw new Error(`Failed to launch \`${MLX.generateBin}\`: ${r.launchError.message}. Install with \`pip install mlx-lm\` (or \`uv tool install mlx-lm\`), or set MLX_GENERATE_BIN.`);
  }
  if (r.timedOut) throw new Error(`mlx_lm.generate killed after ${timeout_sec ?? 600}s.`);
  if (r.code !== 0) throw new Error(`mlx_lm.generate exited ${r.code}:\n${tail(r.err.trim(), 4000)}`);

  // mlx_lm.generate (verbose) prints: ========== / text / ========== / Prompt: N tokens… / Generation: N tokens… / Peak memory…
  const promptTok = Number(r.out.match(/^Prompt:\s+(\d+)\s+tokens/m)?.[1]);
  const genTok = Number(r.out.match(/^Generation:\s+(\d+)\s+tokens/m)?.[1]);
  const exact = Number.isFinite(promptTok) && Number.isFinite(genTok);

  let completion = r.out;
  const parts = completion.split(/^=+\s*$/m);
  if (parts.length >= 3) completion = parts[1];
  completion = completion
    .split("\n")
    .filter((l) => !/^(Prompt|Generation|Peak memory):/.test(l))
    .join("\n")
    .trim();

  const usage = exact ? ` (${promptTok} in / ${genTok} out, ${Math.round(r.secs)}s)` : ` (${Math.round(r.secs)}s)`;
  const res = await finishCompletion({ modelLabel: `mlx-cli:${modelId}`, completion, usage, output_file });
  return withLedger(res, {
    tool: "delegate_to_mlx",
    model: `mlx-cli:${modelId}`,
    local_prompt: exact ? promptTok : estTokens(system ?? "") + estTokens(prompt),
    local_completion: exact ? genTok : estTokens(completion),
    estimated: !exact,
    seconds: r.secs,
  });
}

server.registerTool(
  "delegate_to_mlx",
  {
    title: "Delegate to MLX (Apple Silicon, single completion)",
    description:
      "Send one prompt to an MLX model via mlx-lm and return its completion. Same contract as " +
      "delegate_to_lmstudio (pure text in/out, `files` inlined, `output_file` for big results). " +
      "mode \"server\" (default) talks to mlx_lm.server's OpenAI-compatible endpoint — fast, weights stay " +
      "resident; start it with `mlx_server`. mode \"cli\" runs `mlx_lm.generate` directly — no server " +
      "needed but the model reloads on every call, so only for one-offs.",
    inputSchema: {
      ...completionSchema,
      model: z.string().optional().describe("MLX model: HF repo (e.g. mlx-community/…) or local path. server mode: defaults to MLX_MODEL, else the model the server was started with. cli mode: required unless MLX_MODEL is set."),
      mode: z.enum(["server", "cli"]).optional().describe("Default \"server\"."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async ({ mode, ...args }) => {
    const off = await delegationGate();
    if (off) return off;
    const win = mlxWindowsErr();
    if (win) return win;
    try {
      if (mode === "cli") return await completeViaMlxCli(args);
      return await completeViaServer(BACKENDS.mlx, "delegate_to_mlx", args);
    } catch (e) {
      const hint = mode === "cli" ? "" : unreachableHint(BACKENDS.mlx, e);
      return errText(`delegate_to_mlx failed: ${e.message}${hint}`);
    }
  }
);

server.registerTool(
  "mlx_models",
  {
    title: "List MLX server models",
    description: "List model ids on the mlx_lm.server endpoint (GET /v1/models). Use to confirm what `delegate_to_mlx` will hit.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => {
    const win = mlxWindowsErr();
    if (win) return win;
    try {
      const ids = await listModels(BACKENDS.mlx);
      return text(ids.length ? `Models on ${BACKENDS.mlx.baseUrl}:\n- ${ids.join("\n- ")}` : `MLX server reachable at ${BACKENDS.mlx.baseUrl} but reports no models.`);
    } catch (e) {
      return errText(`Cannot reach MLX server at ${BACKENDS.mlx.baseUrl}: ${e.message}\n${BACKENDS.mlx.startHint}`);
    }
  }
);

/* ------------------------------------------------------------------ */
/* Tool: manage a mlx_lm.server process (start / status / stop)        */
/* ------------------------------------------------------------------ */

async function readPid() {
  try {
    const pid = parseInt(await readFile(MLX.pidFile, "utf8"), 10);
    return Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function serverReachable() {
  try { return { ok: true, models: await listModels(BACKENDS.mlx) }; } catch (e) { return { ok: false, error: e.message }; }
}

async function logTail(n = 3000) {
  try { return tail((await readFile(MLX.logFile, "utf8")).trim(), n); } catch { return "(no log yet)"; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

server.registerTool(
  "mlx_server",
  {
    title: "Manage mlx_lm.server",
    description:
      "Start, check, or stop a local `mlx_lm.server` process (the OpenAI-compatible MLX endpoint that " +
      "delegate_to_mlx uses). `start` loads `model` (HF repo like mlx-community/… or a local path) and " +
      "waits until /v1/models answers — large models can take minutes to load. The process is detached and " +
      "survives this MCP server; `stop` uses the recorded pid.",
    inputSchema: {
      action: z.enum(["start", "status", "stop"]),
      model: z.string().optional().describe("For start: model to load. Defaults to MLX_MODEL."),
      extra_args: z.array(z.string()).optional().describe("For start: extra flags passed through to mlx_lm.server (e.g. [\"--trust-remote-code\"])."),
      startup_timeout_sec: z.number().int().min(5).max(1800).optional().describe("For start: how long to wait for the server to answer. Default 300."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ action, model, extra_args, startup_timeout_sec }) => {
    const url = new URL(BACKENDS.mlx.baseUrl);
    const host = url.hostname;
    const port = url.port || "8080";

    if (action === "status") {
      const pid = await readPid();
      const reach = await serverReachable();
      return text(
        `MLX server at ${BACKENDS.mlx.baseUrl}: ${reach.ok ? "reachable" : "NOT reachable"}` +
          (reach.ok ? `\nModels: ${reach.models.join(", ") || "(none reported)"}` : `\n${reach.error}`) +
          `\nManaged pid: ${pid ? `${pid} (${pidAlive(pid) ? "alive" : "dead"})` : "none"}` +
          `\nLog: ${MLX.logFile}`
      );
    }

    if (action === "stop") {
      const pid = await readPid();
      if (!pid || !pidAlive(pid)) {
        await unlink(MLX.pidFile).catch(() => {});
        const reach = await serverReachable();
        return text(reach.ok
          ? `No managed mlx_lm.server pid, but something answers at ${BACKENDS.mlx.baseUrl} — it was started outside this tool; stop it manually.`
          : "No managed mlx_lm.server running.");
      }
      try {
        // On Windows, process.kill only terminates the direct child — a .cmd
        // or script launcher would orphan the real server. Kill the tree.
        if (IS_WIN) {
          execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
        } else {
          process.kill(pid, "SIGTERM");
        }
      } catch {}
      for (let i = 0; i < 20 && pidAlive(pid); i++) await sleep(500);
      if (pidAlive(pid)) killTree({ pid });
      await unlink(MLX.pidFile).catch(() => {});
      return text(`Stopped mlx_lm.server (pid ${pid}).`);
    }

    // action === "start"
    const win = mlxWindowsErr();
    if (win) return win;
    const reach = await serverReachable();
    if (reach.ok) {
      return text(`mlx_lm.server already answering at ${BACKENDS.mlx.baseUrl} (models: ${reach.models.join(", ") || "none reported"}). Stop it first to load a different model.`);
    }
    const modelId = model || BACKENDS.mlx.model;
    if (!modelId) return errText("start needs a `model` (HF repo like mlx-community/… or a local path), or set MLX_MODEL.");

    await mkdir(MLX.stateDir, { recursive: true });
    const logFh = await open(MLX.logFile, "w");
    const args = ["--model", modelId, "--host", host, "--port", String(port), ...(extra_args ?? [])];

    let child;
    try {
      child = spawnShell(MLX.serverBin, args, { detached: true, stdio: ["ignore", logFh.fd, logFh.fd], env: process.env });
    } catch (e) {
      await logFh.close();
      return errText(`Failed to launch \`${MLX.serverBin}\`: ${e.message}`);
    }
    const launchFailed = new Promise((resolve) => {
      child.on("error", (e) => resolve(`Failed to launch \`${MLX.serverBin}\`: ${e.message}. Install with \`pip install mlx-lm\` (or \`uv tool install mlx-lm\`), or set MLX_SERVER_BIN.`));
      child.on("exit", (code) => resolve(`mlx_lm.server exited early (code ${code}).`));
    });
    child.unref();
    await logFh.close();
    if (child.pid) await writeFile(MLX.pidFile, String(child.pid), "utf8");

    const deadline = Date.now() + (startup_timeout_sec ?? 300) * 1000;
    while (Date.now() < deadline) {
      const failed = await Promise.race([launchFailed, sleep(2000).then(() => null)]);
      if (failed) {
        await unlink(MLX.pidFile).catch(() => {});
        return errText(`${failed}\n\n--- log tail ---\n${await logTail()}`);
      }
      const r = await serverReachable();
      if (r.ok) {
        return text(`mlx_lm.server up at ${BACKENDS.mlx.baseUrl} (pid ${child.pid}, model ${modelId}).\nModels reported: ${r.models.join(", ") || "(none)"}\nLog: ${MLX.logFile}`);
      }
    }
    return errText(
      `mlx_lm.server (pid ${child.pid}) did not answer within ${startup_timeout_sec ?? 300}s — it may still be loading a large model. ` +
        `Check with action "status" later, or stop it.\n\n--- log tail ---\n${await logTail()}`
    );
  }
);

/* ------------------------------------------------------------------ */
/* Tool: what's reachable right now                                    */
/* ------------------------------------------------------------------ */
server.registerTool(
  "local_status",
  {
    title: "Local executor status",
    description: "Check which local backends are reachable right now (LM Studio, MLX server, OpenCode binary), which models they expose, and whether delegation is switched on for this session. Call this before delegating if unsure what is running.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => {
    const lines = [];
    const off = await delegationGate();
    lines.push(off ? "⛔ Delegation: OFF for this session (/local-executor:on to re-enable)" : "🟢 Delegation: on");
    for (const b of [BACKENDS.lmstudio]) {
      try {
        const ids = await listModels(b);
        lines.push(`✅ ${b.label} — ${b.baseUrl} — models: ${ids.join(", ") || "(none loaded)"}${b.model ? ` — default: ${b.model}` : ""}`);
      } catch (e) {
        lines.push(`❌ ${b.label} — ${b.baseUrl} — ${e.message.split("\n")[0]}`);
      }
    }
    if (IS_WIN && process.env.LOCAL_EXEC_ALLOW_MLX !== "1") {
      lines.push("⏭️ MLX — not supported on Windows (Apple Silicon only) — use LM Studio / OpenCode");
    } else {
      try {
        const ids = await listModels(BACKENDS.mlx);
        lines.push(`✅ ${BACKENDS.mlx.label} — ${BACKENDS.mlx.baseUrl} — models: ${ids.join(", ") || "(none loaded)"}${BACKENDS.mlx.model ? ` — default: ${BACKENDS.mlx.model}` : ""}`);
      } catch (e) {
        lines.push(`❌ ${BACKENDS.mlx.label} — ${BACKENDS.mlx.baseUrl} — ${e.message.split("\n")[0]}`);
      }
    }
    const oc = await new Promise((resolve) => {
      const c = spawnShell(OPENCODE.bin, ["--version"], { timeout: 10_000 });
      let out = "";
      c.stdout.on("data", (d) => (out += d));
      c.on("error", () => resolve(null));
      c.on("close", (code) => resolve(code === 0 ? out.trim() : null));
    });
    lines.push(oc
      ? `✅ OpenCode — ${OPENCODE.bin} ${oc}${OPENCODE.model ? ` — default model: ${OPENCODE.model}` : " — no OPENCODE_MODEL set"}${OPENCODE.attachUrl ? ` — attach: ${OPENCODE.attachUrl}` : ""}`
      : `❌ OpenCode — \`${OPENCODE.bin}\` not found on PATH`);
    return text(lines.join("\n"));
  }
);

/* ------------------------------------------------------------------ */
/* Tool: token ledger                                                  */
/* ------------------------------------------------------------------ */
server.registerTool(
  "local_stats",
  {
    title: "Local delegation token stats",
    description:
      "Report how much work was routed to local models: tokens handled locally (exact where the backend reports usage, " +
      "estimated for OpenCode), tokens returned into Claude's context, and the net kept out. scope \"session\" (default) " +
      "covers this Claude Code session; \"all\" reads the persisted ledger across sessions.",
    inputSchema: {
      scope: z.enum(["session", "all"]).optional().describe("Default \"session\"."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ scope }) => {
    if (scope !== "all") {
      return text(formatSummary("This session", summarize(sessionEntries)) + `\n\nLedger file: ${LEDGER_FILE}`);
    }
    const entries = readLedger(LEDGER_FILE);
    const sessions = groupBySession(entries);
    const out = [formatSummary(`All time (${sessions.size} session${sessions.size === 1 ? "" : "s"})`, summarize(entries)), ""];
    const recent = [...sessions.entries()].slice(-5);
    if (recent.length) {
      out.push("Recent sessions:");
      for (const [id, es] of recent) {
        const s = summarize(es);
        out.push(`  ${id}${id === SESSION_ID ? " (current)" : ""}: ${s.n} delegation${s.n === 1 ? "" : "s"}, ~${s.local >= 1000 ? (s.local / 1000).toFixed(1) + "k" : s.local} local, net ≈ ${s.net >= 1000 ? (s.net / 1000).toFixed(1) + "k" : s.net}`);
      }
    }
    out.push("", `Ledger file: ${LEDGER_FILE}`);
    return text(out.join("\n"));
  }
);

/* ------------------------------------------------------------------ */

await server.connect(new StdioServerTransport());
console.error(
  `local-executor MCP up — LM Studio: ${BACKENDS.lmstudio.baseUrl}, MLX: ${BACKENDS.mlx.baseUrl}, OpenCode: ${OPENCODE.bin}${OPENCODE.model ? " (" + OPENCODE.model + ")" : ""}, state: ${STATE_DIR}`
);
