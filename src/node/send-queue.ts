/**
 * Persistent Telegram send queue worker (DECISIONS.md A22) — NODE-ONLY. Rows live in the app DB (send_queue), so a crash or restart
 * loses nothing and a row is sent at most once per (alert_key, user_id).
 * Limits: ≤ 1 message/s per chat, ≤ 25 messages/s overall (sliding 1 s window), HTTP 429 → wait `retry_after` (that row AND all sending),
 * other transient errors → exponential backoff (1 s … 60 s, max 5 attempts → failed), 403 (bot blocked / user deactivated) → row
 * 'blocked' + subscriber deactivated, other 4xx → failed. Alerts older than 30 min (from candle close) are dropped, never sent late.
 * Alerts for a user who is no longer active (/stop, revoked, deleted) are not sent. Every outcome is logged in send_log (no text).
 * Clock and sleep are injected → tests run on a fake clock.
 */
import type { AppStore, QueueRow } from '../alert/store.js';
import type { FetchLike } from '../alert/nobitex.js';

export interface TransportResult { ok: boolean; status: number; retryAfterSec?: number; description?: string }
export interface Transport { readonly mode: 'dry_run' | 'telegram'; send(chatId: string, text: string, buttons?: unknown, kind?: string): Promise<TransportResult> }
export interface DrainOpts {
  db: AppStore; transport: Transport; clock: () => number; sleep: (ms: number) => Promise<void>;
  perChatMs?: number; globalPerSec?: number; maxAgeMs?: number; maxAttempts?: number; backoffBaseMs?: number; backoffMaxMs?: number;
  /** stop after this much (clock) time even if rows remain queued for later (default: until nothing is queued) */
  maxRunMs?: number;
  /** A26/A27: kill switch or stale-data guard active ⇒ alert rows are held (not sent); replies/notices still go */
  holdAlerts?: boolean;
}
export interface DrainSummary { sent: number; dropped_stale: number; failed: number; blocked: number; retries429: number; retriesError: number; unsubscribed: number }

export class DryRunTransport implements Transport {
  readonly mode = 'dry_run' as const; readonly sent: { chatId: string; text: string }[] = [];
  async send(chatId: string, text: string) { this.sent.push({ chatId, text }); return { ok: true, status: 200 }; }
}
export class TelegramTransport implements Transport {
  readonly mode = 'telegram' as const;
  constructor(private token: string, private f: FetchLike = fetch as any, private timeoutMs = 10_000) {}
  async send(chatId: string, text: string, buttons?: unknown): Promise<TransportResult> {
    try {
      const res = await this.f(`https://api.telegram.org/bot${this.token}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true, ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}) }),
        signal: AbortSignal.timeout(this.timeoutMs) });
      const j: any = await res.json().catch(() => ({}));
      if (res.ok && j.ok) return { ok: true, status: 200 };
      return { ok: false, status: res.status || j.error_code || 0, retryAfterSec: j.parameters?.retry_after, description: String(j.description ?? '').slice(0, 120) };
    } catch { return { ok: false, status: 0, description: 'network' }; }   // never echo the token
  }
}

export async function drainQueue(o: DrainOpts): Promise<DrainSummary> {
  const perChat = o.perChatMs ?? 1000, gMax = o.globalPerSec ?? 25, maxAge = o.maxAgeMs ?? 30 * 60_000, maxAtt = o.maxAttempts ?? 5;
  const bBase = o.backoffBaseMs ?? 1000, bMax = o.backoffMaxMs ?? 60_000, t0 = o.clock();
  const S: DrainSummary = { sent: 0, dropped_stale: 0, failed: 0, blocked: 0, retries429: 0, retriesError: 0, unsubscribed: 0 };
  const lastChat = new Map<string, number>(), blockedNow = new Set<string>(); let window: number[] = []; let pauseUntil = 0;
  const db = o.db;
  for (;;) {
    let now = o.clock();
    if (o.maxRunMs !== undefined && now - t0 >= o.maxRunMs) break;
    if (now < pauseUntil) { await o.sleep(pauseUntil - now); continue; }
    const due = await db.dueRows(now, 200, !!o.holdAlerts);
    if (!due.length) {
      const nx = await db.nextDueAt(!!o.holdAlerts); if (nx === null) break;
      const wait = Math.max(1, nx - now);
      if (o.maxRunMs !== undefined && now + wait - t0 > o.maxRunMs) break;
      await o.sleep(wait); continue;
    }
    let progressed = false, earliest = Infinity;
    for (const r of due) {
      now = o.clock();
      if (now < pauseUntil) break;
      if (blockedNow.has(r.user_id)) continue;                         // already marked blocked in this batch
      if (r.kind === 'alert') {
        if (now - r.event_at > maxAge) { await finish(r, 'dropped_stale', now, null, 'stale'); S.dropped_stale++; progressed = true; continue; }
        const sub = await db.subscriber(r.user_id);
        if (!sub || sub.status !== 'active') { await db.update(r.id, { status: 'failed', last_error: 'unsubscribed' }); S.unsubscribed++; progressed = true; continue; }
      }
      const lc = lastChat.get(r.user_id);
      if (lc !== undefined && now - lc < perChat) { earliest = Math.min(earliest, lc + perChat); continue; }
      window = window.filter((t) => now - t < 1000);
      if (window.length >= gMax) { earliest = Math.min(earliest, window[0] + 1000); break; }
      const res = await o.transport.send(r.user_id, r.text, r.buttons ? JSON.parse(r.buttons) : undefined, r.kind);
      const at = o.clock(); lastChat.set(r.user_id, at); window.push(at); progressed = true;
      if (res.ok) {
        await db.update(r.id, { status: 'sent', sent_at: at, attempts: r.attempts + 1, last_error: null, ...(r.kind === 'contact' ? { text: '' } : {}) });
        await db.log({ queueId: r.id, userId: r.user_id, kind: r.kind, at, outcome: 'sent', http: res.status, latencyMs: at - r.event_at }); S.sent++;
      } else if (res.status === 429) {
        const ra = Math.max(1, Number(res.retryAfterSec ?? 1)) * 1000;
        await db.update(r.id, { attempts: r.attempts + 1, next_at: at + ra, last_error: 'HTTP 429' });
        await db.log({ queueId: r.id, userId: r.user_id, kind: r.kind, at, outcome: 'retry_429', http: 429 }); S.retries429++;
        pauseUntil = at + ra; break;                                   // honour retry_after for every send
      } else if (res.status === 403) {
        await db.update(r.id, { status: 'blocked', attempts: r.attempts + 1, last_error: 'HTTP 403' });
        await db.blockUserQueue(r.user_id);
        await db.setStatus(r.user_id, 'blocked', at); blockedNow.add(r.user_id);                         // auto-deactivate; /start reactivates
        await db.log({ queueId: r.id, userId: r.user_id, kind: r.kind, at, outcome: 'blocked', http: 403 }); S.blocked++;
      } else if (res.status >= 400 && res.status < 500) {
        await finish(r, 'failed', at, res.status, `HTTP ${res.status}`); S.failed++;
      } else {
        const att = r.attempts + 1;
        if (att >= maxAtt) { await finish(r, 'failed', at, res.status || null, `HTTP ${res.status || 'network'} ×${att}`); S.failed++; }
        else { await db.update(r.id, { attempts: att, next_at: at + Math.min(bMax, bBase * 2 ** (att - 1)), last_error: `HTTP ${res.status || 'network'}` });
          await db.log({ queueId: r.id, userId: r.user_id, kind: r.kind, at, outcome: 'retry_error', http: res.status || null }); S.retriesError++; }
      }
    }
    if (!progressed) { const n = o.clock(); await o.sleep(Math.max(1, (Number.isFinite(earliest) ? earliest : n + 1) - n)); }
  }
  await db.pruneLog(o.clock());
  return S;

  async function finish(r: QueueRow, status: 'failed' | 'dropped_stale', at: number, http: number | null, err: string) {
    await db.update(r.id, { status, attempts: status === 'failed' ? r.attempts + 1 : r.attempts, last_error: err });
    await db.log({ queueId: r.id, userId: r.user_id, kind: r.kind, at, outcome: status, http });
  }
}
