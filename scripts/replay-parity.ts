// Replay-parity audit (Node only): LIVE path (liveTick, JSON state restored every minute, D1-sized windows, 1m bars one per
// minute) vs BACKTEST path over the same historical window → signals and trade outcomes must be identical.
// Also runs the same audit with deliberately SHORT windows to show why the window sizes in config.live.windows matter.
// usage: tsx scripts/replay-parity.ts [--set binance|live] [--from 2026-06-01] [--days 90]
import { writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { loadAsset, type AssetSpec } from '../src/node/backtest.js';
import { parityRun } from '../src/node/replay.js';
import { newsFromJson } from '../src/core/news.js';
import { MS } from '../src/core/time.js';
const cfg: any = loadConfig();
const arg = (k: string, d: string) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const set = arg('set', 'binance'), from = Date.parse(arg('from', '2026-06-01') + 'T00:00:00Z'), days = +arg('days', '90');
const to = from + days * MS.day - 15 * MS.minute;
const specs: AssetSpec[] = ['BTCUSDT', 'PAXGUSDT'].map((a) => ({ asset: a, sym: a, src: set === 'binance' ? 'binance' : cfg.data.live_source[a] }));
const news = newsFromJson(JSON.parse(readFileSync(path.join(ROOT, 'data/news/usd-high-impact.json'), 'utf8')));
const L = specs.map((s) => loadAsset(s, cfg)); const t0 = Date.now();
const main = parityRun(L, cfg, from, to, news);
const shortCfg = { ...cfg, live: { windows: { c15: 600, c1h: 250, c4h: 100 } } };
const short = parityRun(L, shortCfg, from, to, news);
const res = { set, sources: specs, from, days, windows: cfg.live.windows, ...main, diffs: main.diffs.slice(0, 50), nDiffs: main.diffs.length,
  shortWindows: { windows: shortCfg.live.windows, identical: short.identical, onlyBacktest: short.onlyBacktest.length, onlyLive: short.onlyLive.length, nDiffs: short.diffs.length },
  runtime_s: (Date.now() - t0) / 1000 };
writeFileSync(path.join(ROOT, 'data', 'step4', `replay-parity-${set}.json`), JSON.stringify(res, null, 1));
console.log(JSON.stringify({ ...res, diffs: res.diffs.slice(0, 3) }));
