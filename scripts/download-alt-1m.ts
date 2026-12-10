// Download OKX / KuCoin 1m history into monthly files data/1m-alt/<SRC>_<SYM>/<YYYY-MM>.csv.gz (ts,o,h,l,c,v; same format as
// the Binance 1m archive). Used for intrabar SL/TP resolution when backtesting on the LIVE source (OKX for BTC, KuCoin for PAXG).
// Resumable per month (complete months are skipped; the current month is rebuilt). Polite pacing from config;
// HTTP max 2 retries per request (rule): if a request still fails the run STOPS and reports.
// usage: tsx scripts/download-alt-1m.ts <okx|kucoin> <SYM> <fromYYYY-MM> [toYYYY-MM]
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { okxRange } from '../src/core/sources/okx.js';
import { kucoinRange } from '../src/core/sources/kucoin.js';
const cfg: any = loadConfig();
const [src, sym, fromYm, toYmArg] = process.argv.slice(2);
const http = { ...cfg.data.http, max_retries: 2 };
const dir = path.join(ROOT, 'data', '1m-alt', `${src.toUpperCase()}_${sym}`); mkdirSync(dir, { recursive: true });
const now = Date.now(), cur = new Date(now), curYm = `${cur.getUTCFullYear()}-${String(cur.getUTCMonth() + 1).padStart(2, '0')}`;
const toYm = toYmArg ?? curYm;
const months: string[] = []; { const d = new Date(fromYm + '-01T00:00:00Z'); for (;;) { const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`; if (ym > toYm) break; months.push(ym); d.setUTCMonth(d.getUTCMonth() + 1); } }
const summary: any[] = [];
for (const ym of months.reverse()) {                       // newest first (most relevant), walking back
  const f = path.join(dir, `${ym}.csv.gz`);
  if (existsSync(f) && ym !== curYm) continue;
  const a = Date.parse(ym + '-01T00:00:00Z'), e = new Date(a); e.setUTCMonth(e.getUTCMonth() + 1);
  const b = Math.min(e.getTime() - 60_000, now);
  try {
    const rows = src === 'okx' ? await okxRange(cfg.data.okx, http, sym, '1m', a, b, now) : await kucoinRange(cfg.data.kucoin, http, sym, '1m', a, b, now);
    writeFileSync(f, gzipSync(rows.map((k) => `${k.ts},${k.o},${k.h},${k.l},${k.c},${k.v}`).join('\n')));
    const exp = Math.floor((b - a) / 60_000) + 1;
    summary.push({ ym, bars: rows.length, expected: exp }); console.log(src, sym, ym, rows.length, '/', exp);
    if (!rows.length) { console.log('empty month → assume before listing; stop'); break; }
  } catch (err: any) { console.log(`STOP ${src} ${sym} ${ym}: ${err.message}`); summary.push({ ym, error: err.message }); break; }
}
writeFileSync(path.join(dir, '_summary.json'), JSON.stringify({ at: new Date().toISOString(), summary }, null, 1));
