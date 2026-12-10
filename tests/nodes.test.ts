import { describe, it, expect } from 'vitest';
import { volumeProfile, findHvns, findPivots, clusterPivots, mergeZones, computeNodesAt, gaussianKernel, clampWidth, strengthOf } from '../src/core/nodes.js';
import { atr } from '../src/core/indicators.js';
import { loadConfig } from '../src/node/config.js';
import type { Candle } from '../src/core/types.js';
import { MS } from '../src/core/time.js';
const Q = 15 * MS.minute, T0 = Date.UTC(2026, 0, 1);
const cfg: any = loadConfig();
const bar = (i: number, l: number, h: number, v = 1, c = (l + h) / 2): Candle => ({ ts: T0 + i * Q, o: c, h, l, c, v });

describe('volume profile', () => {
  // 100 candles: background 90..110 (v=1), plus 20 heavy candles in 99..101 (v=10)
  const win = [...Array(80)].map((_, i) => bar(i, 90, 110, 1)).concat([...Array(20)].map((_, i) => bar(80 + i, 99, 101, 10)));
  const p = volumeProfile(win, 1, 1.5, 0.7)!;
  it('uniform spread conserves volume', () => { expect(p.raw.reduce((a, b) => a + b, 0)).toBeCloseTo(80 + 200); });
  it('gaussian kernel normalised, symmetric', () => { const k = gaussianKernel(1.5); expect(k.reduce((a, b) => a + b, 0)).toBeCloseTo(1); expect(k[0]).toBeCloseTo(k[k.length - 1]); });
  it('POC at the heavy level', () => { expect(Math.abs(p.poc - 100)).toBeLessThanOrEqual(1); });
  it('value area contains ≥70% of smoothed volume and brackets the POC', () => {
    const s = p.smooth, tot = s.reduce((a, b) => a + b, 0), inVa = s.slice(p.vaLoIdx, p.vaHiIdx + 1).reduce((a, b) => a + b, 0);
    expect(inVa / tot).toBeGreaterThanOrEqual(0.7); expect(p.val).toBeLessThan(p.poc); expect(p.vah).toBeGreaterThan(p.poc);
    expect(p.val).toBeGreaterThan(90); expect(p.vah).toBeLessThan(110);
  });
  it('one HVN at the heavy level, width clamped to [0.3,1.2]×ATR', () => {
    const atrV = 5, h = findHvns(p, 1.5, 0.6, 0.3 * atrV, 1.2 * atrV);
    expect(h.length).toBe(1); expect(h[0].low).toBeLessThanOrEqual(100); expect(h[0].high).toBeGreaterThanOrEqual(100);
    expect(h[0].high - h[0].low).toBeGreaterThanOrEqual(1.5 - 1e-9); expect(h[0].high - h[0].low).toBeLessThanOrEqual(6 + 1e-9);
    expect(h[0].volRatio).toBeGreaterThanOrEqual(1.5);
  });
  it('two separated heavy levels → two HVNs; flat profile → none', () => {
    const w2 = [...Array(60)].map((_, i) => bar(i, 90, 130, 1)).concat([...Array(20)].map((_, i) => bar(60 + i, 99, 101, 10)), [...Array(20)].map((_, i) => bar(80 + i, 119, 121, 10)));
    expect(findHvns(volumeProfile(w2, 1, 1.5, 0.7)!, 1.5, 0.6, 1.5, 6).length).toBe(2);
    expect(findHvns(volumeProfile([...Array(50)].map((_, i) => bar(i, 90, 110, 1)), 1, 1.5, 0.7)!, 1.5, 0.6, 1.5, 6).length).toBe(0);
  });
  it('clampWidth widens narrow and narrows wide zones around the center', () => {
    expect(clampWidth({ low: 10, high: 10.2 }, 10.1, 1, 3)).toEqual({ low: 9.6, high: 10.6 });
    const w = clampWidth({ low: 0, high: 10 }, 2, 1, 3); expect(w.high - w.low).toBeCloseTo(3); expect(w.low).toBeLessThanOrEqual(2); expect(w.high).toBeGreaterThanOrEqual(2);
  });
});

describe('swings', () => {
  // zig-zag: highs at 110 at bars 10 and 30, low 90 at bar 20
  const c: Candle[] = [...Array(41)].map((_, i) => { const m = 100 + 10 * Math.cos((i - 10) * Math.PI / 10); return bar(i, m - 1, m + 1); });
  it('5/5 pivots found and confirmed only R bars later', () => {
    const pv = findPivots(c, 5, 5, 0, 40, '15m', Q);
    expect(pv.filter((p) => p.kind === 'high').map((p) => (p.ts - T0) / Q)).toEqual([10, 30]);
    expect(pv.filter((p) => p.kind === 'low').map((p) => (p.ts - T0) / Q)).toEqual([20]);
    expect(pv.find((p) => p.kind === 'low')!.confirmedAt).toBe(T0 + 26 * Q);   // close of bar 25
    expect(findPivots(c, 5, 5, 0, 34, '15m', Q).some((p) => p.ts === T0 + 30 * Q)).toBe(false);  // bar 30 not yet confirmed at 34
  });
  it('clustering ≤ 0.35×ATR joins, ≥2 touches required', () => {
    const P = (price: number, tf: '15m' | '1h' = '15m') => ({ ts: T0, price, kind: 'high' as const, tf, confirmedAt: T0 });
    const cl = clusterPivots([P(100), P(100.3), P(100.5, '1h'), P(103), P(110), P(110.2)], 0.35, 2);
    expect(cl.map((x) => [x.low, x.high, x.touches, x.has1h])).toEqual([[100, 100.5, 3, true], [110, 110.2, 2, false]]);
  });
});

describe('merge + strength', () => {
  const Z = (low: number, high: number, touches = 0) => ({ low, high, volRatio: 2, touches, origin1h: false, lastTs: 0, sources: ['hvn' as const] });
  it('overlapping zones merge, disjoint stay', () => {
    const m = mergeZones([Z(10, 12, 1), Z(11, 13, 2), Z(20, 21)]);
    expect(m.map((x) => [x.low, x.high, x.touches])).toEqual([[10, 13, 3], [20, 21, 0]]);
  });
  it('strength components: volume≤40, touches 25 capped at 4, 1h 20, fresh 15', () => {
    const d = cfg.node_detail;
    const s = strengthOf({ low: 0, high: 1, volRatio: 10, touches: 9, origin1h: true, lastTs: T0, sources: ['swing'] }, T0 + MS.hour, d);
    expect(s.parts).toEqual({ volume: 40, touches: 25, origin_1h: 20, fresh: 15 }); expect(s.strength).toBe(100);
    const t = strengthOf({ low: 0, high: 1, volRatio: 2, touches: 2, origin1h: false, lastTs: T0, sources: ['swing'] }, T0 + 49 * MS.hour, d);
    expect(t.parts.volume).toBeCloseTo(20); expect(t.parts.touches).toBeCloseTo(12.5); expect(t.parts.fresh).toBe(0);
  });
});

describe('no lookahead (nodes)', () => {
  function walk(n: number, seed = 11): Candle[] {
    let x = seed, p = 100; const out: Candle[] = [];
    for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) % 2 ** 31; const r = x / 2 ** 31 - 0.5; const o = p; p = Math.max(1, p + r * 1.5);
      out.push({ ts: T0 + i * Q, o, h: Math.max(o, p) + Math.abs(r), l: Math.min(o, p) - Math.abs(r), c: p, v: 5 + ((x >> 8) % 30) }); }
    return out;
  }
  const agg = (c: Candle[]): Candle[] => { const out: Candle[] = []; for (let i = 0; i + 4 <= c.length; i += 4) { const g = c.slice(i, i + 4);
    out.push({ ts: g[0].ts, o: g[0].o, h: Math.max(...g.map((k) => k.h)), l: Math.min(...g.map((k) => k.l)), c: g[3].c, v: g.reduce((a, k) => a + k.v, 0) }); } return out; };
  it('nodes at bar i are identical whether or not future bars (15m and 1h) exist', () => {
    const full = walk(900), i = 600;
    const part = full.slice(0, i + 1);
    // the partial 1h series includes only what had CLOSED by bar i; the full one has future 1h bars too
    const A = computeNodesAt(part, i, atr(part, 14), agg(part), cfg.nodes, cfg.node_detail);
    const B = computeNodesAt(full, i, atr(full, 14), agg(full), cfg.nodes, cfg.node_detail);
    expect(B).toEqual(A); expect(A.all.length).toBeGreaterThan(0);
  });
  it('an unclosed 1h candle at bar i is ignored', () => {
    const full = walk(700), i = 601;                     // bar 601 closes at 602*Q; the 1h bucket 600..603 is still open
    const h = agg(full);
    const A = computeNodesAt(full, i, atr(full, 14), h.filter((k) => k.ts + MS.hour <= T0 + (i + 1) * Q), cfg.nodes, cfg.node_detail);
    const B = computeNodesAt(full, i, atr(full, 14), h, cfg.nodes, cfg.node_detail);
    expect(B).toEqual(A);
  });
});
