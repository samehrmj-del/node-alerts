// Download KuCoin 15m history into data/alt-candles.sqlite as KUCOIN_<SYM> (fallback source; parity comparison only).
// usage: tsx scripts/download-kucoin.ts [months=24] [SYM...]   (max 2 retries per request)
import { loadConfig } from '../src/node/config.js';
import { openDb, upsertCandles, getCandles } from '../src/node/db.js';
import { kucoinRange } from '../src/core/sources/kucoin.js';
import { aggregate } from '../src/core/aggregate.js';
import { monthsBack, iso, MS } from '../src/core/time.js';
const cfg: any = loadConfig();
const months = Number(process.argv[2] ?? 24), syms = process.argv.slice(3).length ? process.argv.slice(3) : ['BTCUSDT', 'PAXGUSDT'];
const db = openDb(cfg.data.okx.alt_db_path), http = { ...cfg.data.http, max_retries: 2 }, now = Date.now();
for (const sym of syms) {
  const asset = `KUCOIN_${sym}`;
  try { upsertCandles(db, asset, '15m', await kucoinRange(cfg.data.kucoin, http, sym, '15m', monthsBack(now, months), now, now)); }
  catch (e: any) { console.log(sym, 'STOP:', e.message); }
  const all = getCandles(db, asset, '15m');
  if (all.length) { upsertCandles(db, asset, '1h', aggregate(all, '15m', '1h', all[all.length - 1].ts + 15 * MS.minute)); console.log(sym, 'KuCoin 15m', all.length, iso(all[0].ts), '→', iso(all[all.length - 1].ts)); }
}
