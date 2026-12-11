/**
 * Global guards and owner monitoring (DECISIONS.md A26, A27, A29) — NODE-ONLY. None of this changes the scheduled runner: the runner
 * still computes and logs every candle; these guards only decide whether USER fan-out/delivery happens and what the owner is told.
 *  A26 kill switch: flag 'halt' (owner /halt, /resume) ⇒ no fan-out and queued alerts are held (they age out after 30 min).
 *  A27 stale-data guard: latest processed closed 15m candle lags the last closed candle by more than `maxBars` (default 3, A31) on any
 *      asset ⇒ no alerts; ONE «موقتاً متوقف» notice per outage per user and ONE resume notice to the same users on recovery
 *      (outage id persisted in flag 'stale_outage'; UNIQUE(key, user) ⇒ never repeated during a long outage).
 *  A29 owner monitoring: separate lane (monitor_outbox → owner chat only), ≤ 1 per class per 5 min, the same ongoing condition at most
 *      hourly, ≤ 20 per UTC day; suppressed repeats are collapsed into a count carried by the next message. Dry-run ⇒ the same capped messages go to a log file.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { AppStore } from '../alert/store.js';
import type { Transport } from './send-queue.js';
import { DISCLAIMER } from '../alert/format.js';

const Q = 15 * 60_000;
/** A31 free architecture (GitHub Actions cron, often minutes late): stale guard tolerates 3 candles by default (env STALE_GUARD_BARS). */
export const STALE_MAX_BARS_DEFAULT = 3;
/** A31: owner latency alarm default 600 s (env MON_LATENCY_SEC) — cron delays make 120 s meaningless. */
export const MON_LATENCY_MS_DEFAULT = 600_000;
export const PAUSE_FA = `⏸ هشدارها موقتاً متوقف شد: داده بازار از منبع با تأخیر می‌رسد. وقتی داده دوباره به‌روز شد، خبر می‌دهیم.\n${DISCLAIMER}`;
export const RESUME_FA = `▶️ داده بازار دوباره به‌روز است؛ ادامه هشدارها از کندل‌های تازه.\n${DISCLAIMER}`;

export interface StaleCheck { stale: boolean; lagBars: Record<string, number | null> }
/** Lag (in 15m bars) between the last CLOSED candle at `now` and the runner's last processed candle (state.assets[a].lastTs). */
export function staleCheck(state: { assets?: Record<string, { lastTs: number | null } | undefined> } | null, assets: string[], now: number, maxBars = STALE_MAX_BARS_DEFAULT): StaleCheck {
  const lastClosed = Math.floor(now / Q) * Q - Q, lagBars: Record<string, number | null> = {};
  let stale = false;
  for (const a of assets) {
    const t = state?.assets?.[a]?.lastTs ?? null;
    lagBars[a] = t === null ? null : Math.max(0, Math.round((lastClosed - t) / Q));
    if (t === null || lagBars[a]! > maxBars) stale = true;
  }
  return { stale, lagBars };
}
export const staleMaxBarsFromEnv = (env: Record<string, string | undefined>) => { const v = Number(env.STALE_GUARD_BARS ?? STALE_MAX_BARS_DEFAULT); return Number.isInteger(v) && v >= 1 ? v : STALE_MAX_BARS_DEFAULT; };

export interface GuardResult { stale: boolean; outageId: string | null; event: 'pause' | 'resume' | null; notices: number }
export async function staleGuard(db: AppStore, chk: StaleCheck, now: number, excludeUserIds: string[] = []): Promise<GuardResult> {
  const cur = await db.flag('stale_outage'), ex = new Set(excludeUserIds);
  if (chk.stale) {
    if (cur) return { stale: true, outageId: JSON.parse(cur).id, event: null, notices: 0 };       // same outage → nothing new
    const id = `o${now}`; let n = 0;
    await db.setFlag('stale_outage', JSON.stringify({ id, since: now, lagBars: chk.lagBars }), now);   // persisted FIRST ⇒ never a 2nd pause
    for (const s of await db.activeSubscribers()) if (!ex.has(s.userId) && await db.enqueue({ alertKey: `stale_pause:${id}`, userId: s.userId, kind: 'notice', text: PAUSE_FA, eventAt: now, now })) n++;
    return { stale: true, outageId: id, event: 'pause', notices: n };
  }
  if (!cur) return { stale: false, outageId: null, event: null, notices: 0 };
  const { id } = JSON.parse(cur); let n = 0;
  for (const u of await db.recipientsOf(`stale_pause:${id}`)) if (await db.enqueue({ alertKey: `stale_resume:${id}`, userId: u, kind: 'notice', text: RESUME_FA, eventAt: now, now })) n++;
  await db.setFlag('stale_outage', null, now);
  return { stale: false, outageId: id, event: 'resume', notices: n };
}

// ── A29 owner monitoring lane ─────────────────────────────────────
/** perClassMs: min gap per class (5 min); sameDetailMs: the SAME ongoing condition (identical detail) repeats at most hourly; dailyMax: 20/UTC day. */
export interface MonitorOpts { perClassMs?: number; sameDetailMs?: number; dailyMax?: number; dryRunLog?: string | null }
export type MonitorResult = 'queued' | 'logged' | 'suppressed_cooldown' | 'suppressed_daily';
export const MON_LABEL: Record<string, string> = { run_failed: 'اجرای ناموفق رانر', latency_high: 'تأخیر بالا', stale_data: 'داده کهنه (توقف هشدارها)', stale_recovered: 'داده دوباره به‌روز' };
export async function monitorNotify(db: AppStore, cls: string, detail: string, now: number, o: MonitorOpts = {}): Promise<MonitorResult> {
  const per = o.perClassMs ?? 5 * 60_000, dayMax = o.dailyMax ?? 20, day = Math.floor(now / 86_400_000);
  const st = await db.monitorState(cls);
  const dayFlag = await db.flag('mon_day'), dc = dayFlag ? JSON.parse(dayFlag) : { day, n: 0 }, used = dc.day === day ? dc.n : 0;
  if (st && (now - st.last_emit_at < per || (st.last_detail === detail && now - st.last_emit_at < (o.sameDetailMs ?? 60 * 60_000)))) { await db.monitorSuppress(cls); return 'suppressed_cooldown'; }
  if (used >= dayMax) { await db.monitorSuppress(cls); return 'suppressed_daily'; }
  const rep = st?.suppressed ? ` (+${st.suppressed} تکرار جمع‌شده از اعلان قبلی)` : '';
  const text = `🛠 پایش: ${MON_LABEL[cls] ?? cls}${rep}\n${detail}`.slice(0, 1500);
  await db.monitorEmit(cls, now, detail);
  await db.setFlag('mon_day', JSON.stringify({ day, n: used + 1 }), now);
  if (o.dryRunLog) { mkdirSync(path.dirname(o.dryRunLog), { recursive: true }); appendFileSync(o.dryRunLog, JSON.stringify({ at: now, class: cls, text }) + '\n'); return 'logged'; }
  await db.monitorEnqueue(cls, text, now);
  return 'queued';
}
/** Sends the monitoring lane to the OWNER chat only (≥ 1 s apart; 429 → retry_after; 5 attempts). */
export async function drainMonitor(db: AppStore, transport: Transport, ownerChatId: string, clock: () => number, sleep: (ms: number) => Promise<void>): Promise<number> {
  let sent = 0, last = -Infinity;
  for (;;) {
    const r = await db.monitorDue(clock());
    if (!r) return sent;
    const wait = last + 1000 - clock(); if (wait > 0) await sleep(wait);
    const res = await transport.send(ownerChatId, r.text); last = clock();
    if (res.ok) { await db.monitorMark(r.id, { status: 'sent', attempts: r.attempts + 1, sent_at: last }); sent++; continue; }
    const att = r.attempts + 1, ra = res.status === 429 ? Math.max(1, res.retryAfterSec ?? 1) * 1000 : Math.min(60_000, 1000 * 2 ** (att - 1));
    await db.monitorMark(r.id, { status: att >= 5 ? 'failed' : 'queued', attempts: att, next_at: last + ra });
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
export async function latencyBreaches(alertRows: any[], db: AppStore | null, from: number, thresholdMs: number): Promise<string | null> {
  const own = alertRows.filter((r) => (r.status === 'sent' || r.status === 'dry_run') && r.sentAt >= from && r.latencyMs > thresholdMs).map((r) => r.latencyMs as number);
  const users = db ? await db.sentAlertLatenciesOver(from, thresholdMs) : [];
  const all = [...own, ...users];
  return all.length ? `${all.length} ارسال با تأخیر بیش از ${Math.round(thresholdMs / 1000)} ثانیه (بیشینه ${Math.round(Math.max(...all) / 1000)} ثانیه)` : null;
}
