/** Telegram RECEIVE path (DECISIONS.md A21; replaces the A19 owner-only guard) — not deployed, no token anywhere in the repo.
 *  Access roles, decided ONLY here (every receive path — long polling below, a webhook later — goes through `routeUpdate`):
 *    owner (env OWNER_CHAT_ID, optionally OWNER_USER_ID)  → 'admin'  (manages invites, sees aggregate health; also a normal user)
 *    invited (allowlisted id / redeemed code) and BETA_OPEN=1 → 'user'
 *    anyone else (or everyone but the owner while BETA_OPEN=0, the default — private one-week test) → polite «beta closed» reply,
 *      rate-limited (1 per user per 24 h, ≤ 30 per hour overall); nothing of the message is logged (time, update_id, reason only).
 *  Group/channel chats are ignored silently. OWNER_CHAT_ID unset/invalid ⇒ the long-polling handler refuses to start (throws).
 *  A40 (Worker): the owner may instead be registered in D1 by a one-time `/claim <code>` (worker/src/owner-claim.ts); the Worker builds its
 *  access config with `{ ownerOptional: true }` and, until an owner exists, `routeUpdate` answers NOBODY (reason 'no_owner'). */
import type { FetchLike } from './nobitex.js';
import { BETA_CLOSED_FA } from './privacy.js';

export interface TgUser { id?: number | string; [k: string]: unknown }
export interface TgMessage { chat?: { id?: number | string; type?: string }; from?: TgUser; text?: string; [k: string]: unknown }
export interface TgUpdate { update_id: number; message?: TgMessage; edited_message?: TgMessage;
  callback_query?: { id?: string; message?: TgMessage; from?: TgUser; data?: string }; [k: string]: unknown }
export type Role = 'admin' | 'user';
export type IgnoreReason = 'beta_closed' | 'no_user' | 'not_private' | 'beta_closed_rate_limited' | 'no_owner';
export interface IgnoredLog { at: number; update_id: number | null; reason: IgnoreReason }
export interface AccessStore { isAllowlisted(uid: string): boolean | Promise<boolean>; redeemCode(code: string, uid: string, now: number, cap?: number): boolean | Promise<boolean> }
/** betaCap (A28, env BETA_CAP, default 20): max invited users (redeemed codes) and max accepted non-owner users. */
export interface AccessCfg { ownerChatId: string; ownerUserId: string; betaOpen: boolean; betaCap: number }

const ID = /^-?\d{1,20}$/;
/** Chat id an update came from (message, edited message, or the message under a callback button). */
export function updateChatId(u: TgUpdate): string | null {
  const id = u?.message?.chat?.id ?? u?.edited_message?.chat?.id ?? u?.callback_query?.message?.chat?.id;
  return id === undefined || id === null ? null : String(id);
}
/** Telegram user id of the sender (message.from or callback_query.from). */
export function updateUserId(u: TgUpdate): string | null {
  const id = u?.callback_query?.from?.id ?? u?.message?.from?.id ?? u?.edited_message?.from?.id;
  return id === undefined || id === null || !ID.test(String(id)) ? null : String(id);
}
export const isPrivate = (u: TgUpdate) => { const m = u.message ?? u.edited_message ?? u.callback_query?.message, uid = updateUserId(u);
  return !!m?.chat && (m.chat.type === 'private' || (m.chat.type === undefined && String(m.chat.id) === uid)); };
export const updateText = (u: TgUpdate) => (u.message?.text ?? u.edited_message?.text ?? '').trim();

/** Throws when OWNER_CHAT_ID is missing / not numeric → the receive handler cannot start. BETA_OPEN: only '1' opens the closed beta.
 *  `ownerOptional` (A40, Worker only): a MISSING OWNER_CHAT_ID gives an owner-less config (ownerChatId = ownerUserId = '') instead of
 *  throwing; the owner then comes from D1 (`withOwner`). A present but invalid value still throws. */
export function accessFromEnv(env: Record<string, string | undefined>, opts: { ownerOptional?: boolean } = {}): AccessCfg {
  const raw = (env.OWNER_CHAT_ID ?? '').trim();
  if (!raw && opts.ownerOptional) {
    const cap0 = (env.BETA_CAP ?? '20').trim();
    if (!/^\d{1,6}$/.test(cap0)) throw new Error('BETA_CAP must be a non-negative integer');
    return { ownerChatId: '', ownerUserId: '', betaOpen: (env.BETA_OPEN ?? '0').trim() === '1', betaCap: Number(cap0) };
  }
  if (!ID.test(raw)) throw new Error('OWNER_CHAT_ID is not set (or not a numeric chat id) — Telegram receive handler refuses to start');
  const ou = (env.OWNER_USER_ID ?? '').trim();
  if (ou && !ID.test(ou)) throw new Error('OWNER_USER_ID must be a numeric Telegram user id');
  const cap = (env.BETA_CAP ?? '20').trim();
  if (!/^\d{1,6}$/.test(cap)) throw new Error('BETA_CAP must be a non-negative integer');
  return { ownerChatId: raw, ownerUserId: ou || raw, betaOpen: (env.BETA_OPEN ?? '0').trim() === '1', betaCap: Number(cap) };
}
export const isOwner = (a: AccessCfg, uid: string | null) => uid !== null && a.ownerUserId !== '' && uid === a.ownerUserId;
/** True when the config has an owner (env or D1). */
export const hasOwner = (a: AccessCfg) => ID.test(a.ownerChatId) && ID.test(a.ownerUserId);
/** Same config with the owner set (A40: owner registered in D1). */
export const withOwner = (a: AccessCfg, chatId: string, userId: string): AccessCfg => ({ ...a, ownerChatId: chatId, ownerUserId: userId || chatId });

/** Role for an update, or why it is not served. A valid `/start <code>` redeems a single-use invite (only while BETA_OPEN=1). */
export async function classify(a: AccessCfg, store: AccessStore, u: TgUpdate, now: number): Promise<{ role: Role; uid: string } | { role: null; reason: 'beta_closed' | 'no_user' | 'not_private'; uid: string | null }> {
  const uid = updateUserId(u);
  if (uid === null) return { role: null, reason: 'no_user', uid };
  if (!isPrivate(u)) return { role: null, reason: 'not_private', uid };
  if (isOwner(a, uid)) return { role: 'admin', uid };
  if (!a.betaOpen) return { role: null, reason: 'beta_closed', uid };
  if (await store.isAllowlisted(uid)) return { role: 'user', uid };
  const m = /^\/start(?:@\w+)?\s+([A-Za-z0-9_-]{4,64})$/.exec(updateText(u));
  if (m && await store.redeemCode(m[1], uid, now, a.betaCap)) return { role: 'user', uid };
  return { role: null, reason: 'beta_closed', uid };
}

/** «Beta closed» reply limiter: at most one reply per user per `perUserMs`, and `globalMax` per `globalWindowMs`. In memory only; keys are
 *  never written anywhere. */
export class BetaReplyLimiter {
  private last = new Map<string, number>(); private recent: number[] = [];
  constructor(private perUserMs = 86_400_000, private globalMax = 30, private globalWindowMs = 3_600_000) {}
  allow(uid: string, now: number): boolean {
    this.recent = this.recent.filter((t) => now - t < this.globalWindowMs);
    const l = this.last.get(uid);
    if ((l !== undefined && now - l < this.perUserMs) || this.recent.length >= this.globalMax) return false;
    this.last.set(uid, now); this.recent.push(now);
    if (this.last.size > 10_000) for (const [k, t] of this.last) if (now - t >= this.perUserMs) this.last.delete(k);
    return true;
  }
}

export interface RouteDeps {
  access: AccessCfg; store: AccessStore; limiter: BetaReplyLimiter;
  handle: (role: Role, uid: string, u: TgUpdate) => Promise<void> | void;
  /** direct reply for the beta-closed text (no queue row is created for non-users) */
  replyBetaClosed: (chatId: string, text: string) => Promise<void> | void;
  logIgnored: (r: IgnoredLog) => void; now?: () => number;
}
/** The single routing point for every received update. */
export async function routeUpdate(d: RouteDeps, u: TgUpdate): Promise<Role | 'ignored' | 'beta_closed'> {
  const now = (d.now ?? Date.now)(), upd = typeof u?.update_id === 'number' ? u.update_id : null;
  if (!hasOwner(d.access)) { d.logIgnored({ at: now, update_id: upd, reason: 'no_owner' }); return 'ignored'; }   // A40: silent to everyone
  const c = await classify(d.access, d.store, u, now);
  if (c.role) { await d.handle(c.role, c.uid, u); return c.role; }
  if (c.reason !== 'beta_closed') { d.logIgnored({ at: now, update_id: upd, reason: c.reason }); return 'ignored'; }
  const chat = updateChatId(u);
  if (chat && d.limiter.allow(c.uid!, now)) { await d.replyBetaClosed(chat, BETA_CLOSED_FA); d.logIgnored({ at: now, update_id: upd, reason: 'beta_closed' }); }
  else d.logIgnored({ at: now, update_id: upd, reason: 'beta_closed_rate_limited' });
  return 'beta_closed';
}

/** Long-polling stub (getUpdates). Access config is built FIRST, so a missing OWNER_CHAT_ID stops it before any network call.
 *  Token only from env TELEGRAM_BOT_TOKEN on the server; `maxPolls` bounds the loop (tests). */
export async function startLongPolling(o: { env: Record<string, string | undefined>; fetch: FetchLike; store: AccessStore;
  handle: RouteDeps['handle']; logIgnored: (r: IgnoredLog) => void; limiter?: BetaReplyLimiter; maxPolls?: number; timeoutSec?: number; now?: () => number }): Promise<{ polls: number; served: number; ignored: number }> {
  const access = accessFromEnv(o.env);
  const token = o.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN is not set — Telegram receive handler refuses to start');
  const api = (m: string, body: unknown) => o.fetch(`https://api.telegram.org/bot${token}/${m}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const d: RouteDeps = { access, store: o.store, limiter: o.limiter ?? new BetaReplyLimiter(), handle: o.handle, logIgnored: o.logIgnored, now: o.now,
    replyBetaClosed: async (chat, text) => { await api('sendMessage', { chat_id: chat, text }); } };
  let offset = 0, polls = 0, served = 0, ignored = 0;
  while (o.maxPolls === undefined || polls < o.maxPolls) {
    polls++;
    const res = await api('getUpdates', { offset, timeout: o.timeoutSec ?? 25, allowed_updates: ['message', 'callback_query'] });
    const j: any = await res.json().catch(() => ({}));
    for (const u of (j?.ok && Array.isArray(j.result) ? j.result : []) as TgUpdate[]) {
      offset = Math.max(offset, u.update_id + 1);
      const r = await routeUpdate(d, u);
      if (r === 'admin' || r === 'user') served++; else ignored++;
      if (u.callback_query?.id) await api('answerCallbackQuery', { callback_query_id: u.callback_query.id }).catch(() => undefined);
    }
  }
  return { polls, served, ignored };
}
