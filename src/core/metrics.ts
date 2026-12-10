/**
 * Backtest metrics (spec §13). PRIMARY decision metrics: expectancy in R and profit factor, both AFTER costs, on filled trades.
 * TP1 hit rate is reported as a secondary metric only (it ignores the size of wins/losses and can look good on a losing system).
 */
import type { Trade } from './sim.js';
import { MS } from './time.js';

export interface Summary {
  signals: number; filled: number; expired: number; cancelled: number; open_end: number;
  expectancyR: number; expectancyPerSignalR: number; pf: number; tp1Rate: number; winRate: number;
  totalR: number; maxDDR: number; tradesPerDay: number; days: number;
  avgWinR: number; avgLossR: number; feesR: number; grossExpectancyR: number; medianRiskPct: number; slFirstTies: number; fallback15: number;
  exits: Record<string, number>; thirdsPF: number[];
  ci?: { expectancy: [number, number]; pf: [number, number]; reps: number };
}
export const pfOf = (r: number[]) => { let g = 0, l = 0; for (const x of r) x > 0 ? (g += x) : (l -= x); return l > 0 ? g / l : g > 0 ? Infinity : 0; };
export const mean = (r: number[]) => r.length ? r.reduce((a, b) => a + b, 0) / r.length : NaN;
export function maxDrawdown(r: number[]): number { let eq = 0, peak = 0, dd = 0; for (const x of r) { eq += x; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); } return dd; }
export function mulberry32(seed: number) { return () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
/** Percentile bootstrap (i.i.d. resampling of trades), 95% CI. */
export function bootstrapCI(r: number[], reps = 5000, seed = 42): { expectancy: [number, number]; pf: [number, number]; reps: number } {
  if (r.length < 2) return { expectancy: [NaN, NaN], pf: [NaN, NaN], reps: 0 };
  const rnd = mulberry32(seed), E: number[] = [], P: number[] = [], n = r.length, s = new Array(n);
  for (let b = 0; b < reps; b++) { for (let i = 0; i < n; i++) s[i] = r[Math.floor(rnd() * n)]; E.push(mean(s)); P.push(pfOf(s)); }
  const q = (a: number[], p: number) => { const x = [...a].sort((u, v) => u - v); return x[Math.min(x.length - 1, Math.max(0, Math.floor(p * x.length)))]; };
  return { expectancy: [q(E, 0.025), q(E, 0.975)], pf: [q(P, 0.025), q(P, 0.975)], reps };
}
export function summarize(trades: Trade[], from: number, to: number, withCI = true): Summary {
  const sig = trades.filter((t) => t.signalTs >= from && t.signalTs <= to).sort((a, b) => a.signalTs - b.signalTs);
  const fin = sig.filter((t) => t.activatedTs !== null && t.exit !== 'END');
  const byClose = [...fin].sort((a, b) => a.closedTs! - b.closedTs!), r = byClose.map((t) => t.rNet!);
  const exits: Record<string, number> = {}; for (const t of sig) exits[t.exit ?? 'OPEN'] = (exits[t.exit ?? 'OPEN'] ?? 0) + 1;
  const days = (to - from) / MS.day, thirds: number[] = [];
  for (let k = 0; k < 3; k++) { const a = from + (k * (to - from)) / 3, b = from + ((k + 1) * (to - from)) / 3; thirds.push(pfOf(fin.filter((t) => t.signalTs >= a && t.signalTs < (k === 2 ? to + 1 : b)).map((t) => t.rNet!))); }
  const wins = r.filter((x) => x > 0), losses = r.filter((x) => x <= 0);
  const s: Summary = {
    signals: sig.length, filled: fin.length, expired: exits.EXPIRED ?? 0, cancelled: exits.CANCELLED ?? 0, open_end: sig.filter((t) => t.exit === 'END' || !t.exit).length,
    expectancyR: mean(r), expectancyPerSignalR: sig.length ? r.reduce((a, b) => a + b, 0) / sig.length : NaN, pf: pfOf(r),
    tp1Rate: fin.length ? fin.filter((t) => t.tpHit[0]).length / fin.length : NaN, winRate: r.length ? wins.length / r.length : NaN,
    totalR: r.reduce((a, b) => a + b, 0), maxDDR: maxDrawdown(r), tradesPerDay: days > 0 ? fin.length / days : NaN, days,
    avgWinR: mean(wins), avgLossR: mean(losses), feesR: fin.reduce((a, t) => a + t.fees, 0),
    grossExpectancyR: mean(fin.map((t) => t.rNet! + t.fees)),     // diagnostic only (before fees; slippage still included)
    medianRiskPct: (() => { const x = fin.map((t) => t.riskPx / t.avgEntryPlan).sort((a, b) => a - b); return x.length ? 100 * x[Math.floor(x.length / 2)] : NaN; })(),
    slFirstTies: fin.reduce((a, t) => a + t.slFirstTies, 0), fallback15: fin.reduce((a, t) => a + t.fallback15, 0), exits, thirdsPF: thirds,
  };
  if (withCI) s.ci = bootstrapCI(r);
  return s;
}
/** Spec §13 acceptance (unchanged). */
export function acceptance(s: Summary, cfg: any) {
  const A = cfg.acceptance;
  const checks = {
    signals: s.signals >= A.min_signals, tp1: s.tp1Rate >= A.min_tp1_rate, pf: s.pf >= A.min_pf, expectancy: s.expectancyR >= A.min_expectancy_r,
    drawdown: s.maxDDR <= A.max_dd_r, thirds: s.thirdsPF.every((x) => x > A.min_third_pf),
  };
  return { pass: Object.values(checks).every(Boolean), checks };
}
