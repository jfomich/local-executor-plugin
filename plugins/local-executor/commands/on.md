---
description: Turn local delegation back ON for this session (undoes /local-executor:off)
allowed-tools: Bash(node:*)
disable-model-invocation: true
---
!`node "${CLAUDE_PLUGIN_ROOT}/scripts/toggle.mjs" on`

Confirm to the user in one line that local delegation is on again. If the output above is missing, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/toggle.mjs" on` yourself and report the result.
