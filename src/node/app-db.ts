/**
 * Multi-user app database (DECISIONS.md A21–A25) — NODE-ONLY (better-sqlite3). One SQLite file holds subscribers, the closed-beta
 * invite list, the persistent send queue + send log, pending confirmations and the personal journal (same file, sql/journal.sql).
 * `deleteUser` removes every row keyed by a user id, in one transaction (A23, tested by scanning every column of every table).
 */
import Database from 'better-sqlite3';
import { readFileSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { ROOT } from './config.js';
import { SqliteJournal } from './journal-db.js';
import { defaultSettings, normalizeSettings, type UserSettings } from '../alert/settings.js';

import type { AppStore, SubStatus, Subscriber, QueueRow, EnqueueIn, MonitorStateRow, MonitorRow } from '../alert/store.js';
export type { SubStatus, Subscriber, QueueRow, EnqueueIn, QueueKind } from '../alert/store.js';
/** Tables (and the column) holding a user id — all are cleared by deleteUser. */
export const USER_TABLES: [string, string][] = [['subscribers', 'user_id'], ['allowlist', 'user_id'], ['send_queue', 'user_id'], ['send_log', 'user_id'],
  ['pending_actions', 'user_id'], ['journal_trades', 'user_id'], ['invite_codes', 'used_by']];
const row2sub = (r: any): Subscriber => ({ userId: r.user_id, status: r.status, settings: normalizeSettings(JSON.parse(r.settings)), acceptedAt: r.accepted_at,
  policyVersion: r.policy_version, createdAt: r.created_at, updatedAt: r.updated_at });

/** SQLite adapter of AppStore (A31). A Cloudflare D1/KV adapter implements the same interface. */
export class AppDb implements AppStore {
  readonly db: Database.Database; readonly journal: SqliteJournal;
  constructor(file: string) {
    const full = file === ':memory:' || path.isAbsolute(file) ? file : path.join(ROOT, file);
    if (full !== ':memory:') mkdirSync(path.dirname(full), { recursive: true });
    this.db = new Database(full);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(readFileSync(path.join(ROOT, 'sql/app.sql'), 'utf8'));
    this.journal = new SqliteJournal(this.db);
  }
  close() { this.db.close(); }

  // ── subscribers ────────────────────────────────────────────────
  subscriber(uid: string): Subscriber | null { const r = this.db.prepare('SELECT * FROM subscribers WHERE user_id=?').get(uid); return r ? row2sub(r) : null; }
  ensureSubscriber(uid: string, now: number): Subscriber {
    this.db.prepare(`INSERT OR IGNORE INTO subscribers(user_id,status,settings,created_at,updated_at) VALUES (?,'pending',?,?,?)`).run(uid, JSON.stringify(defaultSettings()), now, now);
    return this.subscriber(uid)!;
  }
  accept(uid: string, policyVersion: string, now: number): Subscriber {
    this.ensureSubscriber(uid, now);
    this.db.prepare(`UPDATE subscribers SET status='active', accepted_at=?, policy_version=?, updated_at=? WHERE user_id=?`).run(now, policyVersion, now, uid);
    return this.subscriber(uid)!;
  }
  setStatus(uid: string, status: SubStatus, now: number) { return this.db.prepare('UPDATE subscribers SET status=?, updated_at=? WHERE user_id=?').run(status, now, uid).changes > 0; }
  setSettings(uid: string, s: UserSettings, now: number) { return this.db.prepare('UPDATE subscribers SET settings=?, updated_at=? WHERE user_id=?').run(JSON.stringify(normalizeSettings(s)), now, uid).changes > 0; }
  activeSubscribers(): Subscriber[] { return this.db.prepare(`SELECT * FROM subscribers WHERE status='active' AND accepted_at IS NOT NULL ORDER BY user_id`).all().map(row2sub); }

  // ── closed-beta invites (A21) ──────────────────────────────────
  isAllowlisted(uid: string) { return !!this.db.prepare('SELECT 1 FROM allowlist WHERE user_id=?').get(uid); }
  allow(uid: string, now: number, source: 'admin' | 'code' = 'admin') { return this.db.prepare('INSERT OR IGNORE INTO allowlist(user_id,added_at,source) VALUES (?,?,?)').run(uid, now, source).changes > 0; }
  createCode(now: number): string {
    const code = 'b' + randomBytes(6).toString('hex');
    this.db.prepare('INSERT INTO invite_codes(code,created_at) VALUES (?,?)').run(code, now); return code;
  }
  /** Single use: a valid, unused, unrevoked code allowlists the user. */
  redeemCode(code: string, uid: string, now: number, cap = Infinity): boolean {
    return this.db.transaction(() => {
      if (!this.isAllowlisted(uid) && this.allowlistCount() >= cap) return false;   // A28: beta full → code stays unused
      const r = this.db.prepare(`UPDATE invite_codes SET used_by=?, used_at=? WHERE code=? AND used_by IS NULL AND revoked_at IS NULL`).run(uid, now, code);
      if (!r.changes) return false;
      this.allow(uid, now, 'code'); return true;
    })();
  }
  /** Revoke an unused code, or remove a user id from the allowlist (the user then gets the beta-closed reply; their data stays until /delete). */
  revoke(x: string, now: number): 'code' | 'user' | null {
    if (this.db.prepare('UPDATE invite_codes SET revoked_at=? WHERE code=? AND revoked_at IS NULL').run(now, x).changes) return 'code';
    if (this.db.prepare('DELETE FROM allowlist WHERE user_id=?').run(x).changes) {
      this.db.prepare(`UPDATE subscribers SET status='stopped', updated_at=? WHERE user_id=? AND status='active'`).run(now, x); return 'user';
    }
    return null;
  }
  listInvites() {
    return { users: this.db.prepare('SELECT user_id AS userId, added_at AS addedAt, source FROM allowlist ORDER BY added_at').all() as { userId: string; addedAt: number; source: string }[],
      codes: this.db.prepare('SELECT code, created_at AS createdAt, used_at AS usedAt, revoked_at AS revokedAt, used_by IS NOT NULL AS used FROM invite_codes ORDER BY created_at').all() as any[] };
  }

  // ── pending confirmations ──────────────────────────────────────
  setPending(uid: string, action: string, now: number, ttlMs = 5 * 60_000): string {
    const nonce = randomBytes(4).toString('hex');
    this.db.prepare('INSERT OR REPLACE INTO pending_actions(user_id,action,nonce,expires_at) VALUES (?,?,?,?)').run(uid, action, nonce, now + ttlMs); return nonce;
  }
  takePending(uid: string, action: string, nonce: string, now: number): boolean {
    const r: any = this.db.prepare('SELECT * FROM pending_actions WHERE user_id=? AND action=?').get(uid, action);
    this.db.prepare('DELETE FROM pending_actions WHERE user_id=? AND action=?').run(uid, action);
    return !!r && r.nonce === nonce && r.expires_at >= now;
  }

  // ── send queue (A22) ───────────────────────────────────────────
  /** INSERT OR IGNORE on UNIQUE(alert_key, user_id) ⇒ idempotent. Returns true when a new row was queued. */
  enqueue(x: EnqueueIn): boolean {
    const kind = x.kind ?? 'alert';
    return this.db.prepare(`INSERT OR IGNORE INTO send_queue(alert_key,user_id,kind,priority,text,buttons,event_at,created_at,next_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(x.alertKey, x.userId, kind, kind === 'alert' ? 1 : 0, x.text, x.buttons ? JSON.stringify(x.buttons) : null, x.eventAt, x.now, x.now).changes > 0;
  }
  /** Alerts already queued/sent to a user since `from` (per-user daily cap uses the locked cfg.alerts.daily_cap). */
  alertsQueuedSince(uid: string, from: number): number {
    return (this.db.prepare(`SELECT COUNT(*) n FROM send_queue WHERE user_id=? AND kind='alert' AND created_at>=? AND status IN ('queued','sent')`).get(uid, from) as any).n;
  }
  /** `holdAlerts` (kill switch / stale-data guard, A26/A27): alert rows stay queued and are not returned (they age out after 30 min). */
  dueRows(now: number, limit = 200, holdAlerts = false): QueueRow[] {
    return this.db.prepare(`SELECT * FROM send_queue WHERE status='queued' AND next_at<=? ${holdAlerts ? "AND kind<>'alert'" : ''} ORDER BY priority, next_at, id LIMIT ?`).all(now, limit) as QueueRow[];
  }
  nextDueAt(holdAlerts = false): number | null { const r: any = this.db.prepare(`SELECT MIN(next_at) t FROM send_queue WHERE status='queued' ${holdAlerts ? "AND kind<>'alert'" : ''}`).get(); return r?.t ?? null; }

  // ── global flags (A26–A29) ─────────────────────────────────────
  flag(key: string): string | null { const r: any = this.db.prepare('SELECT value FROM flags WHERE key=?').get(key); return r ? r.value : null; }
  setFlag(key: string, value: string | null, now: number) {
    if (value === null) this.db.prepare('DELETE FROM flags WHERE key=?').run(key);
    else this.db.prepare('INSERT INTO flags(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run(key, value, now);
  }
  halted(): boolean { return this.flag('halt') !== null; }
  /** A28: beta capacity = non-owner users who accepted (any status; deleted users free their seat). */
  acceptedCount(excludeUserId?: string): number {
    return (this.db.prepare(`SELECT COUNT(*) n FROM subscribers WHERE accepted_at IS NOT NULL AND user_id<>?`).get(excludeUserId ?? '') as any).n;
  }
  allowlistCount(excludeUserId?: string): number { return (this.db.prepare(`SELECT COUNT(*) n FROM allowlist WHERE user_id<>?`).get(excludeUserId ?? '') as any).n; }
  update(id: number, f: Partial<Pick<QueueRow, 'status' | 'attempts' | 'next_at' | 'sent_at' | 'last_error' | 'text'>>) {
    const k = Object.keys(f); if (!k.length) return;
    this.db.prepare(`UPDATE send_queue SET ${k.map((x) => `${x}=@${x}`).join(',')} WHERE id=@id`).run({ ...f, id });
  }
  log(r: { queueId: number; userId: string; kind: string; at: number; outcome: string; http?: number | null; latencyMs?: number | null }) {
    this.db.prepare('INSERT INTO send_log(queue_id,user_id,kind,at,outcome,http,latency_ms) VALUES (?,?,?,?,?,?,?)').run(r.queueId, r.userId, r.kind, r.at, r.outcome, r.http ?? null, r.latencyMs ?? null);
  }
  /** Retention (privacy-fa): send log rows older than `keepMs` (default 90 d) are deleted. */
  pruneLog(now: number, keepMs = 90 * 86_400_000) { return this.db.prepare('DELETE FROM send_log WHERE at<?').run(now - keepMs).changes; }
  blockUserQueue(uid: string) { return this.db.prepare(`UPDATE send_queue SET status='blocked', last_error='HTTP 403 (user)' WHERE user_id=? AND status='queued'`).run(uid).changes; }
  recipientsOf(alertKey: string) { return (this.db.prepare('SELECT user_id FROM send_queue WHERE alert_key=? ORDER BY id').all(alertKey) as { user_id: string }[]).map((r) => r.user_id); }
  sentAlertLatenciesOver(from: number, thr: number) { return (this.db.prepare(`SELECT latency_ms l FROM send_log WHERE outcome='sent' AND kind='alert' AND at>=? AND latency_ms>?`).all(from, thr) as any[]).map((r) => r.l as number); }
  // ── owner monitoring lane (A29) ────────────────────────────────
  monitorState(cls: string) { return (this.db.prepare('SELECT * FROM monitor_state WHERE class=?').get(cls) as MonitorStateRow | undefined) ?? null; }
  monitorSuppress(cls: string) { this.db.prepare('INSERT INTO monitor_state(class,last_emit_at,suppressed) VALUES (?,?,1) ON CONFLICT(class) DO UPDATE SET suppressed=suppressed+1').run(cls, -1e15); }
  monitorEmit(cls: string, now: number, detail: string) { this.db.prepare('INSERT INTO monitor_state(class,last_emit_at,suppressed,last_detail) VALUES (?,?,0,?) ON CONFLICT(class) DO UPDATE SET last_emit_at=excluded.last_emit_at, suppressed=0, last_detail=excluded.last_detail').run(cls, now, detail); }
  monitorEnqueue(cls: string, text: string, now: number) { this.db.prepare('INSERT INTO monitor_outbox(class,text,created_at,next_at) VALUES (?,?,?,?)').run(cls, text, now, now); }
  monitorDue(now: number) { return (this.db.prepare(`SELECT * FROM monitor_outbox WHERE status='queued' AND next_at<=? ORDER BY id LIMIT 1`).get(now) as MonitorRow | undefined) ?? null; }
  monitorMark(id: number, f: { status: string; attempts: number; next_at?: number; sent_at?: number | null }) {
    this.db.prepare(`UPDATE monitor_outbox SET status=@status, attempts=@attempts, next_at=COALESCE(@next_at,next_at), sent_at=COALESCE(@sent_at,sent_at) WHERE id=@id`).run({ next_at: null, sent_at: null, ...f, id });
  }
  fanoutDone(key: string) { return !!this.db.prepare('SELECT 1 FROM fanout_done WHERE alert_key=?').get(key); }
  markFanout(key: string, at: number, n: number) { this.db.prepare('INSERT OR IGNORE INTO fanout_done(alert_key,at,recipients) VALUES (?,?,?)').run(key, at, n); }

  // ── /delete (A23) ──────────────────────────────────────────────
  /** Removes every row keyed by this user id, plus contact messages they sent (key `contact:<uid>:…`). Returns rows removed per table. */
  deleteUser(uid: string): Record<string, number> {
    return this.db.transaction(() => {
      const out: Record<string, number> = {};
      for (const [t, c] of USER_TABLES) out[t] = this.db.prepare(`DELETE FROM ${t} WHERE ${c}=?`).run(uid).changes;
      out.contact_messages = this.db.prepare(`DELETE FROM send_queue WHERE alert_key LIKE ?`).run(`contact:${uid}:%`).changes;
      return out;
    })();
  }

  // ── aggregate metrics (admin + report; no content, no per-user rows) ──
  stats(from: number, to: number) {
    const q = (sql: string, ...a: unknown[]) => this.db.prepare(sql).all(...a) as any[];
    const byStatus = Object.fromEntries(q(`SELECT status, COUNT(*) n FROM subscribers GROUP BY status`).map((r) => [r.status, r.n]));
    const queue = Object.fromEntries(q(`SELECT status, COUNT(*) n FROM send_queue WHERE created_at>=? AND created_at<? GROUP BY status`, from, to).map((r) => [r.status, r.n]));
    const outcomes = Object.fromEntries(q(`SELECT outcome, COUNT(*) n FROM send_log WHERE at>=? AND at<? GROUP BY outcome`, from, to).map((r) => [r.outcome, r.n]));
    const lat = q(`SELECT latency_ms l FROM send_log WHERE outcome='sent' AND kind='alert' AND at>=? AND at<? AND latency_ms IS NOT NULL ORDER BY latency_ms`, from, to).map((r) => r.l as number);
    const backlog = (this.db.prepare(`SELECT COUNT(*) n FROM send_queue WHERE status='queued'`).get() as any).n as number;
    const inv = this.listInvites();
    return { subscribers: byStatus, queue, outcomes, backlog, alertLatencyMs: lat,
      invites: { allowlisted: inv.users.length, codesOpen: inv.codes.filter((c: any) => !c.used && !c.revokedAt).length, codesUsed: inv.codes.filter((c: any) => c.used).length } };
  }
}
