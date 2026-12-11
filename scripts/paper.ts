// Forward paper log CLI (DECISIONS.md R3): `npm run paper` — run once a day (or more often; idempotent).
// Track v1 (config-v1, comparison track). Sets: live = BTC@OKX + PAXG@KuCoin; binance = both @ data-api.binance.vision.
// Output: data/paper/paper-log.jsonl (append-only), ../docs/paper-log.md (regenerated), state + candle stores in data/paper/.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { openDb, getCandles } from '../src/node/db.js';
import { newsFromJson } from '../src/core/news.js';
import { binanceRange } from '../src/core/sources/binance.js';
import { okxRange } from '../src/core/sources/okx.js';
import { kucoinRange } from '../src/core/sources/kucoin.js';
import { runPaper, paperSummary, type Fetchers } from '../src/node/paper.js';
import { MS } from '../src/core/time.js';
import type { Candle, Tf } from '../src/core/types.js';

const cfg: any = loadConfig();
const START = Date.parse('2026-12-11T00:00:00Z');
const configHash = createHash('sha256').update(readFileSync(path.join(ROOT, 'config.yaml'))).digest('hex');
let commit = 'unknown'; try { commit = execSync('git rev-parse --short HEAD', { cwd: ROOT }).toString().trim(); } catch { /* not a repo */ }

async function api(src: string, sym: string, tf: Tf, from: number, to: number, now: number): Promise<Candle[]> {
  if (to < from) return [];
  if (src === 'binance') return binanceRange(cfg.data, sym, tf, from, to, now);
  if (src === 'okx') return okxRange(cfg.data.okx, cfg.data.http, sym, tf, from, to, now);
  if (src === 'kucoin') return kucoinRange(cfg.data.kucoin, cfg.data.http, sym, tf, from, to, now);
  throw new Error('unknown source ' + src);
}
const fetchers: Fetchers = {
  async c15(src, asset, from, to, now) {
    // first run only: head start from the local history DB of the SAME source, then the API for the rest
    let local: Candle[] = [];
    if (from > 0 && from < START) {
      const db = src === 'binance' ? openDb(cfg.data.db_path) : openDb(cfg.data.okx.alt_db_path);
      local = getCandles(db, src === 'binance' ? asset : `${src.toUpperCase()}_${asset}`, '15m', from, to); db.close();
    }
    const after = local.length ? local[local.length - 1].ts + 15 * MS.minute : from;
    return [...local, ...(await api(src, asset, '15m', after, to, now))];
  },
  m1: (src, asset, from, to, now) => api(src, asset, '1m', from, to, now),
};

const news = newsFromJson(JSON.parse(readFileSync(path.join(ROOT, 'data/news/usd-high-impact.json'), 'utf8')));
const dir = path.join(ROOT, 'data', 'paper'), logFile = path.join(dir, 'paper-log.jsonl'), now = Date.now();
const runs = await runPaper({
  dir, logFile, track: 'v1', cfg, news, startTs: START, warmBars: 60, seedFrom: START - 180 * MS.day, now, configHash, commit, fetchers,
  sets: [
    { name: 'live', assets: [{ asset: 'BTCUSDT', src: cfg.data.live_source.BTCUSDT }, { asset: 'PAXGUSDT', src: cfg.data.live_source.PAXGUSDT }] },
    { name: 'binance', assets: [{ asset: 'BTCUSDT', src: 'binance' }, { asset: 'PAXGUSDT', src: 'binance' }] },
  ],
});
writeFileSync(path.join(ROOT, '..', 'docs', 'paper-log.md'), paperSummary(logFile, { start: new Date(START).toISOString(), configHash, commit, runs, ranAt: new Date(now).toISOString() }));
for (const r of runs) console.log(JSON.stringify(r));
