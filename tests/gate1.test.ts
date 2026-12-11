// Gate 1 (research-prereg-1): random-baseline generator matching, geometry templates, pre-cost R, CI.
import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/node/config.js';
import { buildCtx } from '../src/core/context.js';
import { htf } from '../src/node/bt-data.js';
import { MS } from '../src/core/time.js';
import { mulberry32 } from '../src/core/metrics.js';
import { simulateLevels, templateOf, geoAt, levelsOf, pools, poolFor, sampleRun, repRng, diffCI, adxBucket, volBucket, type BarInfo, type Geo } from '../src/node/gate.js';
import type { Candle } from '../src/core/types.js';

const cfg: any = loadConfig();
function synth(n = 3000, seed = 7): Candle[] {
  const r = mulberry32(seed), out: Candle[] = []; let p = 100, t0 = Date.UTC(2023, 0, 1);
  for (let i = 0; i < n; i++) { const o = p, c = o * (1 + (r() - 0.5) * 0.01 + 0.0002 * Math.sin(i / 200)); const h = Math.max(o, c) * (1 + r() * 0.002), l = Math.min(o, c) * (1 - r() * 0.002); out.push({ ts: t0 + i * 15 * MS.minute, o, h, l, c, v: 1 + r() }); p = c; }
  return out;
}
const c15 = synth(), { c1h, c4h } = htf(c15), ctx = buildCtx('BTCUSDT', c15, c1h, c4h, cfg.indicators, cfg.veto_detail.atr_regime_len);
const noM1 = { bars15: () => [] };
const g0 = (i: number): Geo => { const C = c15[i].c, A = ctx.atr15[i]; return { entries: [C - 0.1 * A, C - 0.4 * A, C - 0.7 * A], weights: [0.3, 0.3, 0.4], sl: C - 1.5 * A, tp: [C + 0.6 * A, C + 1.6 * A, C + 2.6 * A] }; };

describe('gate 1 — geometry and pre-cost R', () => {
  it('template → same bar, same direction reproduces the levels; at another bar R multiples are identical', () => {
    const i = 1200, g = g0(i), t = templateOf(ctx, i, 1, g), back = geoAt(ctx, i, 1, t);
    back.entries.forEach((x, k) => expect(x).toBeCloseTo(g.entries[k], 9)); expect(back.sl).toBeCloseTo(g.sl, 9);
    const other = geoAt(ctx, 2000, -1, t), a = levelsOf(g, 1), b = levelsOf(other, -1);
    a.tpR.forEach((x, k) => expect(b.tpR[k]).toBeCloseTo(x, 9));
    expect(b.risk / ctx.atr15[2000]).toBeCloseTo(a.risk / ctx.atr15[i], 9);
    expect(other.sl).toBeGreaterThan(other.entries[0]);                     // short: stop above the entries
  });
  it('pre-cost R from events equals rNet of a zero-cost simulation; costs only lower R', () => {
    const zero = { fee: 0, slippage: 0, spread_usd: 0 }, cost = cfg.sim.cost_profiles.binance;
    let n = 0;
    for (let i = 1000; i < 2900; i += 37) for (const d of [1, -1] as const) {
      const g = geoAt(ctx, i, d, templateOf(ctx, i, 1, g0(i)));
      const z = simulateLevels(ctx, ctx.ind15.ema[20], noM1, zero, cfg, i, d, g, c15.length - 1, c15[c15.length - 1].c);
      const w = simulateLevels(ctx, ctx.ind15.ema[20], noM1, cost, cfg, i, d, g, c15.length - 1, c15[c15.length - 1].c);
      if (!z.filled) continue; n++;
      expect(z.rPre).toBeCloseTo(z.rNet, 9); expect(w.rPre).toBeCloseTo(z.rPre, 9); expect(w.rNet).toBeLessThan(w.rPre);
    }
    expect(n).toBeGreaterThan(20);
  });
});

describe('gate 1 — random-baseline generator matching', () => {
  // synthetic bar info: 2000 bars, keys from hour/adx/vol buckets, some ineligible, some without trend
  const N = 2000, r = mulberry32(3), info: BarInfo = { eligible: new Uint8Array(N), key: new Int32Array(N).fill(-1), trendDir: new Int8Array(N) };
  for (let i = 0; i < N; i++) { if (r() < 0.1) continue; info.eligible[i] = 1; info.key[i] = (i % 24) * 100 + adxBucket(10 + 40 * r()) * 10 + volBucket(0.4 + 1.6 * r()); info.trendDir[i] = r() < 0.3 ? 0 : r() < 0.5 ? 1 : -1; }
  const realKeys = [5 * 100 + 12, 17 * 100 + 21, 3 * 100 + 30, 23 * 100 + 0, 8 * 100 + 11];
  it('count matched; every pick is eligible and in the real signal\'s own stratum (hour, ADX, vol)', () => {
    for (const ctl of ['A', 'B'] as const) {
      const pl = pools(info, ctl === 'B'), pp = realKeys.map((k) => poolFor(pl, k));
      for (let rep = 0; rep < 50; rep++) {
        const picks = sampleRun(repRng(ctl, rep), pp.map((x) => x.pool), info, ctl);
        expect(picks.length).toBe(realKeys.length);
        picks.forEach((p, j) => { expect(info.eligible[p.i]).toBe(1); if (pp[j].level === 0) expect(info.key[p.i]).toBe(realKeys[j]); });
      }
    }
  });
  it('control B: direction = trend rule at the random bar, never a no-trend bar; control A: ~50/50', () => {
    const plB = pools(info, true), poolsB = realKeys.map((k) => poolFor(plB, k).pool);
    let longA = 0, tot = 0;
    for (let rep = 0; rep < 400; rep++) {
      for (const p of sampleRun(repRng('B', rep), poolsB, info, 'B')) { expect(info.trendDir[p.i]).not.toBe(0); expect(p.dir).toBe(info.trendDir[p.i]); }
      const pa = sampleRun(repRng('A', rep), realKeys.map((k) => poolFor(pools(info, false), k).pool), info, 'A');
      for (const p of pa) { tot++; if (p.dir > 0) longA++; }
    }
    expect(Math.abs(longA / tot - 0.5)).toBeLessThan(0.05);
  });
  it('deterministic per (control, rep) seed; fallback levels when the stratum is empty', () => {
    const pl = pools(info, false), pool = [poolFor(pl, realKeys[0]).pool];
    expect(sampleRun(repRng('A', 7), pool, info, 'A')).toEqual(sampleRun(repRng('A', 7), pool, info, 'A'));
    expect(poolFor(pl, 5 * 100 + 19).level).toBe(1);   // impossible vol bucket → (hour, ADX)
    expect(poolFor(pl, 5 * 100 + 90).level).toBe(2);   // impossible ADX bucket → (hour)
  });
  it('diffCI: identical distributions → CI covers 0; shifted → CI excludes 0', () => {
    const rr = mulberry32(9), half = Array.from({ length: 200 }, () => rr() - 0.5), real = [...half, ...half.map((x) => -x)], h2 = Array.from({ length: 150 }, () => (rr() - 0.5) * 0.05), runs = [...h2, ...h2.map((x) => -x)];
    const a = diffCI(real, runs, 2000); expect(a.ci[0]).toBeLessThan(0); expect(a.ci[1]).toBeGreaterThan(0);
    const b = diffCI(real.map((x) => x + 0.3), runs, 2000); expect(b.ci[0]).toBeGreaterThan(0);
  });
});
