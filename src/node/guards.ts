/**
 * Global guards and owner monitoring (DECISIONS.md A26, A27, A29) — NODE-ONLY. None of this changes the scheduled runner: the runner
 * still computes and logs every candle; these guards only decide whether USER fan-out/delivery happens and what the owner is told.
 *  A26 kill switch: flag 'halt' (owner /halt, /resume) ⇒ no fan-out and queued alerts are held (they age out after 30 min).
 *  A27 stale-data guard: latest processed closed 15m candle lags the last closed candle by more than `maxBars` (default 2) on any
 *      asset ⇒ no alerts; ONE «موقتاً متوقف» notice per outage per user and ONE resume notice to the same users on recovery
 *      (outage id persisted in flag 'stale_outage'; UNIQUE(key, user) ⇒ never repeated during a long outage).
 *  A29 owner monitoring: separate lane (monitor_outbox → owner chat only), ≤ 1 per class per 5 min, the same ongoing condition at most
 *      hourly, ≤ 20 per UTC day; suppressed repeats are collapsed into a count carried by the next message. Dry-run ⇒ the same capped messages go to a log file.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { AppDb } from './app-db.js';
import type { Transport } from './send-queue.js';
import { DISCLAIMER } from '../alert/format.js';

const Q = 15 * 60_000;
export const PAUSE_FA = `⏸ هشدارها موقتاً متوقف شد: داده بازار از منبع با تأخیر می‌رسد. وقتی داده دوباره به‌روز شد، خبر می‌دهیم.\n${DISCLAIMER}`;
export const RESUME_FA = `▶️ داده بازار دوباره به‌روز است؛ ادامه هشدارها از کندل‌های تازه.\n${DISCLAIMER}`;

export interface StaleCheck { stale: boolean; lagBars: Record<string, number | null> }
/** Lag (in 15m bars) between the last CLOSED candle at `now` and the runner's last processed candle (state.assets[a].lastTs). */
export function staleCheck(state: { assets?: Record<string, { lastTs: number | null } | undefined> } | null, assets: string[], now: number, maxBars = 2): StaleCheck {
  const lastClosed = Math.floor(now / Q) * Q - Q, lagBars: Record<string, number | null> = {};
  let stale = false;
  for (const a of assets) {
    const t = state?.assets?.[a]?.lastTs ?? null;
    lagBars[a] = t === null ? null : Math.max(0, Math.round((lastClosed - t) / Q));
    if (t === null || lagBars[a]! > maxBars) stale = true;
  }
  return { stale, lagBars };
}
export const staleMaxBarsFromEnv = (env: Record<string, string | undefined>) => { const v = Number(env.STALE_GUARD_BARS ?? 2); return Number.isInteger(v) && v >= 1 ? v : 2; };

export interface GuardResult { stale: boolean; outageId: string | null; event: 'pause' | 'resume' | null; notices: number }
export function staleGuard(db: AppDb, chk: StaleCheck, now: number, excludeUserIds: string[] = []): GuardResult {
  const cur = db.flag('stale_outage'), ex = new Set(excludeUserIds);
  if (chk.stale) {
    if (cur) return { stale: true, outageId: JSON.parse(cur).id, event: null, notices: 0 };       // same outage → nothing new
    const id = `o${now}`; let n = 0;
    db.db.transaction(() => {
      db.setFlag('stale_outage', JSON.stringify({ id, since: now, lagBars: chk.lagBars }), now);
      for (const s of db.activeSubscribers()) if (!ex.has(s.userId) && db.enqueue({ alertKey: `stale_pause:${id}`, userId: s.userId, kind: 'notice', text: PAUSE_FA, eventAt: now, now })) n++;
    })();
    return { stale: true, outageId: id, event: 'pause', notices: n };
  }
  if (!cur) return { stale: false, outageId: null, event: null, notices: 0 };
  const { id } = JSON.parse(cur); let n = 0;
  db.db.transaction(() => {
    const told = db.db.prepare(`SELECT user_id FROM send_queue WHERE alert_key=?`).all(`stale_pause:${id}`) as { user_id: string }[];
    for (const { user_id } of told) if (db.enqueue({ alertKey: `stale_resume:${id}`, userId: user_id, kind: 'notice', text: RESUME_FA, eventAt: now, now })) n++;
    db.setFlag('stale_outage', null, now);
  })();
  return { stale: false, outageId: id, event: 'resume', notices: n };
}

// ── A29 owner monitoring lane ─────────────────────────────────────
/** perClassMs: min gap per class (5 min); sameDetailMs: the SAME ongoing condition (identical detail) repeats at most hourly; dailyMax: 20/UTC day. */
export interface MonitorOpts { perClassMs?: number; sameDetailMs?: number; dailyMax?: number; dryRunLog?: string | null }
export type MonitorResult = 'queued' | 'logged' | 'suppressed_cooldown' | 'suppressed_daily';
export const MON_LABEL: Record<string, string> = { run_failed: 'اجرای ناموفق رانر', latency_high: 'تأخیر بالا', stale_data: 'داده کهنه (توقف هشدارها)', stale_recovered: 'داده دوباره به‌روز' };
export function monitorNotify(db: AppDb, cls: string, detail: string, now: number, o: MonitorOpts = {}): MonitorResult {
  const per = o.perClassMs ?? 5 * 60_000, dayMax = o.dailyMax ?? 20, day = Math.floor(now / 86_400_000);
  const st: any = db.db.prepare('SELECT * FROM monitor_state WHERE class=?').get(cls);
  const dayFlag = db.flag('mon_day'), dc = dayFlag ? JSON.parse(dayFlag) : { day, n: 0 }, used = dc.day === day ? dc.n : 0;
  const bump = () => { if (st) db.db.prepare('UPDATE monitor_state SET suppressed=suppressed+1 WHERE class=?').run(cls);
    else db.db.prepare('INSERT INTO monitor_state(class,last_emit_at,suppressed) VALUES (?,?,1)').run(cls, -1e15); };
  if (st && (now - st.last_emit_at < per || (st.last_detail === detail && now - st.last_emit_at < (o.sameDetailMs ?? 60 * 60_000)))) { bump(); return 'suppressed_cooldown'; }
  if (used >= dayMax) { bump(); return 'suppressed_daily'; }
  const rep = st?.suppressed ? ` (+${st.suppressed} تکرار جمع‌شده از اعلان قبلی)` : '';
  const text = `🛠 پایش: ${MON_LABEL[cls] ?? cls}${rep}\n${detail}`.slice(0, 1500);
  db.db.prepare('INSERT INTO monitor_state(class,last_emit_at,suppressed,last_detail) VALUES (?,?,0,?) ON CONFLICT(class) DO UPDATE SET last_emit_at=excluded.last_emit_at, suppressed=0, last_detail=excluded.last_detail').run(cls, now, detail);
  db.setFlag('mon_day', JSON.stringify({ day, n: used + 1 }), now);
  if (o.dryRunLog) { mkdirSync(path.dirname(o.dryRunLog), { recursive: true }); appendFileSync(o.dryRunLog, JSON.stringify({ at: now, class: cls, text }) + '\n'); return 'logged'; }
  db.db.prepare('INSERT INTO monitor_outbox(class,text,created_at,next_at) VALUES (?,?,?,?)').run(cls, text, now, now);
  return 'queued';
}
/** Sends the monitoring lane to the OWNER chat only (≥ 1 s apart; 429 → retry_after; 5 attempts). */
export async function drainMonitor(db: AppDb, transport: Transport, ownerChatId: string, clock: () => number, sleep: (ms: number) => Promise<void>): Promise<number> {
  let sent = 0, last = -Infinity;
  for (;;) {
    const r: any = db.db.prepare(`SELECT * FROM monitor_outbox WHERE status='queued' AND next_at<=? ORDER BY id LIMIT 1`).get(clock());
    if (!r) return sent;
    const wait = last + 1000 - clock(); if (wait > 0) await sleep(wait);
    const res = await transport.send(ownerChatId, r.text); last = clock();
    if (res.ok) { db.db.prepare(`UPDATE monitor_outbox SET status='sent', sent_at=?, attempts=attempts+1 WHERE id=?`).run(last, r.id); sent++; continue; }
    const att = r.attempts + 1, ra = res.status === 429 ? Math.max(1, res.retryAfterSec ?? 1) * 1000 : Math.min(60_000, 1000 * 2 ** (att - 1));
    db.db.prepare(`UPDATE monitor_outbox SET attempts=?, next_at=?, status=? WHERE id=?`).run(att, last + ra, att >= 5 ? 'failed' : 'queued', r.id);
    if (res.status === 429) return sent;
  }
}

/** A29 detectors (read-only on the runner's logs). */
export function runFailures(runs: any[], errors: any[], now: number, lockStaleMin: number): string | null {
  const starts = runs.filter((r) => r.kind === 'run_start'), fin = new Set(runs.filter((r) => r.kind === 'run_finish').map((r) => r.runId));
  const last = starts[starts.length - 1];
  if (!last) return null;
  if (!fin.has(last.runId)) return now - last.at > lockStaleMin * 60_000 ? `اجرای ${last.runId} پایان نیافت` : null;
  const bad = errors.filter((e) => e.runId === last.runId && ['source_outage', 'no_data', 'send_failed'].includes(e.kind));
  return bad.length ? `آخرین اجرا: ${bad.map((e) => `${e.kind}${e.asset ? ' ' + e.asset : ''}`).join('، ')}` : null;
}
export function latencyBreaches(alertRows: any[], db: AppDb | null, from: number, thresholdMs: number): string | null {
  const own = alertRows.filter((r) => (r.status === 'sent' || r.status === 'dry_run') && r.sentAt >= from && r.latencyMs > thresholdMs).map((r) => r.latencyMs as number);
  const users = db ? (db.db.prepare(`SELECT latency_ms l FROM send_log WHERE outcome='sent' AND kind='alert' AND at>=? AND latency_ms>?`).all(from, thresholdMs) as any[]).map((r) => r.l as number) : [];
  const all = [...own, ...users];
  return all.length ? `${all.length} ارسال با تأخیر بیش از ${Math.round(thresholdMs / 1000)} ثانیه (بیشینه ${Math.round(Math.max(...all) / 1000)} ثانیه)` : null;
}
