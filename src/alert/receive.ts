/** Telegram RECEIVE path (DECISIONS.md A19) — not deployed, no token used anywhere in the repo.
 *  Owner-only guard: the only accepted chat is the one in env OWNER_CHAT_ID. Every other update is SILENTLY ignored
 *  (no reply, no API call) and logged minimally: time, update_id and reason only — never text, names, usernames or chat ids.
 *  Any receive path (long polling below, a webhook later) must go through `makeOwnerGuard` + `routeUpdate`.
 *  OWNER_CHAT_ID unset/invalid ⇒ the handler refuses to start (throws). */
import type { FetchLike } from './nobitex.js';

export interface TgUpdate { update_id: number; message?: { chat?: { id?: number | string; type?: string }; text?: string; [k: string]: unknown };
  edited_message?: TgUpdate['message']; callback_query?: { message?: TgUpdate['message']; from?: { id?: number }; data?: string }; [k: string]: unknown }
export interface IgnoredLog { at: number; update_id: number | null; reason: 'not_owner' | 'no_chat' }
export interface OwnerGuard { readonly ownerChatId: string; allows(u: TgUpdate): boolean }

/** Chat id an update came from (message, edited message, or the message under a callback button). */
export function updateChatId(u: TgUpdate): string | null {
  const id = u?.message?.chat?.id ?? u?.edited_message?.chat?.id ?? u?.callback_query?.message?.chat?.id;
  return id === undefined || id === null ? null : String(id);
}
/** Throws when OWNER_CHAT_ID is missing or not an integer chat id → the receive handler cannot start. */
export function makeOwnerGuard(env: Record<string, string | undefined>): OwnerGuard {
  const raw = (env.OWNER_CHAT_ID ?? '').trim();
  if (!/^-?\d{1,20}$/.test(raw)) throw new Error('OWNER_CHAT_ID is not set (or not a numeric chat id) — Telegram receive handler refuses to start');
  return { ownerChatId: raw, allows: (u) => updateChatId(u) === raw };
}
/** The single routing point for every received update: owner → handler; anyone else → silent drop + minimal log. */
export async function routeUpdate(guard: OwnerGuard, u: TgUpdate, handle: (u: TgUpdate) => Promise<void> | void,
  logIgnored: (r: IgnoredLog) => void, now: () => number = Date.now): Promise<'handled' | 'ignored'> {
  if (guard.allows(u)) { await handle(u); return 'handled'; }
  logIgnored({ at: now(), update_id: typeof u?.update_id === 'number' ? u.update_id : null, reason: updateChatId(u) === null ? 'no_chat' : 'not_owner' });
  return 'ignored';
}

/** Long-polling stub (getUpdates). The guard is built FIRST, so a missing OWNER_CHAT_ID stops it before any network call.
 *  Token only from env TELEGRAM_BOT_TOKEN on the server; `maxPolls` bounds the loop (tests). Not wired to any script. */
export async function startLongPolling(o: { env: Record<string, string | undefined>; fetch: FetchLike; handle: (u: TgUpdate) => Promise<void> | void;
  logIgnored: (r: IgnoredLog) => void; maxPolls?: number; timeoutSec?: number }): Promise<{ polls: number; handled: number; ignored: number }> {
  const guard = makeOwnerGuard(o.env);
  const token = o.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN is not set — Telegram receive handler refuses to start');
  let offset = 0, polls = 0, handled = 0, ignored = 0;
  while (o.maxPolls === undefined || polls < o.maxPolls) {
    polls++;
    const res = await o.fetch(`https://api.telegram.org/bot${token}/getUpdates`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ offset, timeout: o.timeoutSec ?? 25, allowed_updates: ['message', 'edited_message', 'callback_query'] }) });
    const j: any = await res.json().catch(() => ({}));
    for (const u of (j?.ok && Array.isArray(j.result) ? j.result : []) as TgUpdate[]) {
      offset = Math.max(offset, u.update_id + 1);
      if ((await routeUpdate(guard, u, o.handle, o.logIgnored)) === 'handled') handled++; else ignored++;
    }
  }
  return { polls, handled, ignored };
}
