/**
 * Fan-out of alert events to subscribers (DECISIONS.md A22) — NODE-ONLY.
 * The node/zone computation runs ONCE per symbol per 15m candle in the existing runner (unchanged, A5); its events are logged in
 * data/alerts/alerts.jsonl. Fan-out reads those events, builds at most two message variants per event (with / without the Toman line),
 * and queues one row per eligible subscriber: active + accepted, symbol on, event group on, not in quiet hours (Tehran), and under the
 * locked per-user daily cap (cfg.alerts.daily_cap, per UTC day). Idempotent: UNIQUE(alert_key, user_id) + fanout_done cursor.
 * Events older than the locked max_alert_age_min are never fanned out.
 */
import type { AppStore } from '../alert/store.js';
import type { AlertEvent } from '../alert/engine.js';
import { wantsEvent, type FilterReason } from '../alert/settings.js';
import { bannedHits, DISCLAIMER } from '../alert/format.js';
import { POLICY_VERSION } from '../alert/privacy.js';

export interface LoggedEvent { ev: AlertEvent; message?: string | null }
export interface FanoutOpts {
  db: AppStore; events: LoggedEvent[]; now: number; dailyCap: number; maxAgeMin: number;
  /** message for an event without a stored message (e.g. owner-cap suppressed) — must not fetch anything (no Toman line) */
  format: (ev: AlertEvent) => string;
  excludeUserIds?: string[];
  /** A45: inline keyboard under every alert (the mini-app web_app button) */
  buttons?: unknown;
  /** A27: stale-data guard tripped ⇒ nothing is fanned out (events stay un-done; they age out after max_alert_age_min) */
  stale?: boolean;
}
export interface FanoutSummary { held?: 'halt' | 'stale'; events: number; skippedDone: number; skippedStale: number; queued: number; filtered: Record<FilterReason | 'daily_cap' | 'excluded' | 'banned_text' | 'policy_outdated', number> }
/** Log statuses whose event was a real, timely event (owner-channel delivery or owner cap) → eligible for fan-out. */
export const FANOUT_STATUSES = new Set(['dry_run', 'sent', 'ingested', 'suppressed_cap', 'send_failed']);
export const withoutToman = (msg: string) => msg.split('\n').filter((l) => !l.startsWith('💱')).join('\n');

export function eventsFromLog(rows: any[]): LoggedEvent[] {
  const seen = new Set<string>(), out: LoggedEvent[] = [];
  for (const r of rows) if (r.kind === 'event' && r.event && FANOUT_STATUSES.has(r.status) && !seen.has(r.key)) { seen.add(r.key); out.push({ ev: r.event, message: r.message ?? null }); }
  return out;
}

export async function fanout(o: FanoutOpts): Promise<FanoutSummary> {
  const S: FanoutSummary = { events: 0, skippedDone: 0, skippedStale: 0, queued: 0, filtered: { symbol_off: 0, event_off: 0, quiet_hours: 0, daily_cap: 0, excluded: 0, banned_text: 0, policy_outdated: 0 } };
  if (await o.db.halted()) return { ...S, held: 'halt' };                       // A26 owner kill switch
  if (o.stale) return { ...S, held: 'stale' };                            // A27 stale-data guard
  const subs = await o.db.activeSubscribers(), dayStart = Math.floor(o.now / 86_400_000) * 86_400_000, excl = new Set(o.excludeUserIds ?? []);
  for (const { ev, message } of [...o.events].sort((a, b) => a.ev.asOf - b.ev.asOf || a.ev.key.localeCompare(b.ev.key))) {
    if (await o.db.fanoutDone(ev.key)) { S.skippedDone++; continue; }
    if (o.now - ev.asOf > o.maxAgeMin * 60_000) { await o.db.markFanout(ev.key, o.now, 0); S.skippedStale++; continue; }
    S.events++;
    const full = message ?? o.format(ev), plain = withoutToman(full);         // computed once per event, shared by every recipient
    let n = 0;
    // no transaction needed: UNIQUE(alert_key, user_id) makes a re-run after a crash harmless; done-mark comes last
    {
      for (const s of subs) {
        if (excl.has(s.userId)) { S.filtered.excluded++; continue; }
        if (s.policyVersion !== POLICY_VERSION) { S.filtered.policy_outdated++; continue; }   // A37: a new privacy version needs re-acceptance first
        const w = wantsEvent(s.settings, ev, o.now);
        if (!w.ok) { S.filtered[w.reason]++; continue; }
        if ((await o.db.alertsQueuedSince(s.userId, dayStart)) >= o.dailyCap) { S.filtered.daily_cap++; continue; }
        const text = s.settings.toman ? full : plain;
        if (bannedHits(text).length || !text.endsWith(DISCLAIMER)) { S.filtered.banned_text++; continue; }
        if (await o.db.enqueue({ alertKey: ev.key, userId: s.userId, text, eventAt: ev.asOf, now: o.now, ...(o.buttons ? { buttons: o.buttons } : {}) })) { n++; S.queued++; }
      }
      await o.db.markFanout(ev.key, o.now, n);
    }
  }
  return S;
}
