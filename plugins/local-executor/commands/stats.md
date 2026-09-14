---
description: Show how many tokens local delegation handled and kept out of Claude's context (this session and all time)
allowed-tools: Bash(node:*)
---
!`node "${CLAUDE_PLUGIN_ROOT}/scripts/stats.mjs"`

Present the ledger above to the user as-is (it is already formatted). Add one sentence of context only if useful — for example if OpenCode figures are estimated. If the output above is missing, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/stats.mjs"` yourself and show its output.
