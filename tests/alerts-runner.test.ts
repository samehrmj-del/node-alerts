// Alert runner: idempotency / resume-with-backfill, Nobitex failure isolation, Binance failure isolation, lock, dry-run outbox,
// banned-text scan of every real message, daily report. Real Binance 15m data from the local DB (Jan 2026 — inside 2022–2026,
// never the 2017–2021 holdout) served by fake fetchers that never return a bar that had not closed at `now`.
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/node/config.js';
import { openDb, getCandles } from '../src/node/db.js';
import { runAlerts, files, readJsonl, type AlertFetchers } from '../src/node/alerts-runner.js';
import { DryRunSender } from '../src/alert/sender.js';
import { fetchNobitex } from '../src/alert/nobitex.js';
import { bannedHits, DISCLAIMER } from '../src/alert/format.js';
import { buildReport, tehranDay } from '../src/node/alerts-report.js';
import { MS } from '../src/core/time.js';

const cfg: any = loadConfig();
const Q = 15 * MS.minute, START = Date.UTC(2026, 0, 13), END = Date.UTC(2026, 0, 16);
const db = openDb(cfg.data.db_path);
const C: Record<string, any[]> = { BTCUSDT: getCandles(db, 'BTCUSDT', '15m', START - 70 * MS.day, END), PAXGUSDT: getCandles(db, 'PAXGUSDT', '15m', START - 70 * MS.day, END) };
db.close();
const okNobitex = async () => ({ ok: true as const, usdtIrt: 100000, btcIrt: 9.5e9, at: 0 });
const fx = (over: Partial<AlertFetchers> = {}): AlertFetchers => ({
  c15: async (a, from, to, now) => C[a].filter((k) => k.ts >= from && k.ts <= to && k.ts + Q <= now), nobitex: okNobitex, ...over });
const tmp = (p: string) => mkdtempSync(path.join(tmpdir(), p));
const run = (dir: string, now: number, over: Partial<AlertFetchers> = {}, extra: any = {}) =>
  runAlerts({ dir, cfg, news: [], now, fetchers: fx(over), sender: new DryRunSender(files(dir).outbox, () => now + 2000), clock: () => now + 1000, ...extra });
const events = (dir: string) => readJsonl(files(dir).alerts).filter((r) => r.kind === 'event');
const stateAssets = (dir: string) => JSON.parse(readFileSync(files(dir).state, 'utf8')).assets;

let once: string, chunked: string;
beforeAll(async () => {
  once = tmp('al-once-'); chunked = tmp('al-chunk-');
  const first = START + 3 * MS.minute;
  await run(once, first); await run(once, END + 2 * MS.minute);
  await run(chunked, first);
  // regular 15-min ticks (+3 min) for 20 h, a duplicate tick, a 7-hour outage (missed runs), odd-minute ticks, then the end
  const ticks: number[] = [];
  for (let t = START + 18 * MS.minute; t < START + 20 * MS.hour; t += Q) ticks.push(t);
  ticks.splice(5, 0, ticks[4]);
  ticks.push(START + 27 * MS.hour + 7 * MS.minute, START + 27 * MS.hour + 7 * MS.minute + 20_000, START + 2 * MS.day + 11 * MS.hour + 1 * MS.minute, END + 2 * MS.minute);
  for (const now of ticks) await run(chunked, now);
}, 300_000);

describe('alert runner — idempotency and resume', () => {
  it('chunked runs with missed ticks = one run: same event keys and same engine state', () => {
    const a = events(once).map((r) => r.key).sort(), b = events(chunked).map((r) => r.key).sort();
    expect(a.length).toBeGreaterThan(5);
    expect(new Set(a).size).toBe(a.length);              // no duplicate keys
    expect(b).toEqual(a);
    expect(stateAssets(chunked)).toEqual(stateAssets(once));
    const types = new Set(events(once).map((r) => r.type));
    expect(types.has('node_reach') && types.has('node_breakout')).toBe(true);
  });
  it('rerun at the same time appends no events and keeps the state', async () => {
    const n = events(chunked).length, s = JSON.stringify(stateAssets(chunked));
    await run(chunked, END + 2 * MS.minute); await run(chunked, END + 5 * MS.minute);
    expect(events(chunked).length).toBe(n);
    expect(JSON.stringify(stateAssets(chunked))).toBe(s);
  });
  it('back-filled (old) bars are never sent late; every event bar closed before the run that logged it', () => {
    for (const r of events(chunked)) {
      expect(r.asOf % Q).toBe(0);
      if (r.status === 'dry_run') expect(r.latencyMs).toBeLessThanOrEqual(cfg.alerts.max_alert_age_min * MS.minute + 2000);
    }
    expect(events(chunked).some((r) => r.status === 'suppressed_stale')).toBe(true);
    const runs = readJsonl(files(chunked).runs);
    expect(runs.filter((r) => r.kind === 'run_start').length).toBe(runs.filter((r) => r.kind === 'run_finish').length);
  });
  it('every real message: no entry/SL/TP/win-rate/profit text, disclaimer is the last line', () => {
    const msgs = readFileSync(path.join(files(chunked).outbox, 'telegram-dryrun.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).text);
    expect(msgs.length).toBeGreaterThan(0);
    for (const m of msgs) { expect(bannedHits(m)).toEqual([]); expect(m.split('\n').at(-1)).toBe(DISCLAIMER); expect(m).not.toContain('گره بعدی'); }
    expect(msgs.some((m) => m.includes('گره مجاور: بالا'))).toBe(true);
    expect(events(chunked).every((r) => r.event.adjacent && 'above' in r.event.adjacent && 'below' in r.event.adjacent)).toBe(true);
  });
  it('daily report summarizes alerts, latency, errors and run gaps', () => {
    const md = buildReport(chunked, tehranDay(START + 27 * MS.hour));
    expect(md).toContain('## هشدارها'); expect(md).toContain('تأخیر از بسته‌شدن کندل'); expect(md).toContain('اجرای جاافتاده');
    expect(md).not.toContain('ندارد\n- مدت');                          // the 7-hour gap is listed
    expect(md.trim().split('\n').at(-1)).toBe(DISCLAIMER);
  });
});

describe('alert runner — failure isolation', () => {
  // a fresh event: start a new dir whose first run ends exactly at the close of a bar that produced an event
  const freshAt = () => { const e = events(once)[events(once).length - 1]; return e.asOf; };
  it('Nobitex timeout: alert still delivered (without the Toman line), error logged', async () => {
    const d = tmp('al-nb-'), asOf = freshAt();
    const hang = (_u: string, init?: any) => new Promise<any>((_r, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))));
    const s = await run(d, asOf + 40_000, { nobitex: () => fetchNobitex('https://x', 50, hang as any) });
    const ev = events(d).filter((r) => r.asOf === asOf);
    expect(ev.length).toBeGreaterThan(0);
    for (const r of ev) { expect(r.status).toBe('dry_run'); expect(r.message).not.toContain('💱'); expect(r.message.split('\n').at(-1)).toBe(DISCLAIMER); }
    expect(s.nobitex).toBe('fail');
    expect(readJsonl(files(d).errors).some((r) => r.kind === 'nobitex_unavailable' && r.error === 'timeout')).toBe(true);
  }, 120_000);
  it('Nobitex throwing synchronously or returning garbage never stops alerts', async () => {
    for (const nobitex of [() => { throw new Error('boom'); }, async () => { throw new Error('async boom'); },
      () => fetchNobitex('https://x', 1000, (async () => ({ ok: true, status: 200, json: async () => ({ stats: {} }) })) as any)]) {
      const d = tmp('al-nb2-'), asOf = freshAt();
      await run(d, asOf + 40_000, { nobitex: nobitex as any });
      expect(events(d).filter((r) => r.asOf === asOf).every((r) => r.status === 'dry_run')).toBe(true);
      expect(readJsonl(files(d).errors).some((r) => r.kind === 'nobitex_unavailable')).toBe(true);
    }
  }, 120_000);
  it('with Nobitex up, the Toman line is present', async () => {
    const d = tmp('al-nb3-'), asOf = freshAt();
    await run(d, asOf + 40_000);
    expect(events(d).filter((r) => r.asOf === asOf).every((r) => r.message.includes('💱'))).toBe(true);
  }, 120_000);
  it('Binance outage on one asset: the other asset is still processed; next run back-fills', async () => {
    const d = tmp('al-bin-'), first = START + 3 * MS.minute;
    await run(d, first);
    await run(d, START + 6 * MS.hour, { c15: async (a, f, t, n) => { if (a === 'PAXGUSDT') throw new Error('HTTP 503'); return C[a].filter((k) => k.ts >= f && k.ts <= t && k.ts + Q <= n); } });
    expect(readJsonl(files(d).errors).some((r) => r.kind === 'source_outage' && r.asset === 'PAXGUSDT')).toBe(true);
    const st = stateAssets(d);
    expect(st.BTCUSDT.lastTs).toBe(START + 6 * MS.hour - Q);
    expect(st.PAXGUSDT.lastTs).toBeLessThan(START);
    await run(d, END + 2 * MS.minute);
    expect(stateAssets(d)).toEqual(stateAssets(once));
  }, 200_000);
  it('a fresh lock skips the tick; a stale lock is taken over', async () => {
    const d = tmp('al-lock-'), now = START + 3 * MS.minute;
    writeFileSync(files(d).lock, JSON.stringify({ pid: 1, at: now + 1000 }));
    expect((await run(d, now)).status).toBe('skipped_locked');
    writeFileSync(files(d).lock, JSON.stringify({ pid: 1, at: now - 60 * MS.minute }));
    expect((await run(d, now)).status).toBe('ok');
    expect(existsSync(files(d).lock)).toBe(false);
  }, 120_000);
});
