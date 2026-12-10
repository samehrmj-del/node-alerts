import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/node/config.js';
import { effectiveWeights, backtestAssets } from '../src/core/score-weights.js';
import { goldSource, sourceFor, PaxgAsGoldSource, NotImplementedSource } from '../src/core/sources/datasource.js';
import { m1Months, loadM1 } from '../src/node/m1.js';
import { aggregate } from '../src/core/aggregate.js';
import { openDb, getCandles } from '../src/node/db.js';
const cfg: any = loadConfig();
describe('config decisions A/B', () => {
  it('cross-confirmation weight is 5 live and 0 in backtest', () => {
    expect(effectiveWeights(cfg, 'live').cross_confirm).toBe(5); expect(effectiveWeights(cfg, 'backtest').cross_confirm).toBe(0);
    expect(effectiveWeights(cfg, 'backtest').trend).toBe(20);
  });
  it('backtest only on USD charts', () => { expect(backtestAssets(cfg)).toEqual(['BTCUSDT', 'PAXGUSDT']); });
  it('gold source is swappable by config; stubs fail loudly', async () => {
    expect(goldSource(cfg.data)).toBeInstanceOf(PaxgAsGoldSource);
    await expect(goldSource({ ...cfg.data, gold_source: 'twelvedata' }).fetchCandles('XAUUSD', '15m', 0, 1)).rejects.toBeInstanceOf(NotImplementedSource);
    await expect(sourceFor(cfg.data, 'dukascopy').latestPrice('XAUUSD')).rejects.toBeInstanceOf(NotImplementedSource);
  });
});
describe('1m archive files (decision D)', () => {
  for (const sym of ['BTCUSDT', 'PAXGUSDT']) it(`${sym}: 24+ months present; 1m→15m equals DB 15m on a sample day`, () => {
    expect(m1Months(cfg, sym).length).toBeGreaterThanOrEqual(24);
    const day = Date.UTC(2025, 6, 15), m1 = loadM1(cfg, sym, day, day + 86_400_000 - 1);
    expect(m1.length).toBe(1440);
    const ours = aggregate(m1, '1m', '15m', day + 86_400_000);
    const db = getCandles(openDb(cfg.data.db_path), sym, '15m', day, day + 86_400_000 - 1);
    expect(ours.length).toBe(96);
    ours.forEach((k, i) => { expect(k.ts).toBe(db[i].ts); expect(k.o).toBe(db[i].o); expect(k.h).toBe(db[i].h); expect(k.l).toBe(db[i].l); expect(k.c).toBe(db[i].c); expect(k.v).toBeCloseTo(db[i].v, 4); });
  });
});
