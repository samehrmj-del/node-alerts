// Polite, resumable Dukascopy XAUUSD backfill (Node only, never Workers). Walks BACKWARDS day by day from yesterday,
// caches every day file; stops cleanly (and reports coverage) if Dukascopy keeps refusing after two backoff rounds.
// usage: tsx scripts/dukascopy-backfill.ts [months=24] [SYM=XAUUSD]
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { DukascopyNodeSource, DukascopyBlocked } from '../src/node/sources/dukascopy.js';
import { MS, monthsBack, ymd } from '../src/core/time.js';
const cfg: any = loadConfig();
const months = Number(process.argv[2] ?? 24), sym = process.argv[3] ?? 'XAUUSD';
const src = new DukascopyNodeSource(cfg.data, cfg.data.dukascopy.loader, ROOT);
const today = Math.floor(Date.now() / MS.day) * MS.day, from = monthsBack(today, months);
let fetched = 0, cachedHits = 0, daysWithData = 0, bars = 0, stopped: string | null = null, oldest: number | null = null;
for (let d = today - MS.day; d >= from; d -= MS.day) {
  const dow = new Date(d).getUTCDay();
  if (dow === 6) continue;                                  // Saturday: metals closed, no file content
  try {
    const was = src.cached(sym, d); const rows = was ?? await src.day(sym, d);
    if (was) cachedHits++; else fetched++;
    if (rows.length) { daysWithData++; bars += rows.length; } oldest = d;
    if (fetched && (fetched <= 3 || fetched % 25 === 0)) console.log('…', ymd(d), 'fetched', fetched, 'rows', rows.length);
  } catch (e: any) {
    stopped = `${ymd(d)}: ${e.message}`; if (!(e instanceof DukascopyBlocked)) console.log('non-retryable', e.message); break;
  }
}
const rep = { sym, target_from: ymd(from), to: ymd(today - MS.day), oldest_done: oldest ? ymd(oldest) : null, fetched, cachedHits, daysWithData, bars1m: bars, stopped, at: new Date().toISOString() };
writeFileSync(path.join(ROOT, 'data', 'step4', `dukascopy-coverage-${sym}.json`), JSON.stringify(rep, null, 1));
console.log(JSON.stringify(rep));
