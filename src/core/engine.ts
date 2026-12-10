/**
 * Step-3 signal engine: one call per CLOSED 15m bar (live tick or backtest loop — same code).
 * Per tick: nodes at bar i (one computeNodesAt), pending breakouts → setup A retests, setup B, new breakouts,
 * then levels (§9), vetoes (§7), score (§8) and the threshold. State is small and JSON-serialisable (D1 in live).
 * NO LOOKAHEAD: only bars ≤ i are read; zones come from nodes at bar i−1; HTF bars only once closed.
 */
import type { MarketCtx } from './context.js';
import { computeNodesAt, type NodeZone } from './nodes.js';
import { detectBreakouts, checkRetest, detectSetupB, trend1hOk, type Breakout, type Candidate } from './setups.js';
import { buildLevels, type Levels } from './signal-build.js';
import { evaluateVetoes, type NewsEvent, type RiskState, type VetoId } from './veto.js';
import { scoreCandidate, thresholdFor, type ScoreResult } from './score.js';
import { MS } from './time.js';

export interface EngineState {
  prevNodesTs: number | null;          // open ts of the bar the stored nodes were computed at
  prevNodes: NodeZone[];
  breakouts: Breakout[];
  lastSignalTs: number | null;
  lastSignalDir?: 1 | -1 | null;
  risk: RiskState;
}
export const initialState = (): EngineState => ({ prevNodesTs: null, prevNodes: [], breakouts: [], lastSignalTs: null, risk: { consecutiveLosses: 0, dayLossR: 0, dayKey: 0 } });

export interface Evaluated {
  asset: string; cand: Candidate; asOf: number; levels: Levels; score: ScoreResult; threshold: number;
  trend1h: boolean; vetoes: VetoId[]; signal: boolean;
}
export interface StepResult { evaluated: Evaluated[]; newBreakouts: Breakout[]; nodes: NodeZone[]; scored: Scored[] }
export interface StepOpts { mode: 'live' | 'backtest'; news?: NewsEvent[]; crossConfirm?: number;
  /** step 4: a PENDING/ACTIVE trade on this asset (from the simulator / signal manager). Omit for detection-only runs. */
  active?: boolean }

export function stepEngine(ctx: MarketCtx, i: number, st: EngineState, cfg: any, opts: StepOpts): StepResult {
  const Q = 15 * MS.minute, bar = ctx.c15[i], asOf = bar.ts + Q;
  const nodesNow = computeNodesAt(ctx.c15, i, ctx.atr15, ctx.c1h, cfg.nodes, cfg.node_detail).nodes;
  // zones known BEFORE this bar closed (nodes at i−1); recompute if state is cold or not contiguous
  let prev = st.prevNodes;
  if (st.prevNodesTs !== bar.ts - Q) prev = i > 0 ? computeNodesAt(ctx.c15, i - 1, ctx.atr15, ctx.c1h, cfg.nodes, cfg.node_detail).nodes : [];
  if (!cfg.setup_detail.breakout_use_nodes_of_prev_bar) prev = nodesNow;

  const cands: Candidate[] = [];
  const keep: Breakout[] = [];
  for (const bo of st.breakouts) {
    const r = checkRetest(ctx, i, bo, cfg);
    if (r.status === 'candidate') cands.push(r.cand!);                  // consumed on its first confirmed retest
    else if (r.status === 'wait') keep.push(bo);
  }
  for (const b of detectSetupB(ctx, i, prev, cfg)) if (!cands.some((c) => c.dir === b.dir)) cands.push(b);   // A wins over B on the same bar/dir
  const fresh = detectBreakouts(ctx, i, prev, cfg);
  st.breakouts = [...keep, ...fresh].slice(-cfg.setup_detail.max_breakouts_tracked);

  const scored = cands.map((cand) => ({ cand, score: scoreCandidate(ctx, cand, asOf, cfg, opts.mode, opts.crossConfirm ?? 0) }))
    .sort((a, b) => b.score.total - a.score.total);
  const evaluated = decide(ctx, i, asOf, scored, nodesNow, st, cfg, opts);
  st.prevNodes = nodesNow; st.prevNodesTs = bar.ts;
  return { evaluated, newBreakouts: fresh, nodes: nodesNow, scored };
}

export interface Scored { cand: Candidate; score: ScoreResult }
/**
 * Decision part of a tick (shared by stepEngine and the walk-forward replay so both decide identically):
 * levels (§9) → vetoes (§7) → 1h trend → threshold (§8). Candidates in score order; a signal blocks the rest of the bar
 * through the dedup veto. Mutates st.lastSignalTs/Dir.
 */
export function decide(ctx: MarketCtx, i: number, asOf: number, scored: Scored[], nodesNow: NodeZone[], st: EngineState, cfg: any, opts: StepOpts): Evaluated[] {
  const evaluated: Evaluated[] = [];
  let activeNow = opts.active;
  for (const s of scored) {
    const levels = buildLevels(s.cand, ctx.atr15[i], nodesNow, cfg);
    const vetoes = evaluateVetoes({ ctx, cand: s.cand, lv: levels, asOf, lastSignalTs: st.lastSignalTs, news: opts.news ?? [], risk: st.risk,
      active: activeNow, lastSignalDir: st.lastSignalDir ?? null }, cfg);
    const trend1h = trend1hOk(ctx, i, s.cand.dir);
    const threshold = thresholdFor(ctx.asset, s.cand.setup, asOf, cfg);
    const signal = trend1h && vetoes.length === 0 && s.score.total >= threshold;
    if (signal) { st.lastSignalTs = s.cand.ts; st.lastSignalDir = s.cand.dir; if (activeNow !== undefined) activeNow = true; }
    evaluated.push({ asset: ctx.asset, cand: s.cand, asOf, levels, score: s.score, threshold, trend1h, vetoes, signal });
  }
  return evaluated;
}
