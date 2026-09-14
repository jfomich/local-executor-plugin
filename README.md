# local-executor-plugin

A Claude Code plugin marketplace with one plugin: **[local-executor](plugins/local-executor/)** — Claude Code as orchestrator, your local models (OpenCode, LM Studio, Apple MLX via `mlx-lm`) as executors.

## Install

```
/plugin marketplace add <your-github-user>/local-executor-plugin
/plugin install local-executor@local-executor-plugin
```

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
