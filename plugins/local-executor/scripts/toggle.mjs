#!/usr/bin/env node
/**
 * Session switch for local delegation.  Usage: node toggle.mjs on|off|status
 *   off    → writes <state dir>/delegation.off; every delegate_to_* call is refused (server + PreToolUse hook)
 *   on     → removes the flag
 *   status → prints the current state
 * The SessionStart hook clears the flag on a fresh session, so "off" lasts one session.
 */
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { stateDir, offFlagPath } from "./lib/state.mjs";

const flag = offFlagPath();
const action = (process.argv[2] ?? "status").toLowerCase();

if (action === "off") {
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(flag, `off since ${new Date().toISOString()}\n`, "utf8");
  console.log("⛔ Local delegation is now OFF for this session. delegate_to_* tools will refuse until /local-executor:on or a new session.");
} else if (action === "on") {
  if (existsSync(flag)) rmSync(flag, { force: true });
  console.log("🟢 Local delegation is ON. delegate_to_* tools are available again.");
} else {
  console.log(existsSync(flag)
    ? `⛔ Local delegation is OFF for this session (flag: ${flag}). Run /local-executor:on to re-enable.`
    : "🟢 Local delegation is on.");
}
