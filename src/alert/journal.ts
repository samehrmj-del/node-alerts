/**
 * Risk calculator (manual input only) and personal trade journal math (A1). Pure.
 * All journal statistics are AFTER costs (fees entered by the user, in quote currency, both sides combined).
 */
export type Side = 'long' | 'short';
export interface JournalTrade {
  id?: number; userId: string; symbol: string; side: Side; entry: number; exit: number; size: number; fees: number;
  sl: number | null;            // the user's own initial stop, needed for R (null → R not computed)
  reason: string; openedAt: number; closedAt: number;   // UTC ms
}
export interface TradeCalc { gross: number; net: number; riskUsd: number | null; r: number | null }
export function tradeCalc(t: JournalTrade): TradeCalc {
  const d = t.side === 'long' ? 1 : -1, gross = d * (t.exit - t.entry) * t.size, net = gross - t.fees;
  const riskUsd = t.sl !== null && t.sl !== t.entry ? Math.abs(t.entry - t.sl) * t.size : null;
  return { gross, net, riskUsd, r: riskUsd ? net / riskUsd : null };
}
export interface JournalStats {
  n: number; nWithR: number; totalNet: number; totalFees: number; expectancyUsd: number | null; expectancyR: number | null;
  cumR: number; maxDdUsd: number; maxDdR: number; equity: { closedAt: number; cumNet: number; cumR: number }[];
}
function maxDd(xs: number[]): number { let eq = 0, pk = 0, dd = 0; for (const x of xs) { eq += x; pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq); } return dd; }
export function journalStats(trades: JournalTrade[]): JournalStats {
  const s = [...trades].sort((a, b) => a.closedAt - b.closedAt || (a.id ?? 0) - (b.id ?? 0));
  const c = s.map(tradeCalc), nets = c.map((x) => x.net), rs = c.map((x) => x.r).filter((x): x is number => x !== null);
  let cn = 0, cr = 0; const equity = s.map((t, k) => { cn += c[k].net; cr += c[k].r ?? 0; return { closedAt: t.closedAt, cumNet: cn, cumR: cr }; });
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  return { n: s.length, nWithR: rs.length, totalNet: sum(nets), totalFees: sum(s.map((t) => t.fees)),
    expectancyUsd: s.length ? sum(nets) / s.length : null, expectancyR: rs.length ? sum(rs) / rs.length : null,
    cumR: sum(rs), maxDdUsd: maxDd(nets), maxDdR: maxDd(rs), equity };
}
/** Position size from the user's own numbers. feePct (per side, %) is optional: risk then includes round-trip fees. */
export interface CalcIn { capital: number; riskPct: number; entry: number; sl: number; feePct?: number }
export interface CalcOut { riskAmount: number; size: number; notional: number; perUnitRisk: number; feeAtStop: number; leverageNeeded: number }
export function riskCalc(x: CalcIn): CalcOut {
  if (!(x.capital > 0) || !(x.riskPct > 0) || !(x.entry > 0) || !(x.sl > 0) || x.entry === x.sl) throw new Error('ورودی نامعتبر');
  const riskAmount = x.capital * x.riskPct / 100, f = (x.feePct ?? 0) / 100;
  const perUnit = Math.abs(x.entry - x.sl), perUnitAll = perUnit + f * (x.entry + x.sl);
  const size = riskAmount / perUnitAll, notional = size * x.entry;
  return { riskAmount, size, notional, perUnitRisk: perUnit, feeAtStop: size * f * (x.entry + x.sl), leverageNeeded: notional / x.capital };
}
