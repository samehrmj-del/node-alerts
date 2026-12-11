/**
 * Storage interface for the multi-user bot (DECISIONS.md A31). RUNTIME-AGNOSTIC: every method may be sync (SQLite, `AppDb` in
 * src/node/app-db.ts) or async (a Cloudflare D1/KV adapter later), so every consumer awaits. Atomicity that matters (single-use
 * invite redemption, /delete) is the adapter's job inside one method; consumers never open transactions or run raw SQL.
 */
import type { UserSettings } from './settings.js';
import type { JournalStore } from './journal-store.js';

type P<T> = T | Promise<T>;
export type SubStatus = 'pending' | 'active' | 'stopped' | 'blocked';
export interface Subscriber { userId: string; status: SubStatus; settings: UserSettings; acceptedAt: number | null; policyVersion: string | null; createdAt: number; updatedAt: number }
export type QueueKind = 'alert' | 'reply' | 'contact' | 'notice' | 'monitor';
export interface QueueRow { id: number; alert_key: string; user_id: string; kind: string; priority: number; text: string; buttons: string | null; event_at: number;
  created_at: number; status: string; attempts: number; next_at: number; sent_at: number | null; last_error: string | null }
export interface EnqueueIn { alertKey: string; userId: string; text: string; eventAt: number; kind?: QueueKind; buttons?: unknown; now: number }
export interface MonitorStateRow { class: string; last_emit_at: number; suppressed: number; last_detail: string | null }
export interface MonitorRow { id: number; class: string; text: string; created_at: number; status: string; attempts: number; next_at: number; sent_at: number | null }

export interface AppStore {
  readonly journal: JournalStore;
  // subscribers
  subscriber(uid: string): P<Subscriber | null>;
  ensureSubscriber(uid: string, now: number): P<Subscriber>;
  accept(uid: string, policyVersion: string, now: number): P<Subscriber>;
  setStatus(uid: string, status: SubStatus, now: number): P<boolean>;
  setSettings(uid: string, s: UserSettings, now: number): P<boolean>;
  activeSubscribers(): P<Subscriber[]>;
  acceptedCount(excludeUserId?: string): P<number>;
  // invites
  isAllowlisted(uid: string): P<boolean>;
  allow(uid: string, now: number, source?: 'admin' | 'code'): P<boolean>;
  createCode(now: number): P<string>;
  redeemCode(code: string, uid: string, now: number, cap?: number): P<boolean>;
  revoke(x: string, now: number): P<'code' | 'user' | null>;
  listInvites(): P<{ users: { userId: string; addedAt: number; source: string }[]; codes: any[] }>;
  // confirmations
  setPending(uid: string, action: string, now: number, ttlMs?: number): P<string>;
  takePending(uid: string, action: string, nonce: string, now: number): P<boolean>;
  // user send queue
  enqueue(x: EnqueueIn): P<boolean>;
  alertsQueuedSince(uid: string, from: number): P<number>;
  dueRows(now: number, limit?: number, holdAlerts?: boolean): P<QueueRow[]>;
  nextDueAt(holdAlerts?: boolean): P<number | null>;
  update(id: number, f: Partial<Pick<QueueRow, 'status' | 'attempts' | 'next_at' | 'sent_at' | 'last_error' | 'text'>>): P<void>;
  blockUserQueue(uid: string): P<number>;
  recipientsOf(alertKey: string): P<string[]>;
  log(r: { queueId: number; userId: string; kind: string; at: number; outcome: string; http?: number | null; latencyMs?: number | null }): P<void>;
  pruneLog(now: number, keepMs?: number): P<number>;
  sentAlertLatenciesOver(from: number, thresholdMs: number): P<number[]>;
  fanoutDone(key: string): P<boolean>;
  markFanout(key: string, at: number, n: number): P<void>;
  // flags
  flag(key: string): P<string | null>;
  setFlag(key: string, value: string | null, now: number): P<void>;
  halted(): P<boolean>;
  // owner monitoring lane
  monitorState(cls: string): P<MonitorStateRow | null>;
  monitorSuppress(cls: string): P<void>;
  monitorEmit(cls: string, now: number, detail: string): P<void>;
  monitorEnqueue(cls: string, text: string, now: number): P<void>;
  monitorDue(now: number): P<MonitorRow | null>;
  monitorMark(id: number, f: { status: string; attempts: number; next_at?: number; sent_at?: number | null }): P<void>;
  // /delete + aggregate metrics
  deleteUser(uid: string): P<Record<string, number>>;
  stats(from: number, to: number): P<any>;
}
