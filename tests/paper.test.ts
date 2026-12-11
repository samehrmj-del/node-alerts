// Forward paper log: idempotency, chunked runs = one run, append-only, detection-before-outcome, parity with the backtest.
// Real Binance data (DB 15m + 1m archive), 3 days in Jan 2026, served by fake fetchers that never return a bar after `now`.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { openDb, getCandles } from '../src/node/db.js';
import { loadM1 } from '../src/node/m1.js';
import { runPaper, type Fetchers, type PaperOpts } from '../src/node/paper.js';
import { MS } from '../src/core/time.js';

const cfg: any = loadConfig();
const START = Date.UTC(2026, 0, 13), END = Date.UTC(2026, 0, 16), Q = 15 * MS.minute;
const db = openDb(cfg.data.db_path);
const c15: Record<string, any[]> = { BTCUSDT: getCandles(db, 'BTCUSDT', '15m', START - 200 * MS.day, END), PAXGUSDT: getCandles(db, 'PAXGUSDT', '15m', START - 200 * MS.day, END) };
db.close();
const m1: Record<string, any[]> = { BTCUSDT: loadM1(cfg, 'BTCUSDT', START, END), PAXGUSDT: loadM1(cfg, 'PAXGUSDT', START, END) };
const fetchers: Fetchers = {
  c15: async (_s, a, from, to, now) => c15[a].filter((k) => k.ts >= from && k.ts <= to && k.ts + Q <= now),
  m1: async (_s, a, from, to, now) => m1[a].filter((k) => k.ts >= from && k.ts <= to && k.ts + MS.minute <= now),
};
const opts = (dir: string, now: number): PaperOpts => ({ dir, logFile: path.join(dir, 'log.jsonl'), track: 'v1', cfg, news: [], startTs: START, warmBars: 60,
  seedFrom: START - 180 * MS.day, now, configHash: 'h', commit: 'c', fetchers, wallClock: () => 'T',
  sets: [{ name: 'binance', assets: [{ asset: 'BTCUSDT', src: 'binance' }, { asset: 'PAXGUSDT', src: 'binance' }] }] });
const lines = (f: string) => existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : [];

describe('paper log', () => {
  it('one run = daily chunked runs; rerun appends nothing; signals logged before outcomes; matches the backtest', async () => {
    const d1 = mkdtempSync(path.join(tmpdir(), 'paper1-')), d2 = mkdtempSync(path.join(tmpdir(), 'paper2-'));
    await runPaper(opts(d1, END));
    const once = lines(path.join(d1, 'log.jsonl'));
    for (const now of [START + 7 * MS.hour + 3 * MS.minute, START + MS.day + 5 * MS.minute, START + 2 * MS.day + 11 * MS.hour, END]) await runPaper(opts(d2, now));
    const chunked = lines(path.join(d2, 'log.jsonl'));
    expect(chunked).toEqual(once);
    await runPaper(opts(d2, END)); await runPaper(opts(d2, END));          // idempotent
    expect(lines(path.join(d2, 'log.jsonl'))).toEqual(once);
    const recs = once.map((l) => JSON.parse(l)), sig = recs.filter((r) => r.type === 'signal');
    expect(sig.length).toBeGreaterThan(0);
    for (const o of recs.filter((r) => r.type === 'outcome')) {
      const k = recs.findIndex((r) => r.type === 'signal' && r.id === o.id), j = recs.indexOf(o);
      expect(k).toBeGreaterThanOrEqual(0); expect(k).toBeLessThan(j);                       // signal record precedes its outcome
      expect(Date.parse(o.closedAt)).toBeGreaterThanOrEqual(Date.parse(recs[k].detectedAt));
    }
    for (const s of sig) expect(Date.parse(s.detectedAt) % Q).toBe(0);                        // detection = close of a 15m bar
    const bt = JSON.parse(readFileSync(path.join(ROOT, 'data/step4/bt-binance-news.json'), 'utf8')).trades;
    const ref = bt.find((t: any) => t.id === 'BTCUSDT-1768307400000-LB'), mine = recs.find((r) => r.type === 'outcome' && r.id === ref.id);
    expect(mine).toBeTruthy(); expect(mine.exit).toBe(ref.exit); expect(mine.rNet).toBeCloseTo(ref.rNet, 3);
  }, 120000);
});
