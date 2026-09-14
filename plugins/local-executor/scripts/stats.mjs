#!/usr/bin/env node
/**
 * Prints the token ledger: latest session + all-time. Backs the /local-executor:stats command.
 * (The MCP server writes one JSON line per delegation to <state dir>/ledger.jsonl.)
 */
import { ledgerPath } from "./lib/state.mjs";
import { summarize, formatSummary, readLedger, groupBySession, fmtTok } from "./lib/ledger.mjs";

const file = ledgerPath();
const entries = readLedger(file);
if (!entries.length) {
  console.log(`No delegations recorded yet (ledger: ${file}).`);
  process.exit(0);
}
const sessions = groupBySession(entries);
const [latestId, latest] = [...sessions.entries()].at(-1);

console.log(formatSummary(`Latest session (${latestId})`, summarize(latest)));
console.log("");
console.log(formatSummary(`All time (${sessions.size} session${sessions.size === 1 ? "" : "s"})`, summarize(entries)));
if (sessions.size > 1) {
  console.log("\nRecent sessions:");
  for (const [id, es] of [...sessions.entries()].slice(-5)) {
    const s = summarize(es);
    console.log(`  ${id}: ${s.n} delegation${s.n === 1 ? "" : "s"}, ~${fmtTok(s.local)} local, net ≈ ${fmtTok(s.net)}`);
  }
}
console.log(`\nLedger file: ${file}`);
