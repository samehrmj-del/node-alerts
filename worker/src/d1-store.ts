/**
 * Cloudflare D1 adapter of the AppStore interface (DECISIONS.md A31, A33). Same tables and semantics as the SQLite `AppDb`
 * (src/node/app-db.ts; schema worker/schema.sql = sql/app.sql + sql/journal.sql + worker tables). Atomic operations use ONE D1 batch
 * (an implicit transaction): invite redemption with the beta cap, /delete. Tested against an in-memory SQLite fake of the D1 API
 * (tests/helpers/fake-d1.ts) with the same behavioural tests as AppDb.
 * Also holds the worker-only, USER-FREE tables: gha_runs (run log + billed minutes) and market_events (ingested runner events).
 */
import type { D1Database, D1PreparedStatement } from './d1.js';
import type { AppStore, SubStatus, Subscriber, QueueRow, EnqueueIn, MonitorStateRow, MonitorRow } from '../../src/alert/store.js';
import type { JournalStore } from '../../src/alert/journal-store.js';
import type { JournalTrade } from '../../src/alert/journal.js';
import { defaultSettings, normalizeSettings, type UserSettings } from '../../src/alert/settings.js';
import type { IngestPayload } from '../../src/alert/ingest-payload.js';
import { billedMinutes, runBilledMs } from '../../src/alert/ingest-payload.js';

/** Tables (and column) holding a user id — every one is cleared by deleteUser (same list as AppDb USER_TABLES). */
export const D1_USER_TABLES: [string, string][] = [['subscribers', 'user_id'], ['allowlist', 'user_id'], ['send_queue', 'user_id'], ['send_log', 'user_id'],
  ['pending_actions', 'user_id'], ['journal_trades', 'user_id'], ['invite_codes', 'used_by']];
const row2sub = (r: any): Subscriber => ({ userId: r.user_id, status: r.status, settings: normalizeSettings(JSON.parse(r.settings)), acceptedAt: r.accepted_at,
  policyVersion: r.policy_version, createdAt: r.created_at, updatedAt: r.updated_at });
const hexRand = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
const changes = (r: { meta: { changes?: number } }) => Number(r.meta?.changes ?? 0);
const BIG = 1e9;
export interface OwnerClaimRow { ownerChatId: string | null; ownerUserId: string | null; claimedAt: number | null; wrongAttempts: number; lockedAt: number | null; lockedReason: string | null }

export class D1Journal implements JournalStore {
  constructor(private db: D1Database, private clock: () => number = Date.now) {}
  private static t(r: any): JournalTrade { return { id: r.id, userId: r.user_id, symbol: r.symbol, side: r.side, entry: r.entry, exit: r.exit, size: r.size, fees: r.fees, sl: r.sl, reason: r.reason, openedAt: r.opened_at, closedAt: r.closed_at }; }
  async add(t: JournalTrade) {
    const r = await this.db.prepare(`INSERT INTO journal_trades(user_id,symbol,side,entry,exit,size,fees,sl,reason,opened_at,closed_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(t.userId, t.symbol, t.side, t.entry, t.exit, t.size, t.fees, t.sl, t.reason, t.openedAt, t.closedAt, this.clock()).run();
    return Number(r.meta.last_row_id);
  }
  async list(u: string, limit = 10) { return (await this.db.prepare(`SELECT * FROM journal_trades WHERE user_id=? ORDER BY closed_at DESC, id DESC LIMIT ?`).bind(u, limit).all()).results.map(D1Journal.t); }
  async all(u: string) { return (await this.db.prepare(`SELECT * FROM journal_trades WHERE user_id=? ORDER BY closed_at, id`).bind(u).all()).results.map(D1Journal.t); }
  async remove(u: string, id: number) { return changes(await this.db.prepare(`DELETE FROM journal_trades WHERE user_id=? AND id=?`).bind(u, id).run()) > 0; }
  async removeAll(u: string) { return changes(await this.db.prepare(`DELETE FROM journal_trades WHERE user_id=?`).bind(u).run()); }
}

export class D1Store implements AppStore {
  readonly journal: D1Journal;
  constructor(readonly db: D1Database, clock: () => number = Date.now) { this.journal = new D1Journal(db, clock); }
  private q(sql: string, ...a: unknown[]): D1PreparedStatement { return this.db.prepare(sql).bind(...a); }
  private async one<T = any>(sql: string, ...a: unknown[]): Promise<T | null> { return this.q(sql, ...a).first<T>(); }
  private async many<T = any>(sql: string, ...a: unknown[]): Promise<T[]> { return (await this.q(sql, ...a).all<T>()).results; }
  private async exec(sql: string, ...a: unknown[]) { return changes(await this.q(sql, ...a).run()); }

  // ── subscribers ────────────────────────────────────────────────
  async subscriber(uid: string) { const r = await this.one('SELECT * FROM subscribers WHERE user_id=?', uid); return r ? row2sub(r) : null; }
  async ensureSubscriber(uid: string, now: number) {
    await this.exec(`INSERT OR IGNORE INTO subscribers(user_id,status,settings,created_at,updated_at) VALUES (?,'pending',?,?,?)`, uid, JSON.stringify(defaultSettings()), now, now);
    return (await this.subscriber(uid))!;
  }
  async accept(uid: string, policyVersion: string, now: number) {
    await this.db.batch([this.q(`INSERT OR IGNORE INTO subscribers(user_id,status,settings,created_at,updated_at) VALUES (?,'pending',?,?,?)`, uid, JSON.stringify(defaultSettings()), now, now),
      this.q(`UPDATE subscribers SET status='active', accepted_at=?, policy_version=?, updated_at=? WHERE user_id=?`, now, policyVersion, now, uid)]);
    return (await this.subscriber(uid))!;
  }
  async setStatus(uid: string, status: SubStatus, now: number) { return (await this.exec('UPDATE subscribers SET status=?, updated_at=? WHERE user_id=?', status, now, uid)) > 0; }
  async setSettings(uid: string, s: UserSettings, now: number) { return (await this.exec('UPDATE subscribers SET settings=?, updated_at=? WHERE user_id=?', JSON.stringify(normalizeSettings(s)), now, uid)) > 0; }
  async activeSubscribers() { return (await this.many(`SELECT * FROM subscribers WHERE status='active' AND accepted_at IS NOT NULL ORDER BY user_id`)).map(row2sub); }
  async acceptedCount(excludeUserId?: string) { return Number((await this.one<any>(`SELECT COUNT(*) n FROM subscribers WHERE accepted_at IS NOT NULL AND user_id<>?`, excludeUserId ?? ''))!.n); }

  // ── closed-beta invites ────────────────────────────────────────
  async isAllowlisted(uid: string) { return !!(await this.one('SELECT 1 x FROM allowlist WHERE user_id=?', uid)); }
  async allow(uid: string, now: number, source: 'admin' | 'code' = 'admin') { return (await this.exec('INSERT OR IGNORE INTO allowlist(user_id,added_at,source) VALUES (?,?,?)', uid, now, source)) > 0; }
  async createCode(now: number) { const code = 'b' + hexRand(6); await this.exec('INSERT INTO invite_codes(code,created_at) VALUES (?,?)', code, now); return code; }
  /** Single use + beta cap in ONE batch (atomic): the code is consumed only if the user is already allowlisted or the allowlist is below cap. */
  async redeemCode(code: string, uid: string, now: number, cap = Infinity) {
    const c = Number.isFinite(cap) ? cap : BIG;
    const [u] = await this.db.batch([
      this.q(`UPDATE invite_codes SET used_by=?, used_at=? WHERE code=? AND used_by IS NULL AND revoked_at IS NULL
              AND (EXISTS (SELECT 1 FROM allowlist WHERE user_id=?) OR (SELECT COUNT(*) FROM allowlist) < ?)`, uid, now, code, uid, c),
      this.q(`INSERT OR IGNORE INTO allowlist(user_id,added_at,source) SELECT ?, ?, 'code' WHERE EXISTS (SELECT 1 FROM invite_codes WHERE code=? AND used_by=? AND used_at=?)`, uid, now, code, uid, now)]);
    return changes(u) > 0;
  }
  async revoke(x: string, now: number): Promise<'code' | 'user' | null> {
    if (await this.exec('UPDATE invite_codes SET revoked_at=? WHERE code=? AND revoked_at IS NULL', now, x)) return 'code';
    if (!(await this.exec('DELETE FROM allowlist WHERE user_id=?', x))) return null;
    await this.exec(`UPDATE subscribers SET status='stopped', updated_at=? WHERE user_id=? AND status='active'`, now, x);
    return 'user';
  }
  async listInvites() {
    return { users: await this.many<{ userId: string; addedAt: number; source: string }>('SELECT user_id AS userId, added_at AS addedAt, source FROM allowlist ORDER BY added_at'),
      codes: (await this.many('SELECT code, created_at AS createdAt, used_at AS usedAt, revoked_at AS revokedAt, used_by IS NOT NULL AS used FROM invite_codes ORDER BY created_at')).map((c: any) => ({ ...c, used: !!c.used })) };
  }
  // ── pending confirmations ──────────────────────────────────────
  async setPending(uid: string, action: string, now: number, ttlMs = 5 * 60_000) {
    const nonce = hexRand(4); await this.exec('INSERT OR REPLACE INTO pending_actions(user_id,action,nonce,expires_at) VALUES (?,?,?,?)', uid, action, nonce, now + ttlMs); return nonce;
  }
  async takePending(uid: string, action: string, nonce: string, now: number) {
    const r: any = await this.one('SELECT * FROM pending_actions WHERE user_id=? AND action=?', uid, action);
    await this.exec('DELETE FROM pending_actions WHERE user_id=? AND action=?', uid, action);
    return !!r && r.nonce === nonce && r.expires_at >= now;
  }
  // ── send queue ─────────────────────────────────────────────────
  async enqueue(x: EnqueueIn) {
    const kind = x.kind ?? 'alert';
    return (await this.exec(`INSERT OR IGNORE INTO send_queue(alert_key,user_id,kind,priority,text,buttons,event_at,created_at,next_at) VALUES (?,?,?,?,?,?,?,?,?)`,
      x.alertKey, x.userId, kind, kind === 'alert' ? 1 : 0, x.text, x.buttons ? JSON.stringify(x.buttons) : null, x.eventAt, x.now, x.now)) > 0;
  }
  async alertsQueuedSince(uid: string, from: number) { return Number((await this.one<any>(`SELECT COUNT(*) n FROM send_queue WHERE user_id=? AND kind='alert' AND created_at>=? AND status IN ('queued','sent')`, uid, from))!.n); }
  async dueRows(now: number, limit = 200, holdAlerts = false) {
    return this.many<QueueRow>(`SELECT * FROM send_queue WHERE status='queued' AND next_at<=? ${holdAlerts ? "AND kind<>'alert'" : ''} ORDER BY priority, next_at, id LIMIT ?`, now, limit);
  }
  async nextDueAt(holdAlerts = false) { const r: any = await this.one(`SELECT MIN(next_at) t FROM send_queue WHERE status='queued' ${holdAlerts ? "AND kind<>'alert'" : ''}`); return r?.t ?? null; }
  async update(id: number, f: Partial<Pick<QueueRow, 'status' | 'attempts' | 'next_at' | 'sent_at' | 'last_error' | 'text'>>) {
    const k = Object.keys(f).filter((x) => ['status', 'attempts', 'next_at', 'sent_at', 'last_error', 'text'].includes(x)); if (!k.length) return;
    await this.exec(`UPDATE send_queue SET ${k.map((x) => `${x}=?`).join(',')} WHERE id=?`, ...k.map((x) => (f as any)[x] ?? null), id);
  }
  async blockUserQueue(uid: string) { return this.exec(`UPDATE send_queue SET status='blocked', last_error='HTTP 403 (user)' WHERE user_id=? AND status='queued'`, uid); }
  async recipientsOf(alertKey: string) { return (await this.many<{ user_id: string }>('SELECT user_id FROM send_queue WHERE alert_key=? ORDER BY id', alertKey)).map((r) => r.user_id); }
  async log(r: { queueId: number; userId: string; kind: string; at: number; outcome: string; http?: number | null; latencyMs?: number | null }) {
    await this.exec('INSERT INTO send_log(queue_id,user_id,kind,at,outcome,http,latency_ms) VALUES (?,?,?,?,?,?,?)', r.queueId, r.userId, r.kind, r.at, r.outcome, r.http ?? null, r.latencyMs ?? null);
  }
  async pruneLog(now: number, keepMs = 90 * 86_400_000) { return this.exec('DELETE FROM send_log WHERE at<?', now - keepMs); }
  async sentAlertLatenciesOver(from: number, thr: number) { return (await this.many<any>(`SELECT latency_ms l FROM send_log WHERE outcome='sent' AND kind='alert' AND at>=? AND latency_ms>?`, from, thr)).map((r) => Number(r.l)); }
  async fanoutDone(key: string) { return !!(await this.one('SELECT 1 x FROM fanout_done WHERE alert_key=?', key)); }
  async markFanout(key: string, at: number, n: number) { await this.exec('INSERT OR IGNORE INTO fanout_done(alert_key,at,recipients) VALUES (?,?,?)', key, at, n); }
  // ── A40 owner registration (one row; never holds the claim code or its hash) ──
  async ownerClaim(): Promise<OwnerClaimRow | null> {
    const r: any = await this.one('SELECT * FROM owner_claim WHERE id=1');
    return r ? { ownerChatId: r.owner_chat_id ?? null, ownerUserId: r.owner_user_id ?? null, claimedAt: r.claimed_at ?? null, wrongAttempts: Number(r.wrong_attempts),
      lockedAt: r.locked_at ?? null, lockedReason: r.locked_reason ?? null } : null;
  }
  /** Registers the owner iff not yet claimed and not locked (one atomic statement ⇒ a race cannot register twice). */
  async claimOwner(chatId: string, userId: string, now: number): Promise<boolean> {
    return (await this.exec(`INSERT INTO owner_claim(id,owner_chat_id,owner_user_id,claimed_at,wrong_attempts,updated_at) VALUES (1,?,?,?,0,?)
      ON CONFLICT(id) DO UPDATE SET owner_chat_id=excluded.owner_chat_id, owner_user_id=excluded.owner_user_id, claimed_at=excluded.claimed_at, updated_at=excluded.updated_at
      WHERE owner_claim.owner_chat_id IS NULL AND owner_claim.locked_at IS NULL`, chatId, userId, now, now)) === 1;
  }
  /** One wrong attempt (only while unclaimed and unlocked); locks at `max` total. Returns the row after the update. */
  async claimWrong(now: number, max: number): Promise<OwnerClaimRow> {
    await this.exec(`INSERT INTO owner_claim(id,wrong_attempts,locked_at,locked_reason,updated_at) VALUES (1,1,CASE WHEN 1>=? THEN ? END,CASE WHEN 1>=? THEN 'too_many_wrong' END,?)
      ON CONFLICT(id) DO UPDATE SET wrong_attempts=owner_claim.wrong_attempts+1,
        locked_at=CASE WHEN owner_claim.wrong_attempts+1>=? THEN ? ELSE owner_claim.locked_at END,
        locked_reason=CASE WHEN owner_claim.wrong_attempts+1>=? THEN 'too_many_wrong' ELSE owner_claim.locked_reason END, updated_at=?
      WHERE owner_claim.owner_chat_id IS NULL AND owner_claim.locked_at IS NULL`, max, now, max, now, max, now, max, now);
    return (await this.ownerClaim())!;
  }
  /** Close claiming for good (unclaimed only), e.g. the correct code was posted in a group. */
  async claimLock(now: number, reason: string): Promise<boolean> {
    return (await this.exec(`INSERT INTO owner_claim(id,locked_at,locked_reason,updated_at) VALUES (1,?,?,?)
      ON CONFLICT(id) DO UPDATE SET locked_at=excluded.locked_at, locked_reason=excluded.locked_reason, updated_at=excluded.updated_at
      WHERE owner_claim.owner_chat_id IS NULL AND owner_claim.locked_at IS NULL`, now, reason, now)) === 1;
  }
  // ── flags ──────────────────────────────────────────────────────
  async flag(key: string) { const r: any = await this.one('SELECT value FROM flags WHERE key=?', key); return r ? (r.value as string) : null; }
  async setFlag(key: string, value: string | null, now: number) {
    if (value === null) await this.exec('DELETE FROM flags WHERE key=?', key);
    else await this.exec('INSERT INTO flags(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at', key, value, now);
  }
  async halted() { return (await this.flag('halt')) !== null; }
  // ── owner monitoring lane ──────────────────────────────────────
  async monitorState(cls: string) { return this.one<MonitorStateRow>('SELECT * FROM monitor_state WHERE class=?', cls); }
  async monitorSuppress(cls: string) { await this.exec('INSERT INTO monitor_state(class,last_emit_at,suppressed) VALUES (?,?,1) ON CONFLICT(class) DO UPDATE SET suppressed=suppressed+1', cls, -1e15); }
  async monitorEmit(cls: string, now: number, detail: string) { await this.exec('INSERT INTO monitor_state(class,last_emit_at,suppressed,last_detail) VALUES (?,?,0,?) ON CONFLICT(class) DO UPDATE SET last_emit_at=excluded.last_emit_at, suppressed=0, last_detail=excluded.last_detail', cls, now, detail); }
  async monitorEnqueue(cls: string, text: string, now: number) { await this.exec('INSERT INTO monitor_outbox(class,text,created_at,next_at) VALUES (?,?,?,?)', cls, text, now, now); }
  async monitorDue(now: number) { return this.one<MonitorRow>(`SELECT * FROM monitor_outbox WHERE status='queued' AND next_at<=? ORDER BY id LIMIT 1`, now); }
  async monitorMark(id: number, f: { status: string; attempts: number; next_at?: number; sent_at?: number | null }) {
    await this.exec(`UPDATE monitor_outbox SET status=?, attempts=?, next_at=COALESCE(?,next_at), sent_at=COALESCE(?,sent_at) WHERE id=?`, f.status, f.attempts, f.next_at ?? null, f.sent_at ?? null, id);
  }
  // ── /delete: one batch = one transaction ───────────────────────
  async deleteUser(uid: string) {
    const stmts = [...D1_USER_TABLES.map(([t, c]) => this.q(`DELETE FROM ${t} WHERE ${c}=?`, uid)), this.q(`DELETE FROM send_queue WHERE alert_key LIKE ?`, `contact:${uid}:%`)];
    const res = await this.db.batch(stmts), out: Record<string, number> = {};
    D1_USER_TABLES.forEach(([t], i) => { out[t] = changes(res[i]); }); out.contact_messages = changes(res[res.length - 1]);
    return out;
  }
  // ── aggregate metrics (no user ids) ────────────────────────────
  async stats(from: number, to: number) {
    const obj = (rows: any[], k: string) => Object.fromEntries(rows.map((r) => [r[k], Number(r.n)]));
    const byStatus = obj(await this.many(`SELECT status, COUNT(*) n FROM subscribers GROUP BY status`), 'status');
    const queue = obj(await this.many(`SELECT status, COUNT(*) n FROM send_queue WHERE created_at>=? AND created_at<? GROUP BY status`, from, to), 'status');
    const outcomes = obj(await this.many(`SELECT outcome, COUNT(*) n FROM send_log WHERE at>=? AND at<? GROUP BY outcome`, from, to), 'outcome');
    const lat = (await this.many<any>(`SELECT latency_ms l FROM send_log WHERE outcome='sent' AND kind='alert' AND at>=? AND at<? AND latency_ms IS NOT NULL ORDER BY latency_ms`, from, to)).map((r) => Number(r.l));
    const backlog = Number((await this.one<any>(`SELECT COUNT(*) n FROM send_queue WHERE status='queued'`))!.n);
    const inv = await this.listInvites();
    return { subscribers: byStatus, queue, outcomes, backlog, alertLatencyMs: lat,
      invites: { allowlisted: inv.users.length, codesOpen: inv.codes.filter((c: any) => !c.used && !c.revokedAt).length, codesUsed: inv.codes.filter((c: any) => c.used).length } };
  }

  // ── worker-only, user-free: runner runs + ingested market events (A33/A34) ──
  /** Idempotent: a run id / event key already stored is ignored. Returns whether the run was new and how many events were new. */
  async ingest(p: IngestPayload, now: number): Promise<{ newRun: boolean; newEvents: number }> {
    const r = p.run, billed = billedMinutes(runBilledMs(r));
    const stmts = [this.q(`INSERT OR IGNORE INTO gha_runs(run_id,gh_run_id,gh_run_attempt,started_at,finished_at,duration_ms,job_elapsed_ms,billed_minutes,status,events,errors,warnings,nobitex,last_ts,new_bars,ingested_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, r.runId, r.ghRunId, r.ghRunAttempt, r.startedAt, r.finishedAt, r.durationMs, r.jobElapsedMs, billed, r.status, r.events, r.errors, r.warnings ?? 0, r.nobitex ?? null,
      JSON.stringify(r.lastTs), JSON.stringify(r.newBars ?? {}), now),
      ...p.events.map((e) => this.q(`INSERT OR IGNORE INTO market_events(alert_key,run_id,as_of,status,message,event,ingested_at) VALUES (?,?,?,?,?,?,?)`, e.key, r.runId, e.asOf, e.status, e.message, JSON.stringify(e.ev), now))];
    const res = await this.db.batch(stmts);
    return { newRun: changes(res[0]) > 0, newEvents: res.slice(1).reduce((a, x) => a + changes(x), 0) };
  }
  async recentEvents(since: number) { return (await this.many<any>('SELECT * FROM market_events WHERE as_of>=? ORDER BY as_of, alert_key', since)).map((r) => ({ ev: JSON.parse(r.event), message: r.message as string | null })); }
  async pruneEvents(before: number) { return this.exec('DELETE FROM market_events WHERE as_of<?', before); }
  /** Latest completed ('ok') run by finish time. */
  async lastCompletedRun(): Promise<{ runId: number; finishedAt: number; ingestedAt: number; lastTs: Record<string, number | null> } | null> {
    const r: any = await this.one(`SELECT run_id, finished_at, ingested_at, last_ts FROM gha_runs WHERE status='ok' ORDER BY finished_at DESC LIMIT 1`);
    return r ? { runId: Number(r.run_id), finishedAt: Number(r.finished_at), ingestedAt: Number(r.ingested_at), lastTs: JSON.parse(r.last_ts) } : null;
  }
  async runsBetween(from: number, to: number) {
    return (await this.many<any>('SELECT * FROM gha_runs WHERE finished_at>=? AND finished_at<? ORDER BY finished_at', from, to)).map((r) => ({ runId: Number(r.run_id), ghRunId: r.gh_run_id,
      startedAt: Number(r.started_at), finishedAt: Number(r.finished_at), durationMs: Number(r.duration_ms), jobElapsedMs: r.job_elapsed_ms === null ? null : Number(r.job_elapsed_ms),
      billedMinutes: Number(r.billed_minutes), status: String(r.status), events: Number(r.events), errors: Number(r.errors), newBars: JSON.parse(r.new_bars ?? '{}'), lastTs: JSON.parse(r.last_ts) }));
  }
  /** beta-v3 inputs from the user tables, aggregated (no user ids leave this method). */
  async betaV3Inputs(from: number, to: number) {
    const sent = (await this.many<any>(`SELECT q.event_at asOf, l.latency_ms lat FROM send_log l JOIN send_queue q ON q.id=l.queue_id WHERE l.outcome='sent' AND l.kind='alert' AND l.at>=? AND l.at<? AND l.latency_ms IS NOT NULL`, from, to))
      .map((r) => ({ asOf: Number(r.asOf), latencyMs: Number(r.lat) }));
    const dup = Number((await this.one<any>(`SELECT COUNT(*) n FROM (SELECT queue_id FROM send_log WHERE outcome='sent' AND at>=? AND at<? GROUP BY queue_id HAVING COUNT(*)>1)`, from, to))!.n);
    const o = await this.many<any>(`SELECT outcome, COUNT(*) n FROM send_log WHERE at>=? AND at<? GROUP BY outcome`, from, to), oc = Object.fromEntries(o.map((r) => [r.outcome, Number(r.n)]));
    const texts = (await this.many<any>(`SELECT text FROM send_queue WHERE kind='alert' AND status='sent' AND sent_at>=? AND sent_at<?`, from, to)).map((r) => String(r.text));
    return { sent, duplicates: dup, sendOk: oc.sent ?? 0, sendFailedExcl403: oc.failed ?? 0, texts };
  }
}
