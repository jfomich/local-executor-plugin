#!/usr/bin/env node
/**
 * PreToolUse hook for delegate_to_* tools: deny the call while the session off-flag exists.
 * Silent (exit 0, no output) otherwise.
 */
import { delegationOff, offFlagPath } from "./lib/state.mjs";

let raw = "";
for await (const chunk of process.stdin) raw += chunk;

let input;
try { input = JSON.parse(raw); } catch { process.exit(0); }

if (!/delegate_to_(opencode|lmstudio|mlx)$/.test(String(input?.tool_name ?? ""))) process.exit(0);
if (!delegationOff()) process.exit(0);

process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason:
      `Local delegation is OFF for this session (${offFlagPath()}). Do the task yourself, or ask the user to run /local-executor:on.`,
  },
}));
process.exit(0);
