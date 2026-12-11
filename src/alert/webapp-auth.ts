/**
 * Telegram Mini App initData verification (A13) — runtime-agnostic (WebCrypto: Node ≥ 20, Workers, Deno).
 * Spec (core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app):
 *   data_check_string = all received fields except `hash`, sorted by key, "key=value" joined by "\n" (values URL-decoded)
 *   secret_key        = HMAC_SHA256(key = "WebAppData", message = bot_token)
 *   valid             ⇔ hex(HMAC_SHA256(key = secret_key, message = data_check_string)) == hash
 * plus freshness: now − auth_date ≤ maxAgeSec (and not more than 60 s in the future).
 * The verified Telegram user id is the ONLY identity the API uses to scope journal rows.
 */
export interface VerifiedInitData { userId: string; authDate: number; user: Record<string, unknown>; queryId?: string }
export type VerifyResult = { ok: true; data: VerifiedInitData } | { ok: false; reason: 'missing' | 'malformed' | 'no_hash' | 'bad_hash' | 'expired' | 'future' | 'no_user' };

const enc = new TextEncoder();
async function hmac(key: Uint8Array | ArrayBuffer, msg: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey('raw', key as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(msg));
}
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
/** Constant-time compare of two equal-length lowercase hex strings. */
function safeEq(a: string, b: string): boolean { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }

export function dataCheckString(params: URLSearchParams): string {
  return [...params.entries()].filter(([k]) => k !== 'hash').sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
}
export async function signInitData(fields: Record<string, string>, botToken: string): Promise<string> {   // tests / local tools only
  const p = new URLSearchParams(fields), secret = await hmac(enc.encode('WebAppData'), botToken);
  p.set('hash', hex(await hmac(secret, dataCheckString(p)))); return p.toString();
}
export async function verifyInitData(initData: string | null | undefined, botToken: string, nowMs: number, maxAgeSec = 3600): Promise<VerifyResult> {
  if (!initData) return { ok: false, reason: 'missing' };
  if (!botToken) throw new Error('bot token not configured');
  let p: URLSearchParams; try { p = new URLSearchParams(initData); } catch { return { ok: false, reason: 'malformed' }; }
  const hash = p.get('hash'); if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return { ok: false, reason: 'no_hash' };
  const secret = await hmac(enc.encode('WebAppData'), botToken);
  if (!safeEq(hex(await hmac(secret, dataCheckString(p))), hash.toLowerCase())) return { ok: false, reason: 'bad_hash' };
  const authDate = Number(p.get('auth_date'));
  if (!Number.isInteger(authDate) || authDate <= 0) return { ok: false, reason: 'malformed' };
  const age = nowMs / 1000 - authDate;
  if (age > maxAgeSec) return { ok: false, reason: 'expired' };
  if (age < -60) return { ok: false, reason: 'future' };
  let user: any; try { user = JSON.parse(p.get('user') ?? 'null'); } catch { return { ok: false, reason: 'malformed' }; }
  if (!user || (typeof user.id !== 'number' && typeof user.id !== 'string') || !/^\d+$/.test(String(user.id))) return { ok: false, reason: 'no_user' };
  return { ok: true, data: { userId: String(user.id), authDate, user, queryId: p.get('query_id') ?? undefined } };
}
