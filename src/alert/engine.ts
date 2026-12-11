/**
 * Alert engine (DECISIONS.md A0–A3, docs/spec-alert-v0.1.md). PURE and runtime-agnostic.
 * INFORMATION ONLY: produces market-structure events (strong-node reach, node breakout, retest of a broken zone,
 * optional POC / value-area events). It never builds entries, stops, targets or scores.
 *
 * Determinism / resumability: `stepAlertBar` for 15m bar T reads only fixed-length windows that END at T
 * (cfg.alerts.windows) plus the per-asset state left by bar T−1. Processing bars one by one in any number of runs
 * gives exactly the same events and state as one run (tests/alerts-runner.test.ts).
 *
 * Imports are restricted on purpose: NO score.ts / signal-build.ts / sim.ts / manager.ts / live.ts / engine.ts
 * (guarded by a test).
 */
import type { Candle } from '../core/types.js';
import { MS } from '../core/time.js';
import { buildCtx, type MarketCtx } from '../core/context.js';
import { computeNodesAt, type NodeZone } from '../core/nodes.js';
import { detectBreakouts, trend1hOk, trend4hOk, outEdge, inEdge, idxOf, type Dir } from '../core/setups.js';

export const Q = 15 * MS.minute;
export type AlertType = 'node_reach' | 'node_breakout' | 'retest' | 'va_poc_cross' | 'va_exit' | 'va_return' | 'node_reach_live';
export interface ZoneInfo {
  low: number; high: number; strength: number; touches: number; origin1h: boolean; sources: string[];
  parts: { volume: number; touches: number; origin_1h: number; fresh: number };
}
export interface ProfileInfo { poc: number; vah: number; val: number }
export interface CtxInfo { trend1h: Dir | 0; trend4h: Dir | 0; adx1h: number | null; atrRatio: number | null }
export interface AlertEvent {
  key: string; asset: string; type: AlertType; dir: Dir | 0;
  barTs: number;          // open time of the 15m bar (UTC ms)
  asOf: number;           // close time of that bar = moment the event became knowable (UTC ms); live: tick time
  close: number; atr: number;
  zone?: ZoneInfo; level?: { name: 'POC' | 'VAH' | 'VAL'; price: number };
  metrics: { closeBeyondAtr?: number; volRatio?: number; bodyPct?: number; barsSinceBreakout?: number; breakoutTs?: number };
  profile: ProfileInfo | null; ctx: CtxInfo; nextNode: ZoneInfo | null;
  /** nearest kept node strictly above / below the price (event zone excluded) — shown as «گره مجاور» (A10, neutral wording) */
  adjacent?: Adjacent;
}
export interface Adjacent { above: ZoneInfo | null; below: ZoneInfo | null }
export interface PendingBreakout { ts: number; dir: Dir; zone: { low: number; high: number; strength: number } }
export interface AssetState {
  lastTs: number | null;                                   // open time of the last processed 15m bar
  breakouts: PendingBreakout[];
  recent: { ts: number; type: AlertType; low: number; high: number }[];   // engine-stage cooldown memory
  vaLast: Record<string, number>;                          // value-area event cooldown per level
  lastNodes: { barTs: number; asOf: number; close: number; atr: number; profile: ProfileInfo | null; ctx: CtxInfo; nodes: ZoneInfo[] } | null;
}
export const initialAssetState = (): AssetState => ({ lastTs: null, breakouts: [], recent: [], vaLast: {}, lastNodes: null });

const r = (x: number, d = 6) => Math.round(x * 10 ** d) / 10 ** d;
export const zoneInfo = (z: NodeZone): ZoneInfo => ({ low: r(z.low), high: r(z.high), strength: r(z.strength, 2), touches: z.touches, origin1h: z.origin1h,
  sources: [...z.sources], parts: { volume: r(z.parts.volume, 2), touches: r(z.parts.touches, 2), origin_1h: r(z.parts.origin_1h, 2), fresh: r(z.parts.fresh, 2) } });
export const eventKey = (asset: string, type: AlertType, dir: number, barTs: number, lo: number, hi: number) =>
  `${asset}|${type}|${dir}|${barTs}|${lo.toFixed(4)}|${hi.toFixed(4)}`;
const overlaps = (a: { low: number; high: number }, b: { low: number; high: number }) => a.low <= b.high && b.low <= a.high;
const inside = (p: number, z: { low: number; high: number }) => p >= z.low && p <= z.high;

/** Fixed windows ending at 15m index i15 (1h/4h: only bars CLOSED by the close of bar i15). */
export function windowsEndingAt(c15: Candle[], i15: number, c1h: Candle[], c4h: Candle[], win: { c15: number; c1h: number; c4h: number }) {
  const asOf = c15[i15].ts + Q;
  const upto = (a: Candle[], step: number) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m].ts + step <= asOf) lo = m + 1; else hi = m; } return lo; };
  const n1 = upto(c1h, MS.hour), n4 = upto(c4h, 4 * MS.hour);
  return { c15: c15.slice(Math.max(0, i15 + 1 - win.c15), i15 + 1), c1h: c1h.slice(Math.max(0, n1 - win.c1h), n1), c4h: c4h.slice(Math.max(0, n4 - win.c4h), n4) };
}

function ctxInfo(ctx: MarketCtx, i: number): CtxInfo {
  const t1: Dir | 0 = trend1hOk(ctx, i, 1) ? 1 : trend1hOk(ctx, i, -1) ? -1 : 0;
  const t4: Dir | 0 = trend4hOk(ctx, i, 1) ? 1 : trend4hOk(ctx, i, -1) ? -1 : 0;
  const h = ctx.h1At[i], adx = h >= 0 ? ctx.ind1h.adx[h] : NaN, ar = ctx.atr15[i] / ctx.atrSma[i];
  return { trend1h: t1, trend4h: t4, adx1h: Number.isFinite(adx) ? r(adx, 2) : null, atrRatio: Number.isFinite(ar) ? r(ar, 3) : null };
}
function nextNodeFrom(nodes: NodeZone[], price: number, dir: Dir | 0, exclude?: { low: number; high: number }): ZoneInfo | null {
  if (!dir) return null;
  const c = nodes.filter((z) => !(exclude && overlaps(z, exclude)) && (dir > 0 ? z.low > price : z.high < price));
  if (!c.length) return null;
  c.sort((a, b) => dir > 0 ? a.low - b.low : b.high - a.high);
  return zoneInfo(c[0]);
}

/** Nodes strictly above (low > price) and below (high < price), nearest first, `k` per side; zones overlapping `exclude` are skipped. */
export function nodesAround<T extends { low: number; high: number }>(nodes: T[], price: number, k = 1, exclude?: { low: number; high: number }) {
  const c = nodes.filter((z) => !(exclude && overlaps(z, exclude)));
  return { above: c.filter((z) => z.low > price).sort((a, b) => a.low - b.low).slice(0, k), below: c.filter((z) => z.high < price).sort((a, b) => b.high - a.high).slice(0, k),
    inside: c.filter((z) => inside(price, z)) };
}
export function adjacentOf(nodes: (NodeZone | ZoneInfo)[], price: number, exclude?: { low: number; high: number }): Adjacent {
  const a = nodesAround(nodes, price, 1, exclude), zi = (z?: NodeZone | ZoneInfo) => z ? zoneInfo(z as NodeZone) : null;   // zoneInfo(ZoneInfo) is an identity copy
  return { above: zi(a.above[0]), below: zi(a.below[0]) };
}

/**
 * Process ONE closed 15m bar (the last bar of `w.c15`). Mutates `st` and returns the events of this bar
 * (engine-stage cooldown already applied; delivery-stage rules — daily cap, staleness, intrabar suppression — are in the runner).
 */
export function stepAlertBar(asset: string, w: { c15: Candle[]; c1h: Candle[]; c4h: Candle[] }, st: AssetState, cfg: any): AlertEvent[] {
  const A = cfg.alerts, i = w.c15.length - 1, bar = w.c15[i], barTs = bar.ts, asOf = barTs + Q;
  st.lastTs = barTs;
  if (i < 1) return [];
  const ctx = buildCtx(asset, w.c15, w.c1h, w.c4h, cfg.indicators, cfg.veto_detail.atr_regime_len);
  const now = computeNodesAt(w.c15, i, ctx.atr15, w.c1h, cfg.nodes, cfg.node_detail);
  const prev = computeNodesAt(w.c15, i - 1, ctx.atr15, w.c1h, cfg.nodes, cfg.node_detail);
  const atr = ctx.atr15[i], c = bar.c, pc = w.c15[i - 1].c;
  const profile: ProfileInfo | null = prev.profile ? { poc: r(prev.profile.poc), vah: r(prev.profile.vah), val: r(prev.profile.val) } : null;
  const ci = ctxInfo(ctx, i), out: AlertEvent[] = [];
  st.lastNodes = { barTs, asOf, close: c, atr: r(atr), profile: now.profile ? { poc: r(now.profile.poc), vah: r(now.profile.vah), val: r(now.profile.val) } : null, ctx: ci, nodes: now.nodes.map(zoneInfo) };
  if (!(atr > 0)) return [];
  const cool = A.cooldown_bars * Q;
  st.recent = st.recent.filter((x) => barTs - x.ts < cool);
  const cooled = (type: AlertType, z: { low: number; high: number }) => st.recent.some((x) => x.type === type && overlaps(x, z));
  const emit = (ev: Omit<AlertEvent, 'key' | 'asset' | 'barTs' | 'asOf' | 'close' | 'atr' | 'profile' | 'ctx'>, cooldown = true) => {
    const z = ev.zone ?? (ev.level ? { low: ev.level.price, high: ev.level.price } : { low: c, high: c });
    if (cooldown && cooled(ev.type, z)) return;
    const key = eventKey(asset, ev.type, ev.dir, barTs, z.low, z.high);
    if (out.some((x) => x.key === key)) return;                                       // two pending breakouts mapping to one zone → one event
    out.push({ key, asset, barTs, asOf, close: c, atr: r(atr), profile, ctx: ci, ...ev });
    st.recent.push({ ts: barTs, type: ev.type, low: z.low, high: z.high });
  };

  // 1) retest of pending breakouts (state from earlier bars; evaluated on bar i only — sequential processing keeps it exact)
  const D = cfg.setup_detail, S = cfg.setup, [w0, w1] = A.retest_window as [number, number], keep: PendingBreakout[] = [];
  for (const bo of st.breakouts) {
    const b = idxOf(w.c15, bo.ts); if (b < 0 || b >= i) continue;
    const d = bo.dir, z = bo.zone, k = i - b;
    if (d * (c - inEdge(z, d)) < -S.max_penetration_atr * atr) continue;             // invalidated
    if (k > w1) continue;                                                            // window over
    const extreme = d > 0 ? bar.l : bar.h;
    if (k >= w0 && d * (extreme - outEdge(z, d)) <= D.retest_band_atr * atr) {
      const full = prev.nodes.find((n) => overlaps(n, z));
      emit({ type: 'retest', dir: d, zone: full ? zoneInfo(full) : { low: z.low, high: z.high, strength: z.strength, touches: 0, origin1h: false, sources: [], parts: { volume: 0, touches: 0, origin_1h: 0, fresh: 0 } },
        metrics: { barsSinceBreakout: k, breakoutTs: bo.ts }, nextNode: nextNodeFrom(now.nodes, c, d, z), adjacent: adjacentOf(now.nodes, c, z) }, false);   // once per breakout
      continue;
    }
    keep.push(bo);
  }
  st.breakouts = keep;

  // 2) breakouts (spec §6 A2 unchanged) of nodes known at bar i−1
  const boNodes = prev.nodes.filter((z) => z.strength >= A.breakout_node_min);
  for (const bo of detectBreakouts(ctx, i, boNodes, cfg)) {
    const full = boNodes.find((n) => n.low === bo.zone.low && n.high === bo.zone.high);
    st.breakouts = st.breakouts.filter((p) => !(p.dir === bo.dir && overlaps(p.zone, bo.zone)));
    st.breakouts.push({ ts: bo.ts, dir: bo.dir, zone: bo.zone });
    if (st.breakouts.length > D.max_breakouts_tracked) st.breakouts.shift();
    emit({ type: 'node_breakout', dir: bo.dir, zone: full ? zoneInfo(full) : undefined,
      metrics: { closeBeyondAtr: r(bo.closeBeyondAtr, 3), volRatio: r(bo.volRatio, 3), bodyPct: r(bo.bodyPct, 3) }, nextNode: nextNodeFrom(now.nodes, c, bo.dir, bo.zone), adjacent: adjacentOf(now.nodes, c, bo.zone) });
  }

  // 3) price reaching a strong node: close inside a strong zone (known at i−1) that the previous close was outside of
  for (const z of prev.nodes) {
    if (z.strength < A.strong_node_min || !inside(c, z) || inside(pc, z)) continue;
    const d: Dir = pc < z.low ? 1 : -1;
    emit({ type: 'node_reach', dir: d, zone: zoneInfo(z), metrics: {}, nextNode: nextNodeFrom(now.nodes, c, d, z), adjacent: adjacentOf(now.nodes, c, z) });
  }

  // 4) optional POC / value-area events (default OFF)
  if (A.value_area_events && profile) {
    const vac = A.value_area_cooldown_bars * Q;
    const lvl = (name: 'POC' | 'VAH' | 'VAL', type: AlertType, dir: Dir, price: number) => {
      const k = `${name}|${type}`; if (st.vaLast[k] !== undefined && barTs - st.vaLast[k] < vac) return;
      st.vaLast[k] = barTs; emit({ type, dir, level: { name, price }, metrics: {}, nextNode: nextNodeFrom(now.nodes, c, dir), adjacent: adjacentOf(now.nodes, c) }, false);
    };
    const { poc, vah, val } = profile;
    if ((pc - poc) * (c - poc) < 0) lvl('POC', 'va_poc_cross', c > poc ? 1 : -1, poc);
    if (pc <= vah && c > vah) lvl('VAH', 'va_exit', 1, vah);
    if (pc > vah && c <= vah) lvl('VAH', 'va_return', -1, vah);
    if (pc >= val && c < val) lvl('VAL', 'va_exit', -1, val);
    if (pc < val && c >= val) lvl('VAL', 'va_return', 1, val);
  }
  return out;
}

/**
 * Intra-candle check (VPS only, A6): latest traded price vs the strong nodes saved at the last 15m close.
 * Pure; does NOT touch the 15m engine state. One event per zone per current 15m bar (dedupe by key in the runner).
 */
export function intrabarEvents(asset: string, price: number, tickTs: number, st: AssetState, cfg: any): AlertEvent[] {
  const L = st.lastNodes; if (!L || !(price > 0)) return [];
  const curBar = Math.floor(tickTs / Q) * Q;
  if (curBar !== L.asOf) return [];               // nodes must be those of the bar that closed right before the current one
  const out: AlertEvent[] = [];
  for (const z of L.nodes) {
    if (z.strength < cfg.alerts.strong_node_min || !inside(price, z) || inside(L.close, z)) continue;
    const d: Dir = L.close < z.low ? 1 : -1;
    const others = L.nodes.filter((n) => n !== z && (d > 0 ? n.low > price : n.high < price)).sort((a, b) => d > 0 ? a.low - b.low : b.high - a.high);
    out.push({ key: eventKey(asset, 'node_reach_live', d, curBar, z.low, z.high), asset, type: 'node_reach_live', dir: d, barTs: curBar, asOf: tickTs,
      close: price, atr: L.atr, zone: z, metrics: {}, profile: L.profile, ctx: L.ctx, nextNode: others[0] ?? null, adjacent: adjacentOf(L.nodes, price, z) });
  }
  return out;
}
