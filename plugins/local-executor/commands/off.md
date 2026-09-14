---
description: Turn local delegation OFF for this session — every delegate_to_* tool is refused until /local-executor:on or a new session
allowed-tools: Bash(node:*)
disable-model-invocation: true
---
!`node "${CLAUDE_PLUGIN_ROOT}/scripts/toggle.mjs" off`

The switch above has been flipped. Confirm to the user in one line that local delegation is off for this session, and do not call any delegate_to_* tool until they run /local-executor:on. If the output above is missing, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/toggle.mjs" off` yourself and report the result.
