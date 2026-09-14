/**
 * Shared state-dir resolution for the MCP server and the hook/command scripts.
 * Precedence: LOCAL_EXEC_STATE_DIR → CLAUDE_PLUGIN_DATA (exported by Claude Code) → $TMPDIR/local-executor
 */
import path from "node:path";
import os from "node:os";
import { existsSync } from "node:fs";

const clean = (v) => (typeof v === "string" && v.trim() && !v.includes("${") ? v.trim() : null);

export function stateDir() {
  return clean(process.env.LOCAL_EXEC_STATE_DIR) || clean(process.env.CLAUDE_PLUGIN_DATA) || path.join(os.tmpdir(), "local-executor");
}
export const offFlagPath = () => path.join(stateDir(), "delegation.off");
export const ledgerPath = () => path.join(stateDir(), "ledger.jsonl");
export const delegationOff = () => existsSync(offFlagPath());
