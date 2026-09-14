# Changelog

## 1.2.0 — 2026-09-13
- Session switch: `/local-executor:off` / `/local-executor:on` commands, enforced by the server and a `PreToolUse` hook; `SessionStart` hook resets to on for fresh sessions.
- Token ledger: every delegation logged to `ledger.jsonl`; exact usage from LM Studio / `mlx_lm.server` / `mlx_lm.generate` stats, estimated for OpenCode; running session footer on every result; new `local_stats` tool and `/local-executor:stats` command.
- `local_status` now reports the session switch.
- State dir unified under `LOCAL_EXEC_STATE_DIR` (defaults to `$CLAUDE_PLUGIN_DATA`).

## 1.1.0 — 2026-09-13
- Repackaged `local-executor-mcp` as a Claude Code plugin: manifest with `userConfig`, bundled `.mcp.json`, `local-delegation` skill, `local-executor` verifier agent, `PostToolUse` git-diff hook.
- New MLX backend via `mlx-lm`: `delegate_to_mlx` (server mode against `mlx_lm.server`, or `mode: "cli"` via `mlx_lm.generate`), `mlx_models`, and `mlx_server` start/status/stop with pid + log management.
- New `local_status` tool.
- Shared OpenAI-compatible completion path for LM Studio and MLX; tool annotations; `output_file` now creates parent directories.
- Smoke test now covers all seven tools, the managed MLX server lifecycle, and the hook script.

## 1.0.0 — 2026-08-25
- Initial MCP server: `delegate_to_opencode`, `delegate_to_lmstudio`, `lmstudio_models`.
