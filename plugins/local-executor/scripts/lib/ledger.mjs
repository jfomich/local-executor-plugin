/**
 * Token ledger — shared by the MCP server (live session totals + footer) and scripts/stats.mjs.
 *
 * Definitions (documented in README):
 *   local    = prompt + completion tokens the LOCAL model processed. Exact when the backend
 *              reports `usage` (LM Studio, mlx_lm.server) or prints token stats (mlx_lm.generate);
 *              estimated (chars ÷ 4) for OpenCode, which doesn't expose usage via `opencode run`.
 *   returned = tokens that actually came back into Claude's context (result text, chars ÷ 4).
 *   net      = local − returned: work that stayed out of Claude's context. An estimate of what
 *              Claude would otherwise have read + written itself, not a measured counterfactual.
 */
import { readFileSync } from "node:fs";

export const estTokens = (s) => Math.ceil((s?.length ?? 0) / 4);

export const fmtTok = (n) => {
  n = Math.max(0, Math.round(n));
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1_000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
};

export function summarize(entries) {
  const s = { n: 0, local: 0, returned: 0, net: 0, seconds: 0, estimated: false, byTool: {} };
  for (const e of entries) {
    const local = (e.local_prompt ?? 0) + (e.local_completion ?? 0);
    s.n++;
    s.local += local;
    s.returned += e.returned_tokens ?? 0;
    s.seconds += e.seconds ?? 0;
    if (e.estimated) s.estimated = true;
    const t = (s.byTool[e.tool] ??= { n: 0, local: 0, returned: 0, estimated: false });
    t.n++; t.local += local; t.returned += e.returned_tokens ?? 0; if (e.estimated) t.estimated = true;
  }
  s.net = s.local - s.returned;
  return s;
}

export function footer(s) {
  return (
    `📊 Session: ${s.n} delegation${s.n === 1 ? "" : "s"} · ~${fmtTok(s.local)} tokens handled locally · ` +
    `~${fmtTok(s.returned)} returned to Claude · net ≈ ${fmtTok(s.net)} kept out of Claude's context` +
    (s.estimated ? " (some figures estimated)" : "")
  );
}

export function formatSummary(title, s) {
  if (!s.n) return `${title}: no delegations recorded.`;
  const lines = [
    `${title}`,
    `  delegations: ${s.n}   local time: ${Math.round(s.seconds)}s`,
    `  handled locally: ~${fmtTok(s.local)} tokens${s.estimated ? " (partly estimated)" : ""}`,
    `  returned to Claude: ~${fmtTok(s.returned)} tokens`,
    `  net kept out of Claude's context: ≈ ${fmtTok(s.net)} tokens`,
    `  by tool:`,
  ];
  for (const [tool, t] of Object.entries(s.byTool)) {
    lines.push(`    ${tool.padEnd(22)} ${String(t.n).padStart(3)}×  local ~${fmtTok(t.local).padStart(6)}  returned ~${fmtTok(t.returned).padStart(6)}${t.estimated ? "  (est.)" : ""}`);
  }
  return lines.join("\n");
}

export function readLedger(file) {
  let raw;
  try { raw = readFileSync(file, "utf8"); } catch { return []; }
  const out = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

/** Map of session id → entries, in first-seen order. */
export function groupBySession(entries) {
  const m = new Map();
  for (const e of entries) (m.get(e.session) ?? m.set(e.session, []).get(e.session)).push(e);
  return m;
}
