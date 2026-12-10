// Download OKX 15m history (BTC-USDT, PAXG-USDT) into data/alt-candles.sqlite as OKX_<SYM> (never touches Binance data).
// Resumable: walks BACKWARDS from the oldest stored bar (or now) to `months` back; stops after the time budget.
// HTTP: max 2 retries per request (task rule), then the run stops and reports.
// usage: tsx scripts/download-okx.ts [months=24] [SYM...]
import { loadConfig } from '../src/node/config.js';
import { openDb, upsertCandles } from '../src/node/db.js';
import { okxRange } from '../src/core/sources/okx.js';
import { aggregate } from '../src/core/aggregate.js';
import { monthsBack, iso, MS } from '../src/core/time.js';
import { getCandles } from '../src/node/db.js';
const cfg: any = loadConfig();
const months = Number(process.argv[2] ?? 24), syms = process.argv.slice(3).length ? process.argv.slice(3) : ['BTCUSDT', 'PAXGUSDT'];
const db = openDb(cfg.data.okx.alt_db_path);
const http = { ...cfg.data.http, max_retries: 2 };
const now = Date.now(), from = monthsBack(now, months), t0 = Date.now(), budget = 95_000;
class Budget extends Error {}
for (const sym of syms) {
  const asset = `OKX_${sym}`;
  const row = db.prepare('SELECT MIN(ts) a, MAX(ts) b, COUNT(*) n FROM candles WHERE asset=? AND tf=?').get(asset, '15m') as any;
  // top-up the recent end, then extend the old end
  const ranges: [number, number][] = [];
  if (row.n) { ranges.push([row.b + 15 * MS.minute, now]); if (row.a > from) ranges.push([from, row.a - 15 * MS.minute]); } else ranges.push([from, now]);
  for (const [a, b] of ranges) {
    if (b < a) continue;
    try {
      await okxRange(cfg.data.okx, http, sym, '15m', a, b, now, (page) => {
        upsertCandles(db, asset, '15m', page);
        if (Date.now() - t0 > budget) throw new Budget();
      });
    } catch (e: any) {
      if (e instanceof Budget) { console.log('time budget reached — rerun to continue'); break; }
      console.log(`${sym}: STOP after retries: ${e.message}`); break;
    }
  }
  const all = getCandles(db, asset, '15m');
  if (all.length) {
    upsertCandles(db, asset, '1h', aggregate(all, '15m', '1h', all[all.length - 1].ts + 15 * MS.minute));
    console.log(sym, 'OKX 15m bars', all.length, iso(all[0].ts), '→', iso(all[all.length - 1].ts), 'target from', iso(from));
  }
  if (Date.now() - t0 > budget) break;
}
