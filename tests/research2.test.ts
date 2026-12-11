// research-2: no-lookahead of the timeframe-generic context/engine, cost application (taker parity with the locked simulator,
// maker entries, post-only rejection), H2-4 filter causality, Holm.
import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/node/config.js';
import { MS } from '../src/core/time.js';
import { mulberry32 } from '../src/core/metrics.js';
import type { Candle } from '../src/core/types.js';
import { buildTfCtx, computeNodesAtTf, htfIndexMs } from '../src/research2/tf.js';
import { scanA, stepPoc, type PocState } from '../src/research2/engine.js';
import { newTradeTf, stepBaseBar, netFromEvents, preCostR, type CostSet } from '../src/research2/trade.js';
import { fundingOiFilter } from '../src/research2/futures.js';
import { holm, pValue } from '../src/research2/controls.js';
import type { Levels } from '../src/core/signal-build.js';

const cfg: any = loadConfig();
const H = MS.hour;
function synth15(n: number, seed = 11): Candle[] {
  const r = mulberry32(seed), out: Candle[] = []; let p = 100; const t0 = Date.UTC(2024, 0, 1);
  for (let i = 0; i < n; i++) { const o = p, c = o * (1 + (r() - 0.5) * 0.006 + 0.0003 * Math.sin(i / 300)); out.push({ ts: t0 + i * 15 * MS.minute, o, h: Math.max(o, c) * (1 + r() * 0.002), l: Math.min(o, c) * (1 - r() * 0.002), c, v: 1 + r() * 3 }); p = c; }
  return out;
}
const c15 = synth15(4 * 24 * 120);   // 120 days
const ctx = buildTfCtx('BTCUSDT', c15, H, 4 * H, 24 * H, cfg.indicators, 50);

describe('research-2 — no lookahead', () => {
  it('HTF index only points at bars closed by the base-bar close', () => {
    for (let i = 0; i < ctx.c15.length; i += 7) {
      const asOf = ctx.c15[i].ts + H, j = ctx.h1At[i], k = ctx.h4At[i];
      if (j >= 0) { expect(ctx.c1h[j].ts + 4 * H).toBeLessThanOrEqual(asOf); if (j + 1 < ctx.c1h.length) expect(ctx.c1h[j + 1].ts + 4 * H).toBeGreaterThan(asOf); }
      if (k >= 0) expect(ctx.c4h[k].ts + 24 * H).toBeLessThanOrEqual(asOf);
    }
    expect(Array.from(htfIndexMs(ctx.c15, H, ctx.c4h, 24 * H)).slice(0, 23).every((x) => x === -1)).toBe(true);
  });
  it('nodes, setup-A scan and H2-3 candidates at bar i do not change when future bars are altered', () => {
    const i = ctx.c15.length - 300;
    const cut = c15.filter((k) => k.ts + 15 * MS.minute <= ctx.c15[i].ts + H);
    const fut = cut.concat(c15.slice(cut.length).map((k) => ({ ...k, h: k.h * 1.5, c: k.c * 1.3, v: k.v * 9 })));
    const ctx2 = buildTfCtx('BTCUSDT', fut, H, 4 * H, 24 * H, cfg.indicators, 50);
    expect(JSON.stringify(computeNodesAtTf(ctx2, i, cfg.nodes, cfg.node_detail))).toBe(JSON.stringify(computeNodesAtTf(ctx, i, cfg.nodes, cfg.node_detail)));
    const s1 = scanA(ctx, 400, i, cfg), s2 = scanA(ctx2, 400, i, cfg);
    expect(JSON.stringify(s2)).toBe(JSON.stringify(s1));
    const P = { adx_max: 18, profile_bars: 288, max_excursion_bars: 16, sl_buffer_atr: 0.3 };
    const run = (c: typeof ctx) => { const st: PocState = { exc: null }, out: any[] = []; for (let k = 400; k <= i; k++) { const x = stepPoc(c, k, st, P, cfg); if (x) out.push(x); } return out; };
    expect(JSON.stringify(run(ctx2))).toBe(JSON.stringify(run(ctx)));
  });
});

const lv = (C: number, d: 1 | -1): Levels => {
  const e: [number, number, number] = [C - d * 1, C - d * 2, C - d * 3], w: [number, number, number] = [0.3, 0.3, 0.4];
  const avg = e[0] * w[0] + e[1] * w[1] + e[2] * w[2], sl = C - d * 6, risk = d * (avg - sl);
  return { entries: e, weights: w, avgEntry: avg, sl, risk, riskAtr: 1, tp: [avg + d * risk, avg + d * 1.8 * risk, avg + d * 3 * risk], tpR: [1, 1.8, 3], roomR: Infinity };
};
// one hourly bar = 60 synthetic 1m bars following a path of prices
const minuteBars = (ts: number, path: number[]): Candle[] => path.map((p, k) => ({ ts: ts + k * MS.minute, o: k ? path[k - 1] : p, h: Math.max(p, k ? path[k - 1] : p), l: Math.min(p, k ? path[k - 1] : p), c: p, v: 1 }));
function playOut(t: any, prices: number[][], cost: any) {
  const bars: Candle[] = prices.map((p, k) => ({ ts: t.signalTs + k * H, o: p[0], h: Math.max(...p), l: Math.min(...p), c: p[p.length - 1], v: 1 }));
  const ema = bars.map((b) => b.c);
  for (let i = 0; i < bars.length && t.state !== 'CLOSED'; i++) stepBaseBar(t, bars, ema, i, minuteBars(bars[i].ts, Array.from({ length: 60 }, (_, k) => prices[i][Math.floor(k * prices[i].length / 60)])), H, cost, cfg);
}
const TAKER: CostSet = { entry: { fee: 0.001, slippage: 0.0002, spread_usd: 0 }, exit: { fee: 0.001, slippage: 0.0002, spread_usd: 0 } };
const MAKER: CostSet = { entry: { fee: 0.0002, slippage: 0, spread_usd: 0 }, exit: TAKER.exit };
const path = [[100, 99.5, 99], [98.5, 98, 97.5], [99, 101, 103], [104, 106, 108], [108, 110, 112], [113, 116, 120]];

describe('research-2 — costs', () => {
  it('taker: net R recomputed from events equals the locked simulator rNet; validity is 8 BASE bars', () => {
    const t = newTradeTf('t', 'BTCUSDT', 'A', 1, 80, Date.UTC(2025, 0, 1), lv(100, 1), 100, H, cfg);
    expect(t.validUntil - t.signalTs).toBe(cfg.entries.signal_valid_candles * H);
    playOut(t, path, TAKER.exit);
    expect(t.state).toBe('CLOSED'); expect(t.activatedTs).not.toBeNull();
    expect(netFromEvents(t, TAKER)).toBeCloseTo(t.rNet!, 10);
    expect(netFromEvents(t, { entry: { fee: 0, slippage: 0, spread_usd: 0 }, exit: { fee: 0, slippage: 0, spread_usd: 0 } })).toBeCloseTo(preCostR(t), 10);
    expect(t.rNet!).toBeLessThan(preCostR(t));
  });
  it('maker entries cost less than taker on the same path; post-only rejects marketable tranches; all rejected = cancelled', () => {
    const a = newTradeTf('a', 'BTCUSDT', 'A', 1, 80, Date.UTC(2025, 0, 1), lv(100, 1), 100, H, cfg, { maker: true });
    expect(a.rejected).toBe(0); playOut(a, path, TAKER.exit);
    expect(netFromEvents(a, MAKER)).toBeGreaterThan(netFromEvents(a, TAKER));
    const b = newTradeTf('b', 'BTCUSDT', 'A', 1, 80, Date.UTC(2025, 0, 1), lv(100, 1), 98.5, H, cfg, { maker: true });   // close below E1 → E1 marketable
    expect(b.rejected).toBe(1); expect(b.qtyPlan[0]).toBe(0);
    const c = newTradeTf('c', 'BTCUSDT', 'A', 1, 80, Date.UTC(2025, 0, 1), lv(100, 1), 90, H, cfg, { maker: true });
    expect(c.state).toBe('CLOSED'); expect(c.exit).toBe('CANCELLED'); expect(c.activatedTs).toBeNull();
  });
  it('market entry (H2-3) fills all tranches at the first 1m open after the signal', () => {
    const t = newTradeTf('m', 'BTCUSDT', 'A', 1, 0, Date.UTC(2025, 0, 1), lv(100, 1), 100, H, cfg, { market: true });
    playOut(t, [[100.4, 100.6, 100.8]], TAKER.exit);
    expect(t.filled.every(Boolean)).toBe(true); expect(t.fillPx.every((x: number) => x === 100.4)).toBe(true);
  });
});

describe('research-2 — H2-4 filter and statistics', () => {
  const F = { fT: [0, 8 * H, 16 * H], fR: [0.0001, -0.0002, 0.0003], oT: Array.from({ length: 600 }, (_, k) => k * 5 * MS.minute), oV: Array.from({ length: 600 }, (_, k) => 1000 + k) };
  const f = fundingOiFilter(F);
  it('uses only settled funding and OI snapshots known at the signal time', () => {
    expect(f('BTCUSDT', 1, 8 * H - 1)).toBe(false);      // OI 24h history not yet available
    expect(f('BTCUSDT', 1, 30 * H)).toBe(true);          // funding at 16h = +0.0003 (long allowed), OI rising over 24h
    const g = fundingOiFilter({ ...F, oT: F.oT, oV: F.oV.map((v, k) => (k * 5 * MS.minute > 25 * H ? 0 : v)) });
    expect(g('BTCUSDT', 1, 25 * H + 4 * MS.minute)).toBe(true);    // the 0 at 25h05 is not yet usable (snapshot must be <= t − 5 min)
    expect(f('BTCUSDT', -1, 26 * H)).toBe(false);        // positive funding opposes a short
    expect(f('PAXGUSDT', 1, 26 * H)).toBe(false);
  });
  it('Holm and p-value', () => {
    expect(holm([0.01, 0.04, 0.03, 1])).toEqual([0.04, 0.09, 0.09, 1]);
    expect(pValue(0.5, [0, 0.1, 0.6])).toBeCloseTo(0.5, 10);
  });
});
