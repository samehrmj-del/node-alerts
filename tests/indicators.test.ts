import { describe, it, expect } from 'vitest';
import { sma, ema, rma, atr, rsi, adx, vwapDaily, computeIndicators } from '../src/core/indicators.js';
import type { Candle } from '../src/core/types.js';
import { MS } from '../src/core/time.js';
const Q = 15 * MS.minute;
const mk = (closes: number[], t0 = Date.UTC(2026, 0, 1)): Candle[] => closes.map((c, i) => ({ ts: t0 + i * Q, o: c, h: c + 1, l: c - 1, c, v: 10 + (i % 3) }));
// deterministic pseudo-random walk
function walk(n: number, seed = 7): Candle[] {
  let x = seed, p = 100; const out: Candle[] = [];
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) % 2 ** 31; const r = x / 2 ** 31 - 0.5; const o = p; p = Math.max(1, p + r * 2);
    out.push({ ts: Date.UTC(2026, 0, 1) + i * Q, o, h: Math.max(o, p) + Math.abs(r), l: Math.min(o, p) - Math.abs(r) / 2, c: p, v: 5 + ((x >> 8) % 20) }); }
  return out;
}
describe('moving averages', () => {
  it('sma', () => { expect(sma([1, 2, 3, 4], 2).slice(1)).toEqual([1.5, 2.5, 3.5]); expect(Number.isNaN(sma([1, 2], 3)[1])).toBe(true); });
  it('ema is SMA-seeded with alpha 2/(n+1)', () => { const e = ema([1, 2, 3, 4], 3); expect(e[2]).toBe(2); expect(e[3]).toBeCloseTo(0.5 * 4 + 0.5 * 2); });
  it('rma (Wilder) is SMA-seeded with alpha 1/n', () => { const r = rma([1, 2, 3, 4], 3); expect(r[2]).toBe(2); expect(r[3]).toBeCloseTo((4 + 2 * 2) / 3); });
});
describe('Wilder indicators', () => {
  it('ATR of constant-range candles with no gaps = range', () => { const a = atr(mk(Array(40).fill(100)), 14); expect(a[39]).toBeCloseTo(2); expect(Number.isNaN(a[13])).toBe(true); expect(a[14]).toBeCloseTo(2); });
  it('RSI: only up-moves → 100, only down → 0', () => {
    expect(rsi(mk([...Array(30).keys()].map((i) => 100 + i)), 14)[29]).toBe(100);
    expect(rsi(mk([...Array(30).keys()].map((i) => 100 - i)), 14)[29]).toBe(0);
  });
  it('ADX is high in a clean trend', () => { const r = adx(mk([...Array(80).keys()].map((i) => 100 + i * 3)), 14); expect(r.adx[79]).toBeGreaterThan(90); expect(r.plusDi[79]).toBeGreaterThan(r.minusDi[79]); });
});
describe('VWAP (daily, 00:00 UTC anchor)', () => {
  it('resets at UTC midnight', () => {
    const t0 = Date.UTC(2026, 0, 1, 23, 30);
    const c: Candle[] = [{ ts: t0, o: 1, h: 12, l: 8, c: 10, v: 1 }, { ts: t0 + Q, o: 1, h: 22, l: 18, c: 20, v: 3 }, { ts: t0 + 2 * Q, o: 1, h: 32, l: 28, c: 30, v: 1 }];
    const v = vwapDaily(c);
    expect(v[1]).toBeCloseTo((10 + 60) / 4); expect(v[2]).toBeCloseTo(30);   // 00:00 bar starts a new day
  });
});
describe('no lookahead (indicators)', () => {
  it('appending future bars never changes past values', () => {
    const full = walk(600), part = full.slice(0, 400);
    const cfg = { atr_len: 14, rsi_len: 14, adx_len: 14, ema_lens: [20, 50, 200], vol_sma_len: 20 };
    const A = computeIndicators(part, cfg), B = computeIndicators(full, cfg);
    for (const k of ['atr', 'rsi', 'adx', 'volSma', 'vwap'] as const) expect(B[k].slice(0, 400)).toEqual(A[k]);
    for (const n of [20, 50, 200]) expect(B.ema[n].slice(0, 400)).toEqual(A.ema[n]);
  });
});
