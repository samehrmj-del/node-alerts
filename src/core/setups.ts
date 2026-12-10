/**
 * Setups (spec §6). Long logic written once with a direction sign d = +1 (long) / −1 (short); short is the mirror.
 * Everything reads only closed bars ≤ i. Node zones come from the nodes computed at the PREVIOUS closed bar
 * (setup_detail.breakout_use_nodes_of_prev_bar) so the trigger bar cannot shape the zone it triggers on.
 */
import type { Candle } from './types.js';
import type { MarketCtx } from './context.js';
import type { NodeZone } from './nodes.js';

export type Dir = 1 | -1;
export interface ZoneRef { low: number; high: number; strength: number }
export interface Breakout {
  ts: number; dir: Dir; zone: ZoneRef; vol: number; atr: number;
  closeBeyondAtr: number; bodyPct: number; volRatio: number;
}
export interface ConfirmInfo { wickPct: number; engulfing: boolean; rsi: number; pullbackVol: number; refVol: number; extreme: number; penetration: number }
export interface Candidate {
  setup: 'A' | 'B'; dir: Dir; i: number; ts: number; zone: ZoneRef;
  breakout?: Breakout; confirm: ConfirmInfo;
  /** B only: distance node↔EMA in ATR */
  emaDistAtr?: number;
}

export const outEdge = (z: { low: number; high: number }, d: Dir) => d > 0 ? z.high : z.low;   // edge price breaks through
export const inEdge = (z: { low: number; high: number }, d: Dir) => d > 0 ? z.low : z.high;    // far edge
export const mid = (z: { low: number; high: number }) => (z.low + z.high) / 2;
const bodyPct = (k: Candle) => k.h > k.l ? Math.abs(k.c - k.o) / (k.h - k.l) : 0;
/** wick against the trade direction (lower wick for longs) as a fraction of the range */
export const rejectWick = (k: Candle, d: Dir) => k.h > k.l ? (d > 0 ? Math.min(k.o, k.c) - k.l : k.h - Math.max(k.o, k.c)) / (k.h - k.l) : 0;
export function engulfing(k: Candle, p: Candle, d: Dir): boolean {
  if (d > 0) return k.c > k.o && p.c < p.o && k.c >= p.o && k.o <= p.c;
  return k.c < k.o && p.c > p.o && k.c <= p.o && k.o >= p.c;
}
/** extreme against the trade (low for long, high for short) */
const against = (k: Candle, d: Dir) => d > 0 ? k.l : k.h;
export const rsiOk = (rsi: number, d: Dir, cfg: any) => {
  const [a, b] = d > 0 ? cfg.setup.rsi_range : cfg.setup_detail.rsi_range_short; return rsi >= a && rsi <= b;
};

/** Spec §6 A1 (and B): 1h EMA50 vs EMA200 and price vs 1h EMA50 in the trade direction. 4h part is checked separately. */
export function trend1hOk(ctx: MarketCtx, i: number, d: Dir): boolean {
  const h = ctx.h1At[i]; if (h < 0) return false;
  const e50 = ctx.ind1h.ema[50][h], e200 = ctx.ind1h.ema[200][h], c = ctx.c15[i].c;
  return Number.isFinite(e200) && d * (e50 - e200) > 0 && d * (c - e50) > 0;
}
export function trend4hOk(ctx: MarketCtx, i: number, d: Dir): boolean {
  const h = ctx.h4At[i]; if (h < 0) return false;
  const e50 = ctx.ind4h.ema[50][h]; return Number.isFinite(e50) && d * (ctx.c15[i].c - e50) > 0;
}

/** Spec §6 A2: breakout at bar i of a node known at bar i−1. Returns at most one per direction (the outermost node crossed). */
export function detectBreakouts(ctx: MarketCtx, i: number, nodesPrev: NodeZone[], cfg: any): Breakout[] {
  if (i < 1) return [];
  const k = ctx.c15[i], p = ctx.c15[i - 1], a = ctx.atr15[i], vs = ctx.ind15.volSma[i], S = cfg.setup;
  if (!(a > 0) || !(vs > 0)) return [];
  const out: Breakout[] = [];
  for (const d of [1, -1] as Dir[]) {
    if (d * (k.c - k.o) <= 0) continue;                                   // candle body in the breakout direction
    const bp = bodyPct(k), vr = k.v / vs;
    if (bp < S.breakout_body_pct || vr < S.breakout_volume_mult) continue;
    let best: Breakout | null = null;
    for (const z of nodesPrev) {
      const e = outEdge(z, d), beyond = d * (k.c - e) / a;
      if (beyond < S.breakout_min_close_atr) continue;
      if (cfg.setup_detail.breakout_require_prev_inside && d * (p.c - e) > 0) continue;
      if (!best || d * (e - outEdge(best.zone, d)) > 0)
        best = { ts: k.ts, dir: d, zone: { low: z.low, high: z.high, strength: z.strength }, vol: k.v, atr: a, closeBeyondAtr: beyond, bodyPct: bp, volRatio: vr };
    }
    if (best) out.push(best);
  }
  return out;
}

/** binary search: index of candle with open ts, or −1 */
export function idxOf(c: Candle[], ts: number): number {
  let lo = 0, hi = c.length - 1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (c[m].ts === ts) return m; if (c[m].ts < ts) lo = m + 1; else hi = m - 1; }
  return -1;
}

export type RetestStatus = 'wait' | 'dead' | 'expired' | 'candidate';
/** Spec §6 A3–A4 for a pending breakout at bar i. Bars counted from the breakout bar (k = i − b). */
export function checkRetest(ctx: MarketCtx, i: number, bo: Breakout, cfg: any): { status: RetestStatus; cand?: Candidate } {
  const b = idxOf(ctx.c15, bo.ts); if (b < 0 || b >= i) return { status: 'wait' };
  const d = bo.dir, z = bo.zone, a = ctx.atr15[i], S = cfg.setup, D = cfg.setup_detail;
  const [w0, w1] = S.retest_window, k = i - b;
  // invalidation: any close beyond the far edge by more than max_penetration_atr (bars b+1..i)
  for (let j = b + 1; j <= i; j++) if (d * (ctx.c15[j].c - inEdge(z, d)) < -S.max_penetration_atr * ctx.atr15[j]) return { status: 'dead' };
  if (k > w1) return { status: 'expired' };
  if (k < w0) return { status: 'wait' };
  const c = ctx.c15[i];
  const touched = d * (against(c, d) - outEdge(z, d)) <= D.retest_band_atr * a;
  if (!touched) return { status: 'wait' };
  const wick = rejectWick(c, d), eng = engulfing(c, ctx.c15[i - 1], d);
  const closeOk = d * (c.c - mid(z)) > 0;
  const rsi = ctx.ind15.rsi[i];
  const vols = ctx.c15.slice(b + 1, i + 1).map((x) => x.v);
  const pv = D.pullback_volume === 'max' ? Math.max(...vols) : D.pullback_volume === 'last' ? c.v : vols.reduce((s, x) => s + x, 0) / vols.length;
  if (!((wick >= D.confirm_wick_pct || eng) && closeOk && pv < bo.vol && rsiOk(rsi, d, cfg))) return { status: 'wait' };
  let ext = against(c, d); for (let j = b + 1; j <= i; j++) ext = d > 0 ? Math.min(ext, ctx.c15[j].l) : Math.max(ext, ctx.c15[j].h);
  return { status: 'candidate', cand: { setup: 'A', dir: d, i, ts: c.ts, zone: z, breakout: bo,
    confirm: { wickPct: wick, engulfing: eng, rsi, pullbackVol: pv, refVol: bo.vol, extreme: ext, penetration: d * (outEdge(z, d) - against(c, d)) } } };
}

/** Spec §6 B: trend pullback into a strong node (≥ 60) that sits near the 15m EMA20/EMA50. */
export function detectSetupB(ctx: MarketCtx, i: number, nodesPrev: NodeZone[], cfg: any): Candidate[] {
  const D = cfg.setup_detail, c = ctx.c15[i], a = ctx.atr15[i], vs = ctx.ind15.volSma[i], out: Candidate[] = [];
  if (!(a > 0) || !(vs > 0) || i < D.b_approach_bars) return out;
  for (const d of [1, -1] as Dir[]) {
    if (!trend1hOk(ctx, i, d) || !trend4hOk(ctx, i, d)) continue;       // B requires the HTF trend as part of the pattern
    let best: Candidate | null = null;
    for (const z of nodesPrev) {
      if (z.strength < D.b_min_node_strength) continue;
      let ed = Infinity;
      for (const L of D.b_ema_lens) { const e = ctx.ind15.ema[L]?.[i]; if (!Number.isFinite(e)) continue; ed = Math.min(ed, e < z.low ? z.low - e : e > z.high ? e - z.high : 0); }
      if (ed > D.b_ema_max_dist_atr * a) continue;
      let approached = false;
      for (let j = i - D.b_approach_bars; j < i; j++) if (d * (ctx.c15[j].c - outEdge(z, d)) > 0) { approached = true; break; }
      if (!approached) continue;
      if (d * (against(c, d) - outEdge(z, d)) > 0) continue;              // bar must enter the zone
      const wick = rejectWick(c, d), eng = engulfing(c, ctx.c15[i - 1], d), rsi = ctx.ind15.rsi[i];
      if (!((wick >= D.confirm_wick_pct || eng) && d * (c.c - mid(z)) > 0 && rsiOk(rsi, d, cfg))) continue;
      const pb = ctx.c15.slice(i + 1 - D.b_pullback_bars, i + 1), pv = pb.reduce((s, x) => s + x.v, 0) / pb.length;
      if (!(pv < D.b_pullback_vol_max * vs)) continue;
      let ext = against(c, d); for (const x of pb) ext = d > 0 ? Math.min(ext, x.l) : Math.max(ext, x.h);
      const cand: Candidate = { setup: 'B', dir: d, i, ts: c.ts, zone: { low: z.low, high: z.high, strength: z.strength }, emaDistAtr: ed / a,
        confirm: { wickPct: wick, engulfing: eng, rsi, pullbackVol: pv, refVol: vs, extreme: ext, penetration: d * (outEdge(z, d) - against(c, d)) } };
      if (!best || z.strength > best.zone.strength) best = cand;
    }
    if (best) out.push(best);
  }
  return out;
}
