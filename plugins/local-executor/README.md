# local-executor — Claude Code plugin

Claude Code stays the orchestrator (planning, specs, review). This plugin gives it local executors for the mechanical work, so your subscription tokens go to judgment and your Mac's unified memory goes to the grind.

| Component | What it does |
|---|---|
| **MCP server** (`server/server.mjs`) | 7 tools bridging Claude Code to OpenCode, LM Studio, and Apple MLX (`mlx-lm`) |
| **Skill** `local-delegation` | The delegation policy — when to hand off, which backend, how to write the spec, how to verify. Loads automatically when relevant. |
| **Agent** `local-executor` | A Sonnet subagent that runs the full spec → delegate → verify → report loop in its own context, so executor output never floods the main window |
| **Hook** `PostToolUse` | After every `delegate_to_opencode` call, injects `git status` + `git diff --stat` for the directory the executor touched |

## Backends

| Backend | Tools | What it is |
|---|---|---|
| **OpenCode** | `delegate_to_opencode` | The agentic executor. `opencode run` headlessly in a directory on a local model — it actually edits files and runs commands. |
| **LM Studio** | `delegate_to_lmstudio`, `lmstudio_models` | One completion from LM Studio's OpenAI-compatible server (`localhost:1234/v1`). Pure text in/out. |
| **MLX** | `delegate_to_mlx`, `mlx_models`, `mlx_server` | Same contract as LM Studio but straight against `mlx-lm`. `mlx_server` starts/stops a managed `mlx_lm.server`; `delegate_to_mlx` has a `mode: "cli"` that runs `mlx_lm.generate` directly with no server. |
| — | `local_status` | What's reachable right now and which models each backend exposes. |

## Prerequisites (macOS, Apple Silicon)

```bash
# LM Studio: install the app, load a model, Developer tab → Start Server (port 1234)

# OpenCode (agentic executor)
brew install sst/tap/opencode

# MLX: mlx-lm gives you mlx_lm.server + mlx_lm.generate on PATH
pip install mlx-lm          # or: uv tool install mlx-lm
```

Node 18+ is required for the MCP server (Claude Code already needs it).

## Install

**From this repo as a marketplace** (private repos work as long as `git clone` of the repo works from your shell):

```
/plugin marketplace add <your-github-user>/local-executor-plugin
/plugin install local-executor@local-executor-plugin
```

Claude Code prompts for the four `userConfig` values (LM Studio model id, OpenCode model ref, MLX server URL, default MLX model). Defaults match a GPT-OSS-120B-in-LM-Studio setup; change them any time via `/plugin`.

Node dependencies are installed automatically from `package-lock.json` when the plugin is cached.

**For development** (loads in place, no install):

```bash
cd plugins/local-executor && npm install
claude --plugin-dir ./plugins/local-executor
```

Edits to `SKILL.md` apply live; edits to hooks, `.mcp.json`, agents, or the server need `/reload-plugins`.

## Point OpenCode at your local models

`~/.config/opencode/opencode.json` — one provider per backend. Verify the exact model ids afterwards with `opencode models lmstudio` / `opencode models mlx`; they must match what each server's `/v1/models` reports.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "lmstudio": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "LM Studio",
      "options": { "baseURL": "http://127.0.0.1:1234/v1" },
      "models": { "openai/gpt-oss-120b": { "name": "GPT-OSS 120B (LM Studio)" } }
    },
    "mlx": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "MLX",
      "options": { "baseURL": "http://127.0.0.1:8080/v1" },
      "models": { "mlx-community/your-model-4bit": { "name": "Your MLX model" } }
    }
  }
}
```

Then `delegate_to_opencode` accepts `model: "lmstudio/openai/gpt-oss-120b"` or `model: "mlx/mlx-community/your-model-4bit"` (or set the default in the plugin config).

## MLX notes

- `mlx_server start` runs `mlx_lm.server --model <model> --host 127.0.0.1 --port 8080`, detached, and waits for `/v1/models` to answer. Large models take minutes to load — `startup_timeout_sec` defaults to 300. The pid and log live under the plugin's data directory (`mlx_server status` prints the log path).
- The process outlives Claude Code sessions on purpose (weights stay resident). `mlx_server stop` kills it.
- One big model at a time: LM Studio and `mlx_lm.server` both hold weights in unified memory.
- `mode: "cli"` (`mlx_lm.generate --prompt -`) needs no server but reloads the model on every call. Fine for a one-off; use the server for anything repeated.
- Override the binaries with `MLX_SERVER_BIN` / `MLX_GENERATE_BIN` if they aren't on the PATH Claude Code sees (e.g. a venv: `/path/to/venv/bin/mlx_lm.server`).

## Configuration reference

Set via the plugin's `userConfig` prompts, or as env vars in `.mcp.json` when running from `--plugin-dir`:

| Env | Default | Purpose |
|---|---|---|
| `LMSTUDIO_BASE_URL` | `http://localhost:1234/v1` | LM Studio server |
| `LMSTUDIO_MODEL` | first loaded model | Default model for `delegate_to_lmstudio` |
| `MLX_BASE_URL` | `http://127.0.0.1:8080/v1` | `mlx_lm.server` endpoint (host/port also used by `mlx_server start`) |
| `MLX_MODEL` | server's loaded model | Default model for `delegate_to_mlx` and `mlx_server start` |
| `MLX_SERVER_BIN` / `MLX_GENERATE_BIN` | `mlx_lm.server` / `mlx_lm.generate` | Binaries from `mlx-lm` |
| `MLX_STATE_DIR` | `$TMPDIR/local-executor` | Where the managed server's pid + log go |
| `OPENCODE_BIN` | `opencode` | |
| `OPENCODE_MODEL` | — | Default `provider/model` for `delegate_to_opencode` |
| `OPENCODE_ATTACH_URL` | — | Reuse a warm `opencode serve` (e.g. `http://localhost:4096`) to skip cold boots |

## Behavior notes

- **Every executor result ends with a verification reminder, and the hook makes the diff visible.** The executor is the smaller model; the orchestrator's job is to check it.
- Returns are capped at ~60k chars (tail-truncated) so a chatty executor can't flood the orchestrator's context. Use `output_file` for big generations.
- Timeouts: text tools default 600s, OpenCode 900s, MLX server startup 300s. Raise per call for large jobs.
- Hook matcher and agent tool names use the plugin-scoped form `mcp__plugin_local-executor_exec__<tool>`. If you rename the plugin or the `exec` server key in `.mcp.json`, update `hooks/hooks.json`.

## Test

```bash
npm test
```

Spins up fake LM Studio and MLX endpoints plus fake `opencode` / `mlx_lm.server` / `mlx_lm.generate` binaries, drives all seven tools over real MCP stdio (including the managed-server start/status/stop lifecycle), and runs the `PostToolUse` hook script against a throwaway git repo. No models needed.
