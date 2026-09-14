#!/usr/bin/env node
/**
 * SessionStart hook: a fresh session (startup or /clear) always starts with delegation ON.
 * On resume/compact the flag is left alone; if it's set we tell Claude so it doesn't try to delegate.
 * (SessionStart stdout is added to Claude's context, so print only when there's something to say.)
 */
import { rmSync } from "node:fs";
import { delegationOff, offFlagPath } from "./lib/state.mjs";

let raw = "";
for await (const chunk of process.stdin) raw += chunk;
let input = {};
try { input = JSON.parse(raw); } catch {}

const source = String(input?.source ?? "startup");

if (source === "startup" || source === "clear") {
  if (delegationOff()) rmSync(offFlagPath(), { force: true });
  process.exit(0);
}

if (delegationOff()) {
  process.stdout.write("Note from local-executor plugin: local delegation is OFF for this session (set via /local-executor:off). Do not call delegate_to_* tools until the user runs /local-executor:on.");
}
process.exit(0);
