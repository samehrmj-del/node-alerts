/**
 * research-2 engines on a generic base timeframe.
 *  - scanA: the locked setup A (breakout of a node known at the previous closed bar → retest → confirmation), scored with the
 *    locked score; setup B disabled (H2-1 tests "the same setup A"). Detection is independent of the four WF parameters except
 *    the retest window, so it is collected once per retest window and replayed (as stage-4 walk-forward).
 *  - decideTf: levels → vetoes (dedup in BASE bars, ADX on the "1h" role) → trend → threshold (+ optional extra filter, H2-4).
 *  - scanPoc: H2-3 value-area reversion candidates.
 */
import { detectBreakouts, checkRetest, trend1hOk, type Breakout, type Candidate, type Dir } from '../core/setups.js';
import { buildLevels, type Levels } from '../core/signal-build.js';
import { scoreCandidate, thresholdFor, type ScoreResult } from '../core/score.js';
import { newsBlocked, isGoldClosed, circuitBroken, type NewsEvent, type RiskState } from '../core/veto.js';
import type { NodeZone } from '../core/nodes.js';
import { computeNodesAtTf, valueAreaAt, type TfCtx } from './tf.js';

export interface ScanBar { i: number; asOf: number; scored: { cand: Candidate; score: ScoreResult }[]; nodes: NodeZone[] }
/** Setup-A scan over bars [i0, i1]: returns bars that have at least one candidate. */
export function scanA(ctx: TfCtx, i0: number, i1: number, cfg: any): ScanBar[] {
  const out: ScanBar[] = []; let pending: Breakout[] = [];
  let prev = computeNodesAtTf(ctx, i0 - 1, cfg.nodes, cfg.node_detail).nodes;
  for (let i = i0; i <= i1; i++) {
    const now = computeNodesAtTf(ctx, i, cfg.nodes, cfg.node_detail).nodes, asOf = ctx.c15[i].ts + ctx.baseMs;
    const cands: Candidate[] = [], keep: Breakout[] = [];
    for (const bo of pending) { const r = checkRetest(ctx, i, bo, cfg); if (r.status === 'candidate') cands.push(r.cand!); else if (r.status === 'wait') keep.push(bo); }
    pending = [...keep, ...detectBreakouts(ctx, i, prev, cfg)].slice(-cfg.setup_detail.max_breakouts_tracked);
    if (cands.length) out.push({ i, asOf, nodes: now, scored: cands.map((cand) => ({ cand, score: scoreCandidate(ctx, cand, asOf, cfg, 'backtest', 0) })).sort((a, b) => b.score.total - a.score.total) });
    prev = now;
  }
  return out;
}

export interface Sig { asset: string; setup: 'A' | 'P'; dir: Dir; i: number; asOf: number; levels: Levels; score: number; C: number; vetoes: string[] }
export interface DecideState { lastSignalTs: number | null; lastSignalDir: Dir | null; risk: RiskState }
export type ExtraFilter = (asset: string, dir: Dir, asOf: number) => boolean;

/** Scenario vetoes (core/veto.ts evaluateVetoes) with the dedup window in BASE bars. */
export function vetoesTf(ctx: TfCtx, cand: Candidate, lv: Levels, asOf: number, st: DecideState, active: boolean, news: NewsEvent[], cfg: any): string[] {
  const i = cand.i, d = cand.dir, F = cfg.filters, V = cfg.veto_detail, hits: string[] = [];
  const h4 = ctx.h4At[i], h1 = ctx.h1At[i], e4 = h4 >= 0 ? ctx.ind4h.ema[50][h4] : NaN;
  if (!Number.isFinite(e4) || d * (ctx.c15[i].c - e4) <= 0) hits.push('counter_trend_top');
  const adx = h1 >= 0 ? ctx.ind1h.adx[h1] : NaN; if (!(adx >= F.adx_1h_min)) hits.push('adx_mid');
  if (newsBlocked(asOf, news, cfg)) hits.push('news');
  if (V.gold_assets.includes(ctx.asset) && isGoldClosed(asOf, cfg)) hits.push('gold_hours');
  const ar = ctx.atr15[i] / ctx.atrSma[i]; if (!Number.isFinite(ar) || ar > V.atr_regime_max || ar < V.atr_regime_min) hits.push('atr_regime');
  if (!(lv.risk > 0) || lv.tpR[1] < F.min_rr_tp2) hits.push('rr_tp2');
  if (!(lv.risk > 0) || lv.riskAtr > F.max_risk_atr) hits.push('risk_atr');
  const recent = st.lastSignalTs !== null && cand.ts - st.lastSignalTs < V.dedup_bars * ctx.baseMs;
  if (active || (recent && st.lastSignalDir === d)) hits.push('dedup');
  if (circuitBroken(st.risk, asOf, cfg)) hits.push('circuit_breaker');
  return hits;
}

export function decideTf(ctx: TfCtx, sb: ScanBar, st: DecideState, active: boolean, news: NewsEvent[], cfg: any, extra?: ExtraFilter): Sig | null {
  let out: Sig | null = null;
  for (const s of sb.scored) {
    const lv = buildLevels(s.cand, ctx.atr15[sb.i], sb.nodes, cfg);
    const v = vetoesTf(ctx, s.cand, lv, sb.asOf, st, active || out !== null, news, cfg);
    if (extra && !extra(ctx.asset, s.cand.dir, sb.asOf)) v.push('funding_oi');
    const ok = trend1hOk(ctx, sb.i, s.cand.dir) && v.length === 0 && s.score.total >= thresholdFor(ctx.asset, 'A', sb.asOf, cfg);
    if (ok && !out) { st.lastSignalTs = s.cand.ts; st.lastSignalDir = s.cand.dir; out = { asset: ctx.asset, setup: 'A', dir: s.cand.dir, i: sb.i, asOf: sb.asOf, levels: lv, score: s.score.total, C: ctx.c15[sb.i].c, vetoes: [] }; }
  }
  return out;
}

/** H2-3 candidate at bar i (decided later by vetoes). Excursion state is carried by the caller. */
export interface PocState { exc: null | { dir: Dir; start: number; va: { poc: number; vah: number; val: number }; ext: number } }
export interface PocCand { i: number; asOf: number; dir: Dir; poc: number; sl: number; C: number }
export function stepPoc(ctx: TfCtx, i: number, st: PocState, P: any, cfg: any): PocCand | null {
  const k = ctx.c15[i];
  if (st.exc) {
    const e = st.exc, d = e.dir, inside = k.c >= e.va.val && k.c <= e.va.vah;
    e.ext = d > 0 ? Math.min(e.ext, k.l) : Math.max(e.ext, k.h);
    if (inside) {
      st.exc = null;
      const adx = ctx.ind15.adx[i], a = ctx.atr15[i];
      if (!(adx < P.adx_max) || !(a > 0)) return null;
      const sl = e.ext - d * P.sl_buffer_atr * a;
      if (!(d * (e.va.poc - k.c) > 0) || !(d * (k.c - sl) > 0)) return null;
      return { i, asOf: k.ts + ctx.baseMs, dir: d, poc: e.va.poc, sl, C: k.c };
    }
    const stillOut = d > 0 ? k.c < e.va.val : k.c > e.va.vah;
    if (stillOut && i - e.start < P.max_excursion_bars) return null;
    st.exc = null;                                              // crossed to the other side or too long → reset, may restart below
  }
  const va = valueAreaAt(ctx, i - 1, P.profile_bars, cfg);    // reference known before bar i
  if (!va) return null;
  if (k.c < va.val) st.exc = { dir: 1, start: i, va, ext: k.l };
  else if (k.c > va.vah) st.exc = { dir: -1, start: i, va, ext: k.h };
  return null;
}
export function pocVetoes(ctx: TfCtx, c: PocCand, st: DecideState, active: boolean, news: NewsEvent[], cfg: any): string[] {
  const V = cfg.veto_detail, hits: string[] = [];
  if (newsBlocked(c.asOf, news, cfg)) hits.push('news');
  if (V.gold_assets.includes(ctx.asset) && isGoldClosed(c.asOf, cfg)) hits.push('gold_hours');
  const ar = ctx.atr15[c.i] / ctx.atrSma[c.i]; if (!Number.isFinite(ar) || ar > V.atr_regime_max || ar < V.atr_regime_min) hits.push('atr_regime');
  const recent = st.lastSignalTs !== null && ctx.c15[c.i].ts - st.lastSignalTs < V.dedup_bars * ctx.baseMs;
  if (active || (recent && st.lastSignalDir === c.dir)) hits.push('dedup');
  if (circuitBroken(st.risk, c.asOf, cfg)) hits.push('circuit_breaker');
  return hits;
}
export function pocLevels(c: PocCand, cfg: any): Levels {
  const w = cfg.entries.weights as [number, number, number], risk = c.dir * (c.C - c.sl);
  return { entries: [c.C, c.C, c.C], weights: w, avgEntry: c.C, sl: c.sl, risk, riskAtr: NaN, tp: [c.poc, c.poc, c.poc], tpR: [0, 0, 0].map(() => c.dir * (c.poc - c.C) / risk) as any, roomR: Infinity };
}
