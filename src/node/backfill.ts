import type { AppCfg } from './config.js';
import type { Candle, SeriesCfg, Tf } from '../core/types.js';
import { type DB, upsertCandles, getCandles, setMeta } from './db.js';
import { tfMs, lastClosedOpen, monthsBack, floorTo, MS, iso, ymd } from '../core/time.js';
import { detectGaps, classifyGap } from '../core/gaps.js';
import { aggregate } from '../core/aggregate.js';
import { binanceRange } from '../core/sources/binance.js';
import { nobitexRange, detectNobitexDivisor } from '../core/sources/nobitex.js';
import { dukascopyDay, dukascopyTodayHours } from './sources/dukascopy.js';
import { log } from '../core/log.js';
import { sleep } from '../core/http.js';

const CHUNK_DAYS = 30;
export interface Ctx { cfg: AppCfg; db: DB; now: number; deadline: number; nobitexDivisor?: number; }
const outOfTime = (c: Ctx) => Date.now() > c.deadline;
export function backfillStart(c: Ctx): number { return monthsBack(c.now, c.cfg.data.backfill_months); }

/** Generic: fetch every missing range of a fixed-step series, chunked, resumable. */
async function fillMissing(c: Ctx, s: SeriesCfg, tf: Tf, from: number, to: number, fetcher: (a: number, b: number) => Promise<Candle[]>): Promise<boolean> {
  const step = tfMs(tf), chunk = CHUNK_DAYS * MS.day;
  const known = new Set((c.db.prepare('SELECT gap_start FROM gap_log WHERE asset=? AND tf=?').all(s.asset, tf) as any[]).map((r) => r.gap_start));
  const have = getCandles(c.db, s.asset, tf, from, to).map((k) => k.ts);
  for (const g of detectGaps(have, step, from, to)) {
    if (known.has(g.start)) continue;
    for (let a = g.start; a <= g.end; a += chunk) {
      if (outOfTime(c)) return false;
      const b = Math.min(g.end, a + chunk - step);
      const rows = await fetcher(a, b);
      upsertCandles(c.db, s.asset, tf, rows);
      log('info', 'fetched', { asset: s.asset, tf, from: iso(a), to: iso(b), rows: rows.length });
    }
  }
  return true;
}

/** After fetching: whatever is still missing is classified and logged (never fabricated). */
export function recordRemainingGaps(c: Ctx, s: SeriesCfg, tf: Tf, from: number, to: number): void {
  const step = tfMs(tf);
  const have = getCandles(c.db, s.asset, tf, from, to).map((k) => k.ts);
  const st = c.db.prepare(`INSERT INTO gap_log(asset,tf,gap_start,gap_end,missing,kind,checked_at) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(asset,tf,gap_start) DO UPDATE SET gap_end=excluded.gap_end,missing=excluded.missing,kind=excluded.kind,checked_at=excluded.checked_at`);
  c.db.prepare('DELETE FROM gap_log WHERE asset=? AND tf=?').run(s.asset, tf);
  for (const g of detectGaps(have, step, from, to)) {
    const kind = classifyGap(g, step, s.market, c.cfg.data.gaps) === 'expected_market_closed' ? 'expected_market_closed' : 'source_missing';
    st.run(s.asset, tf, g.start, g.end, g.missing, kind, c.now);
  }
}

function rebuildAgg(c: Ctx, asset: string, fromTf: Tf, toTf: Tf, watermark: number, source: string, unit: string, offsetMs = 0): number {
  const rows = aggregate(getCandles(c.db, asset, fromTf), fromTf, toTf, watermark, offsetMs);
  c.db.prepare('DELETE FROM candles WHERE asset=? AND tf=?').run(asset, toTf);
  upsertCandles(c.db, asset, toTf, rows);
  setMeta(c.db, { asset, tf: toTf, source: 'aggregate', unit, built_from: fromTf, note: `from ${source} ${fromTf}` });
  return rows.length;
}

export async function backfillSeries(c: Ctx, s: SeriesCfg): Promise<{ done: boolean; note?: string }> {
  const d = c.cfg.data, base = d.base_tf, start = backfillStart(c);
  const last15 = lastClosedOpen(base, c.now), watermark15 = last15 + tfMs(base);
  if (s.source === 'binance') {
    const ok = await fillMissing(c, s, base, start, last15, (a, b) => binanceRange(d, s.symbol, base, a, b, c.now));
    if (!ok) return { done: false };
    // gap fill pass: retry once anything still missing (fillMissing re-detects); then log the rest
    await fillMissing(c, s, base, start, last15, (a, b) => binanceRange(d, s.symbol, base, a, b, c.now));
    recordRemainingGaps(c, s, base, start, last15);
    setMeta(c.db, { asset: s.asset, tf: base, source: 'binance', unit: 'USD', note: d.binance.base_url });
    for (const tf of d.aggregate_tfs) rebuildAgg(c, s.asset, base, tf, watermark15, 'binance', 'USD');
    return { done: true };
  }
  if (s.source === 'nobitex') {
    if (c.nobitexDivisor === undefined) c.nobitexDivisor = (await detectNobitexDivisor(d, c.now)).divisor;
    const div = c.nobitexDivisor;
    const n = d.nobitex, hourTf: Tf = '1h';
    // 15m: only the retention window is available at the source
    const from15 = Math.max(start, floorTo(c.now - n.retention_days_15m * MS.day, tfMs(base)));
    let ok = await fillMissing(c, s, base, from15, last15, (a, b) => nobitexRange(d, s.symbol, base, a, b, c.now, div));
    if (!ok) return { done: false };
    // the retention edge drifts while we fetch: measure completeness from the first bar the source actually returned
    const first15 = (c.db.prepare('SELECT MIN(ts) m FROM candles WHERE asset=? AND tf=? AND ts>=?').get(s.asset, base, from15) as any).m ?? from15;
    recordRemainingGaps(c, s, base, first15, last15);
    setMeta(c.db, { asset: s.asset, tf: base, source: 'nobitex', unit: 'TOMAN', note: `15m only ~${n.retention_days_15m}d at source; accumulates going forward` });
    // 1h native for the full period; Nobitex hour bars start at HH:30 UTC (Tehran hour)
    const off = n.bar_offset_minutes * MS.minute, h = tfMs(hourTf);
    const start1h = Math.ceil((start - off) / h) * h + off;
    const last1h = floorTo(c.now - off, h) + off - h;
    ok = await fillMissing(c, s, hourTf, start1h, last1h, (a, b) => nobitexRange(d, s.symbol, hourTf, a, b, c.now, div));
    if (!ok) return { done: false };
    recordRemainingGaps(c, s, hourTf, start1h, last1h);
    setMeta(c.db, { asset: s.asset, tf: hourTf, source: 'nobitex', unit: 'TOMAN', note: `native resolution=${n.long_history_resolution}; bars open at HH:${n.bar_offset_minutes} UTC (Tehran hour)` });
    for (const tf of d.aggregate_tfs.filter((t) => tfMs(t) > h)) rebuildAgg(c, s.asset, hourTf, tf, last1h + h, 'nobitex', 'TOMAN', off);
    return { done: true, note: `15m from ${iso(from15)}` };
  }
  // dukascopy: day files of 1m → 15m
  const today = floorTo(c.now, MS.day);
  const doneDays = new Set((c.db.prepare('SELECT unit_key FROM fetch_log WHERE asset=?').all(s.asset) as any[]).map((r) => r.unit_key));
  const days: number[] = [];
  for (let day = floorTo(start, MS.day); day < today; day += MS.day) if (!doneDays.has(ymd(day))) days.push(day);
  const logSt = c.db.prepare('INSERT OR REPLACE INTO fetch_log(asset,unit_key,status,fetched_at) VALUES (?,?,?,?)');
  const worker = async () => {
    while (days.length && !outOfTime(c)) {
      const day = days.shift()!;
      const m1 = await dukascopyDay(d, s.symbol, day);
      const rows = m1 ? aggregate(m1, '1m', base, day + MS.day) : [];
      upsertCandles(c.db, s.asset, base, rows);
      logSt.run(s.asset, ymd(day), rows.length ? 'ok' : 'empty', c.now);
      await sleep(d.http.min_interval_ms);
    }
  };
  await Promise.all(Array.from({ length: d.dukascopy.concurrency }, worker));
  if (days.length) { log('info', 'dukascopy partial', { remainingDays: days.length }); return { done: false }; }
  // today: completed hours from tick files
  const hourWatermark = floorTo(c.now, MS.hour);
  const ticks1m = await dukascopyTodayHours(d, s.symbol, today, c.now);
  upsertCandles(c.db, s.asset, base, aggregate(ticks1m, '1m', base, hourWatermark));
  // gap fill: re-download day files that contain unexpected gaps (once)
  const lastXau = Math.min(last15, hourWatermark - tfMs(base));
  const step = tfMs(base);
  const have = getCandles(c.db, s.asset, base, start, lastXau).map((k) => k.ts);
  const badDays = new Set<number>();
  for (const g of detectGaps(have, step, start, lastXau)) if (classifyGap(g, step, s.market, d.gaps) === 'unexpected') {
    for (let t = g.start; t <= g.end; t += step) { const dd = floorTo(t, MS.day); if (dd < today) badDays.add(dd); }
  }
  log('info', 'dukascopy gap refetch', { days: badDays.size });
  for (const day of badDays) { if (outOfTime(c)) return { done: false }; const m1 = await dukascopyDay(d, s.symbol, day); if (m1) upsertCandles(c.db, s.asset, base, aggregate(m1, '1m', base, day + MS.day)); }
  recordRemainingGaps(c, s, base, start, lastXau);
  setMeta(c.db, { asset: s.asset, tf: base, source: 'dukascopy', unit: 'USD', note: 'BID 1m day files aggregated to 15m; zero-volume (closed) minutes dropped; today from hourly tick files' });
  for (const tf of d.aggregate_tfs) rebuildAgg(c, s.asset, base, tf, hourWatermark, 'dukascopy', 'USD');
  return { done: true };
}
