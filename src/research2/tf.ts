/**
 * research-2: timeframe-generic context + nodes for the locked engine (H2-1 role mapping: base 1h, "1h" role 4h, "4h" role 1d).
 * The core setup/score/level functions read only ctx arrays (c15/ind15/atr15 = BASE bars, c1h/ind1h = MID, c4h/ind4h = TOP)
 * and have no time constants, so they are reused unchanged. Everything with a time constant is re-implemented here with the
 * bar length as a parameter. NO LOOKAHEAD: an HTF bar is used only once open + its length <= close of the base bar.
 */
import type { Candle } from '../core/types.js';
import type { MarketCtx } from '../core/context.js';
import { computeIndicators, atr, sma, type IndicatorCfg } from '../core/indicators.js';
import { volumeProfile, findHvns, findPivots, clusterPivots, mergeZones, strengthOf, zoneVolRatio, clampWidth, type NodeZone } from '../core/nodes.js';
import { MS } from '../core/time.js';

export interface TfCtx extends MarketCtx { baseMs: number; midMs: number; topMs: number }

/** Aggregate candles into buckets of stepMs (UTC-aligned); only fully elapsed buckets (open + step <= watermark) are emitted. */
export function aggregateMs(children: Candle[], stepMs: number, watermark: number): Candle[] {
  const out: Candle[] = []; let cur: Candle | null = null;
  for (const k of children) {
    const b = Math.floor(k.ts / stepMs) * stepMs;
    if (!cur || cur.ts !== b) { if (cur && cur.ts + stepMs <= watermark) out.push(cur); cur = { ts: b, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v }; }
    else { cur.h = Math.max(cur.h, k.h); cur.l = Math.min(cur.l, k.l); cur.c = k.c; cur.v += k.v; }
  }
  if (cur && cur.ts + stepMs <= watermark) out.push(cur);
  return out;
}

/** index of the last HTF bar CLOSED by the close of each base bar (−1 if none) */
export function htfIndexMs(base: Candle[], baseMs: number, htf: Candle[], step: number): Int32Array {
  const out = new Int32Array(base.length).fill(-1); let j = -1;
  for (let i = 0; i < base.length; i++) {
    const asOf = base[i].ts + baseMs;
    while (j + 1 < htf.length && htf[j + 1].ts + step <= asOf) j++;
    out[i] = j;
  }
  return out;
}

export function buildTfCtx(asset: string, c15: Candle[], baseMs: number, midMs: number, topMs: number, ic: IndicatorCfg, atrRegimeLen: number): TfCtx {
  const wm = c15.length ? c15[c15.length - 1].ts + 15 * MS.minute : 0;
  const base = aggregateMs(c15, baseMs, wm), mid = aggregateMs(c15, midMs, wm), top = aggregateMs(c15, topMs, wm);
  const ind = computeIndicators(base, ic), a = ind.atr.length ? ind.atr : atr(base, ic.atr_len);
  return {
    asset, c15: base, ind15: ind, atr15: a, atrSma: sma(a, atrRegimeLen),
    c1h: mid, ind1h: computeIndicators(mid, ic), c4h: top, ind4h: computeIndicators(top, ic),
    h1At: htfIndexMs(base, baseMs, mid, midMs), h4At: htfIndexMs(base, baseMs, top, topMs), baseMs, midMs, topMs,
  };
}

/** computeNodesAt (core/nodes.ts) with the bar lengths as parameters: base pivots = pivot_15m role, HTF pivots = pivot_1h role on MID bars. */
export function computeNodesAtTf(ctx: TfCtx, i: number, n: any, d: any): { nodes: NodeZone[]; profile: { poc: number; vah: number; val: number } | null } {
  const c = ctx.c15, Q = ctx.baseMs, H = ctx.midMs, asOf = c[i].ts + Q, close = c[i].c, a = ctx.atr15[i];
  if (!Number.isFinite(a) || a <= 0 || i + 1 < n.profile_lookback_candles) return { nodes: [], profile: null };
  const [minW, maxW] = d.hvn_width_atr.map((x: number) => x * a);
  const win = c.slice(i + 1 - n.profile_lookback_candles, i + 1);
  const p = volumeProfile(win, n.bin_atr_mult * a, d.gauss_sigma_bins, d.value_area_pct)!;
  const hvns = findHvns(p, n.hvn_ratio, d.hvn_range_frac, minW, maxW);
  const pvB = findPivots(c, d.pivot_15m[0], d.pivot_15m[1], Math.max(0, i + 1 - d.swing_lookback_15m), i, '15m', Q);
  const last = ctx.h1At[i], mid = ctx.c1h;
  const pvM = last < 0 ? [] : findPivots(mid, d.pivot_1h[0], d.pivot_1h[1], Math.max(0, last + 1 - d.swing_lookback_1h), last, '1h', H);
  const pivots = [...pvB, ...pvM].filter((x) => x.confirmedAt <= asOf);
  const clusters = clusterPivots(pivots, n.cluster_atr_mult * a, d.min_touches);
  const cands: any[] = [
    ...hvns.map((h) => ({ low: h.low, high: h.high, volRatio: h.volRatio, touches: 0, origin1h: false, lastTs: h.time, sources: ['hvn' as const] })),
    ...clusters.map((cl) => { const z = clampWidth(cl, (cl.low + cl.high) / 2, minW, maxW);
      return { ...z, volRatio: zoneVolRatio(p, z), touches: cl.touches, origin1h: cl.has1h, lastTs: cl.lastTs, sources: ['swing' as const] }; }),
  ];
  const merged = mergeZones(cands).map((z) => n.clamp_after_merge ? { ...z, ...clampWidth(z, (z.low + z.high) / 2, minW, maxW) } : z);
  const all = merged.map((z) => {
    const inside = pivots.filter((x) => x.price >= z.low && x.price <= z.high);
    const pivTs = inside.length ? Math.max(...inside.map((x) => x.ts)) : -Infinity, hvnTs = Number.isFinite(z.lastTs) ? z.lastTs : -Infinity;
    return strengthOf({ ...z, touches: inside.length, origin1h: inside.some((x) => x.tf === '1h'), lastTs: Math.max(pivTs, hvnTs) }, asOf, d);
  });
  const dist = (z: { low: number; high: number }) => close < z.low ? z.low - close : close > z.high ? close - z.high : 0;
  return { nodes: all.filter((z) => z.strength >= n.min_strength && dist(z) <= n.max_distance_atr * a), profile: { poc: p.poc, vah: p.vah, val: p.val } };
}

/** Value area / POC of the last `bars` closed base bars ending at i (H2-3). */
export function valueAreaAt(ctx: TfCtx, i: number, bars: number, cfg: any): { poc: number; vah: number; val: number } | null {
  const a = ctx.atr15[i]; if (!(a > 0) || i + 1 < bars) return null;
  const p = volumeProfile(ctx.c15.slice(i + 1 - bars, i + 1), cfg.nodes.bin_atr_mult * a, cfg.node_detail.gauss_sigma_bins, cfg.node_detail.value_area_pct);
  return p ? { poc: p.poc, vah: p.vah, val: p.val } : null;
}
