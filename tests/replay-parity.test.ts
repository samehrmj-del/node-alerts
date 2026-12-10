// Replay parity: the live path (liveTick, JSON state restored every minute, D1-sized windows) and the backtest path give
// identical signals and trade outcomes on real BTCUSDT/PAXGUSDT data (Binance DB 15m + 1m archive files), 12 days.
import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/node/config.js';
import { openDb, getCandles } from '../src/node/db.js';
import { loadM1 } from '../src/node/m1.js';
import { htf } from '../src/node/bt-data.js';
import { buildCtx } from '../src/core/context.js';
import { parityRun } from '../src/node/replay.js';
import { liveTick } from '../src/core/live.js';
import { MS } from '../src/core/time.js';
import type { Loaded } from '../src/node/backtest.js';
const cfg: any = loadConfig();
const FROM = Date.UTC(2026, 3, 1), TO = FROM + 12 * MS.day - 15 * MS.minute;
function loaded(asset: string): Loaded {
  const db = openDb(cfg.data.db_path); const c15 = getCandles(db, asset, '15m', 0, TO); db.close();
  const { c1h, c4h } = htf(c15), ctx = buildCtx(asset, c15, c1h, c4h, cfg.indicators, cfg.veto_detail.atr_regime_len);
  const m1 = loadM1(cfg, asset, FROM - 61 * 15 * MS.minute, TO + 15 * MS.minute), t0 = m1[0].ts, n = Math.round((m1[m1.length - 1].ts - t0) / MS.minute) + 1;
  const o = new Float64Array(n).fill(NaN), h = new Float64Array(n).fill(NaN), l = new Float64Array(n).fill(NaN), c = new Float64Array(n).fill(NaN);
  for (const k of m1) { const j = Math.round((k.ts - t0) / MS.minute); o[j] = k.o; h[j] = k.h; l[j] = k.l; c[j] = k.c; }
  const store: any = { t0, n, o, h, l, c, count: m1.length, bars15(ts: number) { const out = []; const j0 = Math.round((ts - t0) / MS.minute); for (let j = j0; j < j0 + 15; j++) if (j >= 0 && j < n && !Number.isNaN(o[j])) out.push({ ts: t0 + j * MS.minute, o: o[j], h: h[j], l: l[j], c: c[j], v: 0 }); return out; } };
  const idx = new Map<number, number>(); c15.forEach((k, i) => idx.set(k.ts, i));
  return { spec: { asset, src: 'binance', sym: asset }, ctx, m1: store, cost: cfg.sim.cost_profiles.binance, idx };
}
describe('replay parity (live path with per-minute JSON state vs backtest path)', () => {
  it('identical signals, levels, exits and R on 12 days of real data (both assets, news veto on)', () => {
    const L = [loaded('BTCUSDT'), loaded('PAXGUSDT')];
    const news = [{ ts: Date.UTC(2026, 3, 10, 12, 30), currency: 'USD', impact: 'High', title: 'CPI m/m' }];
    const r = parityRun(L, cfg, FROM, TO, news);
    expect(r.minuteTicks).toBeGreaterThan(17000);
    expect(r.onlyBacktest).toEqual([]); expect(r.onlyLive).toEqual([]); expect(r.diffs).toEqual([]);
    expect(r.identical).toBe(true);
    expect(r.backtestSignals).toBeGreaterThan(0);
  }, 120_000);
  it('liveTick is idempotent: re-delivering an already processed 1m bar changes nothing', () => {
    const k = { ts: Date.UTC(2026, 3, 1), o: 1, h: 1, l: 1, c: 1, v: 1 };
    const a = liveTick(null, [{ asset: 'BTCUSDT', cost: cfg.sim.cost_profiles.binance, m1: [k] }], cfg, []);
    const b = liveTick(a.stateJson, [{ asset: 'BTCUSDT', cost: cfg.sim.cost_profiles.binance, m1: [k] }], cfg, []);
    expect(b.stateJson).toBe(a.stateJson);
  });
});
