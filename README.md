# local-executor-plugin

A Claude Code plugin marketplace with one plugin: **[local-executor](plugins/local-executor/)** — Claude Code as orchestrator, your local models (OpenCode, LM Studio, Apple MLX via `mlx-lm`) as executors.

> **Status:** in active development. Tool names, defaults and behavior may still change between versions.

## Install

```
/plugin marketplace add jfomich/local-executor-plugin
/plugin install local-executor@local-executor-plugin
```

## Why it works this way

- **Claude plans and reviews; the local model does the typing.** Planning, writing the spec and checking the result stay with Claude Code. Mechanical, well-specified work (bulk renames, boilerplate, test scaffolds, format conversions) goes to a model running on your own machine, so subscription tokens go to judgment and unified memory goes to the grind.
- **Two kinds of executor, because they have different contracts.** OpenCode is agentic: it runs headlessly in a directory and really edits files and runs commands. LM Studio and MLX are plain text in, text out. The skill picks between them per task instead of forcing one shape on everything.
- **Nothing is accepted without verification.** The executor is the smaller model, so every result ends with a reminder to check it, and after each OpenCode run a `PostToolUse` hook puts `git status` and `git diff --stat` for the touched directory in front of Claude. The bundled subagent runs the whole spec, delegate, verify, report loop in its own context.
- **The orchestrator's context is protected.** Results are capped at about 60k characters (tail kept, with a truncation marker), big generations can go to `output_file`, and the subagent keeps executor chatter out of the main window.
- **The off switch is enforced in two places.** `/local-executor:off` makes the MCP server refuse every `delegate_to_*` call, and a `PreToolUse` hook denies them at the harness level too, so Claude can't delegate by accident. A fresh session always starts with delegation back on.
- **The token ledger says what it doesn't know.** Usage is exact where the backend reports it (LM Studio, `mlx_lm.server`, `mlx_lm.generate`) and marked as estimated where it doesn't (OpenCode). "Net kept out" is treated as headroom, not a measured counterfactual.
- **Testable with no models installed.** The smoke test runs fake LM Studio and MLX endpoints and fake `opencode` / `mlx_lm` binaries, then drives all eight tools over real MCP stdio and exercises every hook and command script.

## Develop

```bash
cd plugins/local-executor
npm install
npm test                                   # fake backends, real MCP stdio
claude --plugin-dir ./plugins/local-executor   # from the repo root: load in place
claude plugin validate ./plugins/local-executor
```

See [plugins/local-executor/README.md](plugins/local-executor/README.md) for setup, configuration, and the tool reference.

## Layout

```
.claude-plugin/marketplace.json     ← marketplace catalog (this repo)
plugins/local-executor/
  .claude-plugin/plugin.json        ← plugin manifest + userConfig prompts
  .mcp.json                         ← bundled MCP server (key: "exec")
  server/server.mjs                 ← the MCP server (8 tools)
  server/test/smoke.mjs             ← end-to-end smoke test
  skills/local-delegation/SKILL.md  ← delegation policy (auto-loads)
  agents/local-executor.md          ← verifier subagent
  commands/{on,off,stats}.md        ← /local-executor:on|off|stats
  hooks/hooks.json                  ← SessionStart, PreToolUse gate, PostToolUse diff
  scripts/                          ← hook + command scripts, shared state/ledger libs
```

## License

MIT
