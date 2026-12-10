/**
 * Trading-node algorithm (spec §5). Pure and runtime-agnostic.
 *
 * NO LOOKAHEAD: `computeNodesAt(c15, i, c1h, ...)` uses only
 *   - 15m candles with index ≤ i (bar i is the bar that just closed),
 *   - 1h candles that had fully CLOSED by the close of bar i (open + 1h ≤ c15[i].ts + 15m),
 *   - pivots that are CONFIRMED by then: a L/R pivot at j is known only once bar j+R exists (≤ i).
 * Indicator inputs (ATR15) are causal arrays, read at index i only.
 */
import type { Candle } from './types.js';
import { MS } from './time.js';

export interface NodeCfg {
  profile_lookback_candles: number; bin_atr_mult: number; hvn_ratio: number; cluster_atr_mult: number;
  min_strength: number; max_distance_atr: number;
  /** false (default) = width clamp only before merge (step-2 behaviour, merged zones may exceed max); true = clamp again after merge around the merged mid. Open issue — user to decide. */
  clamp_after_merge?: boolean;
}
export interface NodeDetailCfg {
  gauss_sigma_bins: number; value_area_pct: number; hvn_range_frac: number; hvn_width_atr: [number, number];
  pivot_15m: [number, number]; pivot_1h: [number, number]; swing_lookback_15m: number; swing_lookback_1h: number;
  min_touches: number; vol_ratio_full: number; touches_cap: number; fresh_hours: number;
  score: { volume: number; touches: number; origin_1h: number; fresh: number };
}

// ───────────────────────── Volume profile ─────────────────────────
export interface Profile {
  lo: number; bin: number; raw: number[]; smooth: number[]; mean: number;
  poc: number; vah: number; val: number; pocIdx: number; vaLoIdx: number; vaHiIdx: number;
  /** volume-weighted mean candle open time per bin (for freshness) */
  binTime: number[];
}
export const binLow = (p: Pick<Profile, 'lo' | 'bin'>, k: number) => p.lo + k * p.bin;

export function gaussianKernel(sigma: number): number[] {
  const r = Math.max(1, Math.ceil(3 * sigma)); const k: number[] = [];
  for (let x = -r; x <= r; x++) k.push(Math.exp(-(x * x) / (2 * sigma * sigma)));
  const s = k.reduce((a, b) => a + b, 0); return k.map((v) => v / s);
}
/** Convolution with zero padding outside the profile range (volume outside the window is genuinely 0). */
export function smooth(raw: number[], sigma: number): number[] {
  if (sigma <= 0) return [...raw];
  const k = gaussianKernel(sigma), r = (k.length - 1) / 2;
  return raw.map((_, i) => { let s = 0; for (let j = -r; j <= r; j++) { const x = raw[i + j]; if (x !== undefined) s += x * k[j + r]; } return s; });
}

/** Volume profile of `win` with fixed bin size. Each candle's volume is spread uniformly over [low, high]. */
export function volumeProfile(win: Candle[], bin: number, sigma: number, vaPct: number): Profile | null {
  if (!win.length || !(bin > 0)) return null;
  let lo = Infinity, hi = -Infinity;
  for (const k of win) { lo = Math.min(lo, k.l); hi = Math.max(hi, k.h); }
  const n = Math.floor((hi - lo) / bin) + 1;
  const raw = new Array<number>(n).fill(0), tw = new Array<number>(n).fill(0);
  for (const k of win) {
    if (!(k.v > 0)) continue;
    if (k.h <= k.l) { const b = Math.min(n - 1, Math.floor((k.l - lo) / bin)); raw[b] += k.v; tw[b] += k.v * k.ts; continue; }
    const b0 = Math.floor((k.l - lo) / bin), b1 = Math.min(n - 1, Math.floor((k.h - lo) / bin));
    for (let b = b0; b <= b1; b++) {
      const a = Math.max(k.l, lo + b * bin), z = Math.min(k.h, lo + (b + 1) * bin);
      if (z <= a) continue;
      const vol = k.v * (z - a) / (k.h - k.l); raw[b] += vol; tw[b] += vol * k.ts;
    }
  }
  const s = smooth(raw, sigma);
  const total = s.reduce((a, b) => a + b, 0);
  let pocIdx = 0; for (let b = 1; b < n; b++) if (s[b] > s[pocIdx]) pocIdx = b;
  // Value area: grow from the POC, each step adding the larger neighbouring bin, until ≥ vaPct of total.
  let a = pocIdx, z = pocIdx, acc = s[pocIdx];
  while (acc < vaPct * total && (a > 0 || z < n - 1)) {
    const up = z < n - 1 ? s[z + 1] : -1, dn = a > 0 ? s[a - 1] : -1;
    if (up >= dn) acc += s[++z]; else acc += s[--a];
  }
  const binTime = raw.map((v, b) => v > 0 ? tw[b] / v : NaN);
  return { lo, bin, raw, smooth: s, mean: total / n, pocIdx, vaLoIdx: a, vaHiIdx: z,
    poc: lo + (pocIdx + 0.5) * bin, val: lo + a * bin, vah: lo + (z + 1) * bin, binTime };
}

export interface Zone { low: number; high: number }
export interface Hvn extends Zone { peakIdx: number; peak: number; volRatio: number; time: number }
/** Clamp a zone's width to [minW, maxW] around `center` (keeps the center). */
export function clampWidth(z: Zone, center: number, minW: number, maxW: number): Zone {
  const w = z.high - z.low;
  if (w < minW) return { low: center - minW / 2, high: center + minW / 2 };
  if (w > maxW) {
    // shrink around the peak, but keep the peak inside and stay within the original range where possible
    let low = Math.max(z.low, center - maxW / 2); let high = low + maxW;
    if (high > z.high) { high = z.high; low = high - maxW; }
    return { low, high };
  }
  return z;
}
/** HVNs: local maxima of the smoothed profile ≥ ratio × mean; range = contiguous bins > frac × peak; width clamped. */
export function findHvns(p: Profile, ratio: number, frac: number, minW: number, maxW: number): Hvn[] {
  const s = p.smooth, n = s.length, out: Hvn[] = [];
  for (let b = 0; b < n; b++) {
    const left = b > 0 ? s[b - 1] : -Infinity, right = b < n - 1 ? s[b + 1] : -Infinity;
    if (!(s[b] >= left && s[b] > right)) continue;           // plateau → its right-most bin... first-left rule
    if (s[b] < ratio * p.mean) continue;
    let a = b, z = b;
    while (a > 0 && s[a - 1] > frac * s[b]) a--;
    while (z < n - 1 && s[z + 1] > frac * s[b]) z++;
    const center = p.lo + (b + 0.5) * p.bin;
    const zone = clampWidth({ low: p.lo + a * p.bin, high: p.lo + (z + 1) * p.bin }, center, minW, maxW);
    // volume-weighted time of the zone's bins (freshness of an HVN)
    let tv = 0, vv = 0; for (let k = a; k <= z; k++) if (p.raw[k] > 0) { tv += p.binTime[k] * p.raw[k]; vv += p.raw[k]; }
    out.push({ ...zone, peakIdx: b, peak: s[b], volRatio: s[b] / p.mean, time: vv > 0 ? tv / vv : NaN });
  }
  return out;
}

// ───────────────────────── Swings ─────────────────────────
export interface Pivot { ts: number; price: number; kind: 'high' | 'low'; tf: '15m' | '1h'; confirmedAt: number }
/**
 * Pivots on candles[0..lastIdx]. A pivot high at j: high[j] > every high in the L bars before and ≥ every high in
 * the R bars after (ties to the right do not cancel it; a later equal high cannot itself be a pivot because of the
 * strict left rule). Mirror for lows. Only j with j + R ≤ lastIdx are returned → no lookahead.
 */
export function findPivots(c: Candle[], left: number, right: number, firstIdx: number, lastIdx: number, tf: '15m' | '1h', tfMs: number): Pivot[] {
  const out: Pivot[] = [];
  for (let j = Math.max(firstIdx, left); j + right <= lastIdx; j++) {
    let isH = true, isL = true;
    for (let k = j - left; k < j && (isH || isL); k++) { if (c[k].h >= c[j].h) isH = false; if (c[k].l <= c[j].l) isL = false; }
    for (let k = j + 1; k <= j + right && (isH || isL); k++) { if (c[k].h > c[j].h) isH = false; if (c[k].l < c[j].l) isL = false; }
    const confirmedAt = c[j + right].ts + tfMs;                       // close time of the confirming bar
    if (isH) out.push({ ts: c[j].ts, price: c[j].h, kind: 'high', tf, confirmedAt });
    if (isL) out.push({ ts: c[j].ts, price: c[j].l, kind: 'low', tf, confirmedAt });
  }
  return out;
}
export interface SwingCluster extends Zone { touches: number; pivots: Pivot[]; has1h: boolean; lastTs: number }
/** Single-linkage clustering on price: consecutive sorted pivots ≤ maxGap apart join the same cluster. */
export function clusterPivots(pv: Pivot[], maxGap: number, minTouches: number): SwingCluster[] {
  const s = [...pv].sort((a, b) => a.price - b.price || a.ts - b.ts);
  const out: SwingCluster[] = []; let cur: Pivot[] = [];
  const flush = () => {
    if (cur.length >= minTouches) out.push({ low: cur[0].price, high: cur[cur.length - 1].price, touches: cur.length, pivots: cur,
      has1h: cur.some((p) => p.tf === '1h'), lastTs: Math.max(...cur.map((p) => p.ts)) });
    cur = [];
  };
  for (const p of s) { if (cur.length && p.price - cur[cur.length - 1].price > maxGap) flush(); cur.push(p); }
  flush();
  return out;
}

// ───────────────────────── Merge + strength ─────────────────────────
export interface NodeZone extends Zone {
  strength: number; volRatio: number; touches: number; origin1h: boolean; lastTs: number;
  sources: ('hvn' | 'swing')[];
  parts: { volume: number; touches: number; origin_1h: number; fresh: number };
}
interface Cand extends Zone { volRatio: number; touches: number; origin1h: boolean; lastTs: number; sources: ('hvn' | 'swing')[] }
/** Merge overlapping (or touching) zones; combined: union range, max volume ratio, summed touches, any 1h origin, newest time. */
export function mergeZones<T extends Cand>(zs: T[]): Cand[] {
  const s = [...zs].sort((a, b) => a.low - b.low); const out: Cand[] = [];
  for (const z of s) {
    const last = out[out.length - 1];
    if (last && z.low <= last.high) {
      last.high = Math.max(last.high, z.high); last.volRatio = Math.max(last.volRatio, z.volRatio); last.touches += z.touches;
      last.origin1h ||= z.origin1h; last.lastTs = Math.max(last.lastTs, z.lastTs);
      for (const x of z.sources) if (!last.sources.includes(x)) last.sources.push(x);
    } else out.push({ low: z.low, high: z.high, volRatio: z.volRatio, touches: z.touches, origin1h: z.origin1h, lastTs: z.lastTs, sources: [...z.sources] });
  }
  return out;
}
export function strengthOf(z: Cand, now: number, d: NodeDetailCfg): NodeZone {
  const sc = d.score;
  const volume = z.volRatio > 1 ? sc.volume * Math.min(1, (z.volRatio - 1) / (d.vol_ratio_full - 1)) : 0;
  const touches = sc.touches * Math.min(z.touches, d.touches_cap) / d.touches_cap;
  const origin_1h = z.origin1h ? sc.origin_1h : 0;
  const fresh = Number.isFinite(z.lastTs) && now - z.lastTs < d.fresh_hours * MS.hour ? sc.fresh : 0;
  const parts = { volume, touches, origin_1h, fresh };
  return { ...z, parts, strength: Math.min(100, volume + touches + origin_1h + fresh) };
}
/** Volume ratio of an arbitrary zone from the profile: max smoothed bin inside the zone / mean bin. */
export function zoneVolRatio(p: Profile, z: Zone): number {
  let m = 0;
  for (let b = 0; b < p.smooth.length; b++) { const a = p.lo + b * p.bin, e = a + p.bin; if (e > z.low && a < z.high) m = Math.max(m, p.smooth[b]); }
  return p.mean > 0 ? m / p.mean : 0;
}

// ───────────────────────── Orchestration ─────────────────────────
export interface NodesResult {
  asOf: number;            // close time of bar i (ms) = when these nodes become usable
  close: number; atr: number;
  profile: { poc: number; vah: number; val: number; bin: number } | null;
  nodes: NodeZone[];       // kept (strength ≥ min, within max distance), sorted by price
  all: NodeZone[];         // before the keep filter (debug / charts)
}
/**
 * Nodes at 15m bar i. `atr15` is the causal ATR(14) array for c15. c1h must be the 1h candles of the same asset
 * (any range; only those closed by the close of bar i are used).
 */
export function computeNodesAt(c15: Candle[], i: number, atr15: number[], c1h: Candle[], n: NodeCfg, d: NodeDetailCfg): NodesResult {
  const Q = 15 * MS.minute, H = MS.hour;
  const asOf = c15[i].ts + Q, close = c15[i].c, a = atr15[i];
  if (!Number.isFinite(a) || a <= 0 || i + 1 < n.profile_lookback_candles) return { asOf, close, atr: a, profile: null, nodes: [], all: [] };
  const [minW, maxW] = d.hvn_width_atr.map((x) => x * a);
  // (a) volume profile over the last N closed candles
  const win = c15.slice(i + 1 - n.profile_lookback_candles, i + 1);
  const p = volumeProfile(win, n.bin_atr_mult * a, d.gauss_sigma_bins, d.value_area_pct)!;
  const hvns = findHvns(p, n.hvn_ratio, d.hvn_range_frac, minW, maxW);
  // (b) swings: 15m pivots in the lookback, 1h pivots from closed 1h candles; all must be confirmed by asOf
  const pv15 = findPivots(c15, d.pivot_15m[0], d.pivot_15m[1], Math.max(0, i + 1 - d.swing_lookback_15m), i, '15m', Q);
  let last1h = -1; // index of the last 1h candle closed by asOf (binary search)
  { let lo = 0, hi = c1h.length - 1; while (lo <= hi) { const m = (lo + hi) >> 1; if (c1h[m].ts + H <= asOf) { last1h = m; lo = m + 1; } else hi = m - 1; } }
  const pv1h = last1h < 0 ? [] : findPivots(c1h, d.pivot_1h[0], d.pivot_1h[1], Math.max(0, last1h + 1 - d.swing_lookback_1h), last1h, '1h', H);
  const pivots = [...pv15, ...pv1h].filter((x) => x.confirmedAt <= asOf);
  const clusters = clusterPivots(pivots, n.cluster_atr_mult * a, d.min_touches);
  // (c) candidates → merge → strength → keep
  const cands: Cand[] = [
    ...hvns.map((h) => ({ low: h.low, high: h.high, volRatio: h.volRatio, touches: 0, origin1h: false, lastTs: h.time, sources: ['hvn' as const] })),
    ...clusters.map((cl) => {
      const z = clampWidth(cl, (cl.low + cl.high) / 2, minW, maxW);
      return { ...z, volRatio: zoneVolRatio(p, z), touches: cl.touches, origin1h: cl.has1h, lastTs: cl.lastTs, sources: ['swing' as const] };
    }),
  ];
  // Merge, then derive touches / 1h-origin / last touch from the DISTINCT confirmed pivots inside the merged zone
  // (so a level that is both an HVN and a swing cluster is not double counted).
  const merged = mergeZones(cands).map((z) => n.clamp_after_merge ? { ...z, ...clampWidth(z, (z.low + z.high) / 2, minW, maxW) } : z);
  const all = merged.map((z) => {
    const inside = pivots.filter((x) => x.price >= z.low && x.price <= z.high);
    const pivTs = inside.length ? Math.max(...inside.map((x) => x.ts)) : -Infinity;
    const hvnTs = Number.isFinite(z.lastTs) ? z.lastTs : -Infinity;
    return strengthOf({ ...z, touches: inside.length, origin1h: inside.some((x) => x.tf === '1h'), lastTs: Math.max(pivTs, hvnTs) }, asOf, d);
  });
  const dist = (z: Zone) => close < z.low ? z.low - close : close > z.high ? close - z.high : 0;
  const nodes = all.filter((z) => z.strength >= n.min_strength && dist(z) <= n.max_distance_atr * a);
  return { asOf, close, atr: a, profile: { poc: p.poc, vah: p.vah, val: p.val, bin: p.bin }, nodes, all };
}
