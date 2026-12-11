/**
 * A40 — owner registration by a one-time claim code (owner request 2026-12-11 11:29 Tehran). Replaces the OWNER_CHAT_ID Worker secret.
 *   Worker secret OWNER_CLAIM_SHA256 = lowercase hex SHA-256 of the code (scripts/make-claim-code.mjs). The code itself is stored nowhere.
 *   `/claim <code>` in a PRIVATE chat, while no owner is registered and claiming is not locked:
 *     SHA-256(code) equals the secret (constant-time compare of the hex digests) ⇒ owner chat id + user id stored in D1 (`owner_claim`),
 *       claim consumed for good, ONE confirmation to the owner.
 *     otherwise ⇒ silent; the wrong-attempt counter goes up; at CLAIM_MAX_WRONG (5) wrong attempts in total claiming is locked for good.
 *   After consumption or lock every /claim is ignored silently (even with the right code). A /claim in a group is never accepted; when it
 *   carries the right code the code is considered leaked and claiming is locked. Reset = new OWNER_CLAIM_SHA256 + admin reset of the
 *   `owner_claim` row (docs/deploy-architecture-c.md).
 *   Never logged: the code, the hash, or the text of a /claim message (only outcome, update_id and the attempt count).
 * Owner resolution: env OWNER_CHAT_ID (override for local runs and tests) ⇒ else the D1 owner ⇒ else none (bot silent to everyone).
 */
import type { D1Store } from './d1-store.js';
import { isPrivate, updateChatId, updateUserId, type TgUpdate } from '../../src/alert/receive.js';

export const CLAIM_MAX_WRONG = 5;
export const CLAIM_OK_FA = '✅ مالک ربات ثبت شد. کد یک‌بار مصرف باطل شد و دیگر پذیرفته نمی‌شود. برای شروع /start را بفرستید.';
const ID = /^-?\d{1,20}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const CLAIM_RE = /^\/claim(?:@\w+)?(?:\s|$)/i;

export interface Owner { chatId: string; userId: string; source: 'env' | 'd1' }
export async function resolveOwner(env: { OWNER_CHAT_ID?: string; OWNER_USER_ID?: string }, store: D1Store): Promise<Owner | null> {
  const c = String(env.OWNER_CHAT_ID ?? '').trim();
  if (ID.test(c)) { const u = String(env.OWNER_USER_ID ?? '').trim(); return { chatId: c, userId: ID.test(u) ? u : c, source: 'env' }; }
  const r = await store.ownerClaim();
  return r?.ownerChatId && ID.test(r.ownerChatId) ? { chatId: r.ownerChatId, userId: r.ownerUserId && ID.test(r.ownerUserId) ? r.ownerUserId : r.ownerChatId, source: 'd1' } : null;
}

/** True for any message (new or edited) whose text starts with /claim — such updates never reach the bot handler. */
export const isClaimUpdate = (u: TgUpdate) => CLAIM_RE.test(String(u?.message?.text ?? u?.edited_message?.text ?? '').trim());

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
export async function sha256Hex(s: string): Promise<string> { return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))); }
/** Constant-time compare of two equal-length strings (length is public: always 64 hex chars here). */
export function ctEqual(a: string, b: string): boolean { if (a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; }

export type ClaimOutcome = 'claimed' | 'wrong' | 'locked_now' | 'ignored_consumed' | 'ignored_locked' | 'ignored_not_private' | 'ignored_edited' | 'ignored_unconfigured' | 'ignored_no_user';
/** Handles a /claim update. Sends at most ONE message (the confirmation). `log` receives outcome/update_id/attempts only. */
export async function handleClaim(u: TgUpdate, o: { store: D1Store; hashHex: string | undefined; now: number; send: (chat: string, text: string) => Promise<unknown>;
  log?: (x: Record<string, unknown>) => void }): Promise<ClaimOutcome> {
  const upd = typeof u?.update_id === 'number' ? u.update_id : null;
  const done = (claim: ClaimOutcome, extra: Record<string, unknown> = {}) => { o.log?.({ claim, update_id: upd, ...extra }); return claim; };
  if (!u.message) return done('ignored_edited');                                       // edited messages / callbacks never claim
  const row = await o.store.ownerClaim();
  if (row?.ownerChatId) return done('ignored_consumed');
  if (row?.lockedAt) return done('ignored_locked');
  const want = String(o.hashHex ?? '').trim().toLowerCase();
  if (!HEX64.test(want)) return done('ignored_unconfigured');                             // no valid secret ⇒ nothing counted, nothing sent
  const uid = updateUserId(u), chat = updateChatId(u);
  if (uid === null || chat === null || !ID.test(chat)) return done('ignored_no_user');
  const m = /^\/claim(?:@\w+)?\s+(\S{1,256})\s*$/i.exec(String(u.message.text ?? '').trim());
  const ok = m ? ctEqual(await sha256Hex(m[1]), want) : (ctEqual('0'.repeat(64), want), false);
  if (!isPrivate(u)) {                                                                    // groups: never accepted; right code there = leaked
    if (ok) { await o.store.claimLock(o.now, 'code_seen_in_group'); return done('ignored_not_private', { locked: true }); }
    return done('ignored_not_private');
  }
  if (ok) {
    if (!(await o.store.claimOwner(chat, uid, o.now))) return done('ignored_consumed');   // lost a race / locked meanwhile
    await o.send(chat, CLAIM_OK_FA);
    return done('claimed');
  }
  const after = await o.store.claimWrong(o.now, CLAIM_MAX_WRONG);
  return done(after.lockedAt ? 'locked_now' : 'wrong', { attempts: after.wrongAttempts });
}
