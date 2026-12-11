/**
 * Alert runner (DECISIONS.md A5) — NODE-ONLY. One call = one tick; idempotent and resumable.
 *  1. lock (no overlapping runs) → run_start record
 *  2. per asset, isolated: bring the 15m store up to the last CLOSED bar (Binance), aggregate 1h/4h,
 *     process every bar after state.lastTs ONE BY ONE (missed runs are back-filled bar by bar → same state as never missing)
 *  3. optional intra-candle check (VPS, cfg.alerts.intrabar.enabled + tick mode)
 *  4. delivery stage: dedupe by event key (alerts.jsonl), staleness, intrabar suppression, daily cap, banned-text guard,
 *     Nobitex (Toman/premium) fetched lazily and isolated, send (dry-run or Telegram), real latency logged
 *  5. state written atomically AFTER the records are appended (a crash in between is harmless: rerun dedupes by key)
 *  6. run_finish record
 */
import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync, renameSync, openSync, closeSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { Candle } from '../core/types.js';
import type { NewsEvent } from '../core/veto.js';
import { aggregate } from '../core/aggregate.js';
import { MS, iso } from '../core/time.js';
import { stepAlertBar, intrabarEvents, windowsEndingAt, initialAssetState, Q, type AlertEvent, type AssetState } from '../alert/engine.js';
import { formatAlert, bannedHits, nextHighImpact } from '../alert/format.js';
import { premiumPct, tomanUnitCheck, type NobitexQuote, type NobitexFail } from '../alert/nobitex.js';
import type { AlertSender } from '../alert/sender.js';

export interface AlertFetchers {
  /** closed 15m candles with open time in [from, to] */
  c15(asset: string, from: number, to: number, now: number): Promise<Candle[]>;
  /** latest traded price (intra-candle mode only) */
  ticker?(asset: string): Promise<number>;
  nobitex(): Promise<NobitexQuote | NobitexFail>;
}
export interface RunOpts {
  dir: string; cfg: any; news: NewsEvent[]; now: number; fetchers: AlertFetchers; sender: AlertSender;
  tick?: boolean;                 // intra-candle tick (VPS, every minute)
  clock?: () => number;           // wall clock for send/finish times (tests inject)
  warmBars?: number;              // first run: bars replayed silently (default 32 ≥ retest window 16 + cooldown 8)
  afterRun?: (st: AlertsState) => void;   // e.g. mini-app data export (errors are caught)
}
export interface AlertsState { v: 1; assets: Record<string, AssetState>; liveSent: { asset: string; barTs: number; low: number; high: number }[]; retry: AlertEvent[] }
export interface RunSummary {
  runId: number; status: 'ok' | 'skipped_locked'; newBars: Record<string, number>; lastBar: Record<string, string | null>;
  events: number; delivered: number; suppressed: Record<string, number>; errors: number; warnings: number; nobitex: 'ok' | 'fail' | 'not_needed'; durationMs: number;
}

const rd = <T>(f: string, d: T): T => existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : d;
function writeAtomic(f: string, s: string) { mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f + '.tmp', s); renameSync(f + '.tmp', f); }
export const files = (dir: string) => ({ state: path.join(dir, 'state.json'), alerts: path.join(dir, 'alerts.jsonl'), errors: path.join(dir, 'errors.jsonl'),
  runs: path.join(dir, 'runs.jsonl'), lock: path.join(dir, 'lock'), store: (a: string) => path.join(dir, 'store', `${a}-15m.json`), outbox: path.join(dir, 'outbox') });
export const readJsonl = (f: string): any[] => existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const overlaps = (a: { low: number; high: number }, b: { low: number; high: number }) => a.low <= b.high && b.low <= a.high;
function merge(old: Candle[], add: Candle[]): Candle[] {
  const m = new Map<number, Candle>(); for (const k of old) m.set(k.ts, k); for (const k of add) m.set(k.ts, k);
  return [...m.values()].sort((a, b) => a.ts - b.ts);
}

function acquireLock(f: string, staleMin: number, now: number): boolean {
  mkdirSync(path.dirname(f), { recursive: true });
  try { const fd = openSync(f, 'wx'); writeFileSync(fd, JSON.stringify({ pid: process.pid, at: now })); closeSync(fd); return true; }
  catch (e: any) {
    if (e.code !== 'EEXIST') throw e;
    const l = rd<{ at: number }>(f, { at: 0 });
    if (now - l.at > staleMin * MS.minute) { writeFileSync(f, JSON.stringify({ pid: process.pid, at: now, tookOverStale: l })); return true; }
    return false;
  }
}

/** A18: intrabar mode from env/argv — ALERTS_INTRABAR unset ⇒ '0' (off). '0' wins; on only with ALERTS_INTRABAR=1 or --intrabar. */
export function intrabarFromEnv(env: Record<string, string | undefined>, argv: string[] = []): boolean {
  const v = (env.ALERTS_INTRABAR ?? '0').trim();
  if (v === '0') return false;
  return v === '1' || argv.includes('--intrabar');
}
export const intrabarModeEnv = (env: Record<string, string | undefined>) => env.ALERTS_INTRABAR === undefined ? '0 (پیش‌فرض، تنظیم نشده)' : env.ALERTS_INTRABAR;

export async function runAlerts(o: RunOpts): Promise<RunSummary> {
  const A = o.cfg.alerts, F = files(o.dir), clock = o.clock ?? Date.now, runId = clock(), t0 = runId;
  mkdirSync(o.dir, { recursive: true });
  const err = (kind: string, extra: Record<string, unknown>) => { appendFileSync(F.errors, JSON.stringify({ at: clock(), runId, kind, ...extra }) + '\n'); nErr++; };
  let nErr = 0, unitWarned = false;
  const warn = (kind: string, extra: Record<string, unknown>) => { appendFileSync(F.errors, JSON.stringify({ at: clock(), runId, kind, level: 'warn', ...extra }) + '\n'); sum.warnings++; };
  const lastClosed = Math.floor(o.now / Q) * Q - Q;
  const sum: RunSummary = { runId, status: 'ok', newBars: {}, lastBar: {}, events: 0, delivered: 0, suppressed: {}, errors: 0, warnings: 0, nobitex: 'not_needed', durationMs: 0 };
  if (!acquireLock(F.lock, A.lock_stale_min, clock())) {
    appendFileSync(F.runs, JSON.stringify({ kind: 'run_skipped_locked', runId, at: clock() }) + '\n');
    return { ...sum, status: 'skipped_locked' };
  }
  try {
    appendFileSync(F.runs, JSON.stringify({ kind: 'run_start', runId, at: t0, now: o.now, lastClosedBarOpen: iso(lastClosed), startLagMs: t0 - (lastClosed + Q), tick: !!o.tick, mode: o.sender.mode, intrabar: !!A.intrabar?.enabled }) + '\n');
    const prior = readJsonl(F.alerts), keys = new Set(prior.filter((r) => r.kind === 'event').map((r) => r.key));
    const S: AlertsState = rd(F.state, { v: 1, assets: {}, liveSent: [], retry: [] } as AlertsState);
    const pending: { ev: AlertEvent; retry?: boolean }[] = [];

    // ── 15m engine, per asset, isolated ─────────────────────────────
    for (const asset of A.assets as string[]) {
      sum.newBars[asset] = 0;
      try {
        const sf = F.store(asset);
        let c15: Candle[] = rd(sf, [] as Candle[]);
        const last = c15.length ? c15[c15.length - 1].ts : null;
        if (last === null || lastClosed > last) {
          const from = last === null ? Math.floor((o.now - A.seed_days * MS.day) / MS.day) * MS.day : last + Q;
          const add = (await o.fetchers.c15(asset, from, lastClosed, o.now)).filter((k) => k.ts + Q <= o.now && k.ts <= lastClosed);
          c15 = merge(c15, add);
          const keepBars = A.store_max_bars ?? 7000;                    // ≥ 4h window (250×16 = 4000 bars) + margin; trimming never changes results
          if (c15.length > keepBars) c15 = c15.slice(-keepBars);
          writeAtomic(sf, JSON.stringify(c15));
        }
        if (!c15.length) { err('no_data', { source: 'binance', asset }); continue; }
        const wm = c15[c15.length - 1].ts + Q, c1h = aggregate(c15, '15m', '1h', wm), c4h = aggregate(c1h, '1h', '4h', wm);
        const st: AssetState = S.assets[asset] ?? initialAssetState();
        if (st.lastTs === null) st.lastTs = c15[c15.length - 1].ts - (o.warmBars ?? 32) * Q;    // first run: silent warm-up (stale → never sent)
        let i = c15.findIndex((k) => k.ts > st.lastTs!);
        if (i >= 0 && i + 1 < A.windows.c15) err('short_history', { asset, barsBefore: i, need: A.windows.c15 });
        for (; i >= 0 && i < c15.length; i++) {
          if (i > 0 && c15[i].ts - c15[i - 1].ts > Q) err('source_gap', { source: 'binance', asset, fromOpen: iso(c15[i - 1].ts + Q), toOpen: iso(c15[i].ts - Q), missing: (c15[i].ts - c15[i - 1].ts) / Q - 1 });
          const evs = stepAlertBar(asset, windowsEndingAt(c15, i, c1h, c4h, A.windows), st, o.cfg);
          sum.newBars[asset]++;
          for (const ev of evs) if (!keys.has(ev.key)) pending.push({ ev });
        }
        S.assets[asset] = st;
        sum.lastBar[asset] = st.lastTs !== null ? iso(st.lastTs) : null;
      } catch (e: any) {
        err('source_outage', { source: 'binance', asset, error: String(e?.message ?? e) });
      }
    }

    // ── intra-candle (VPS only) ────────────────────────────────────
    if (o.tick && A.intrabar?.enabled && o.fetchers.ticker) {
      for (const asset of A.assets as string[]) {
        try {
          const st = S.assets[asset]; if (!st) continue;
          const px = await o.fetchers.ticker(asset);
          for (const ev of intrabarEvents(asset, px, o.now, st, o.cfg)) if (!keys.has(ev.key)) pending.push({ ev });
        } catch (e: any) { err('source_outage', { source: 'binance_ticker', asset, error: String(e?.message ?? e) }); }
      }
    }
    for (const ev of S.retry ?? []) pending.push({ ev, retry: true });
    S.retry = [];

    // ── delivery stage ─────────────────────────────────────────────
    const dayStart = Math.floor(o.now / MS.day) * MS.day;
    let sentToday = prior.filter((r) => (r.status === 'sent' || r.status === 'dry_run') && r.sentAt >= dayStart).length;
    let nb: NobitexQuote | NobitexFail | null = null;
    const nobitex = async () => {
      if (nb) return nb;
      try { nb = await o.fetchers.nobitex(); } catch (e: any) { nb = { ok: false, error: String(e?.message ?? e), at: clock() }; }
      if (!nb.ok) err('nobitex_unavailable', { source: 'nobitex', error: nb.error });
      sum.nobitex = nb.ok ? 'ok' : 'fail';
      return nb;
    };
    const lastBtc = () => { const s = S.assets.BTCUSDT?.lastNodes; return s ? s.close : 0; };
    S.liveSent = (S.liveSent ?? []).filter((x) => o.now - x.barTs < 2 * MS.day);
    pending.sort((a, b) => a.ev.asOf - b.ev.asOf || a.ev.key.localeCompare(b.ev.key));
    const sup = (s: string) => { sum.suppressed[s] = (sum.suppressed[s] ?? 0) + 1; };
    for (const { ev, retry } of pending) {
      sum.events += retry ? 0 : 1;
      let status: string, message: string | undefined, sentAt: number | undefined, sendErr: string | undefined;
      if (o.now - ev.asOf > A.max_alert_age_min * MS.minute) status = 'suppressed_stale';
      else if (ev.type === 'node_reach' && S.liveSent.some((x) => x.asset === ev.asset && x.barTs === ev.barTs && overlaps(x, ev.zone!))) status = 'suppressed_by_intrabar';
      else if (sentToday >= A.daily_cap) status = 'suppressed_cap';
      else {
        const q = await nobitex();
        const btcRef = ev.asset === 'BTCUSDT' ? ev.close : lastBtc();
        // A36 unit guard: Nobitex BTCIRT/USDTIRT vs Binance BTC > 3 % apart (or unverifiable) ⇒ no Toman line and no bubble line (warning logged once per run)
        const unit = q.ok ? tomanUnitCheck(q.btcIrt, q.usdtIrt, btcRef) : null;
        if (unit && !unit.ok && !unitWarned) { unitWarned = true; warn('nobitex_unit_guard', { source: 'nobitex', reason: unit.reason, diffPct: unit.diffPct === null ? null : +unit.diffPct.toFixed(3) }); }
        const toman = q.ok && unit?.ok ? { usdtIrt: q.usdtIrt, btcIrt: q.btcIrt, premiumPct: premiumPct(q.btcIrt, btcRef, q.usdtIrt), flagPct: A.nobitex.premium_flag_pct } : null;
        message = formatAlert(ev, { toman, nextNews: nextHighImpact(o.news, ev.asOf, o.cfg.veto_detail.news_impact_keywords), disclaimer: A.disclaimer });
        const banned = bannedHits(message);
        if (banned.length) { status = 'blocked_banned_text'; err('banned_text', { key: ev.key, banned }); }
        else {
          const res = await o.sender.send(message, { key: ev.key });
          sentAt = clock();
          if (res.ok) { status = o.sender.mode === 'dry_run' ? 'dry_run' : o.sender.mode === 'ingest' ? 'ingested' : 'sent'; if (o.sender.mode !== 'ingest') sentToday++; sum.delivered++; }
          else { status = 'send_failed'; sendErr = res.error; err('send_failed', { key: ev.key, error: res.error }); S.retry.push(ev); }
          if (res.ok && ev.type === 'node_reach_live') S.liveSent.push({ asset: ev.asset, barTs: ev.barTs, low: ev.zone!.low, high: ev.zone!.high });
        }
      }
      if (status.startsWith('suppressed')) sup(status);
      appendFileSync(F.alerts, JSON.stringify({ kind: retry ? 'event_retry' : 'event', key: ev.key, runId, asset: ev.asset, type: ev.type, dir: ev.dir,
        barOpen: iso(ev.barTs), asOf: ev.asOf, status, mode: o.sender.mode, sentAt: sentAt ?? null, latencyMs: sentAt !== undefined ? sentAt - ev.asOf : null,
        error: sendErr, message, event: ev }) + '\n');
      keys.add(ev.key);
    }
    writeAtomic(F.state, JSON.stringify(S));
    if (o.afterRun) { try { o.afterRun(S); } catch (e: any) { err('after_run', { error: String(e?.message ?? e) }); } }
    sum.errors = nErr;
    sum.durationMs = clock() - t0;
    appendFileSync(F.runs, JSON.stringify({ kind: 'run_finish', runId, at: clock(), durationMs: sum.durationMs, newBars: sum.newBars, lastBar: sum.lastBar,
      events: sum.events, delivered: sum.delivered, suppressed: sum.suppressed, errors: nErr, warnings: sum.warnings, nobitex: sum.nobitex, mode: o.sender.mode }) + '\n');
    return sum;
  } finally {
    try { unlinkSync(F.lock); } catch { /* already gone */ }
  }
}
