import type { Fill, FilterRule, HistoryScope, RuleStats } from "./fillTypes";

/** Client-safe. Do not import store.ts here. It uses the service-role key. */

export function filterFills(
  fills: Fill[],
  scope: HistoryScope,
  rules: FilterRule[],
  unchecked: ReadonlySet<string>,
): Fill[] {
  if (scope === "all") return fills;
  const allowed = new Set(rules.filter((r) => r.enabled && !unchecked.has(r.id)).map((r) => r.id));
  return fills.filter((f) => f.rule_id !== null && allowed.has(f.rule_id));
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;

export function summarizeFills(fills: Fill[]): RuleStats {
  const s: RuleStats = { fills: 0, wins: 0, losses: 0, open: 0, pnl: 0, spent: 0 };
  for (const f of fills) {
    s.fills += 1;
    s.spent += Number(f.spent_usd) || 0;
    if (f.won === true) s.wins += 1;
    else if (f.won === false) s.losses += 1;
    else s.open += 1;
    if (f.pnl_usd != null) s.pnl += Number(f.pnl_usd) || 0;
  }
  s.pnl = round4(s.pnl);
  s.spent = round4(s.spent);
  return s;
}
