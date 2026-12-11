/**
 * Runner → Worker authentication (DECISIONS.md A33). RUNTIME-AGNOSTIC (WebCrypto: Node 22 and Cloudflare Workers).
 * Signature = hex HMAC-SHA256(secret, `${ts}.${body}`), sent as headers x-alert-ts (unix ms) and x-alert-sig. The receiver rejects a
 * missing/short secret, a bad signature (constant-time compare) and a timestamp outside the replay window (±5 min). Replays inside the
 * window are harmless because ingest is idempotent by run id and event key. The secret only ever comes from env (INGEST_HMAC_SECRET).
 */
export const TS_HEADER = 'x-alert-ts';
export const SIG_HEADER = 'x-alert-sig';
export const REPLAY_WINDOW_MS = 5 * 60_000;
export const MIN_SECRET_LEN = 32;

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
async function key(secret: string) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
export async function signBody(secret: string, ts: number, body: string): Promise<string> {
  if (!secret || secret.length < MIN_SECRET_LEN) throw new Error(`INGEST_HMAC_SECRET missing or shorter than ${MIN_SECRET_LEN} chars`);
  return hex(await crypto.subtle.sign('HMAC', await key(secret), enc.encode(`${ts}.${body}`)));
}
export async function signedHeaders(secret: string, body: string, now: number): Promise<Record<string, string>> {
  return { [TS_HEADER]: String(now), [SIG_HEADER]: await signBody(secret, now, body), 'content-type': 'application/json' };
}
const ctEq = (a: string, b: string) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
export type VerifyResult = { ok: true } | { ok: false; reason: 'no_secret' | 'missing_headers' | 'stale_ts' | 'bad_sig' };
export async function verifyBody(secret: string | undefined, tsHeader: string | null, sigHeader: string | null, body: string, now: number, windowMs = REPLAY_WINDOW_MS): Promise<VerifyResult> {
  if (!secret || secret.length < MIN_SECRET_LEN) return { ok: false, reason: 'no_secret' };
  if (!tsHeader || !sigHeader || !/^\d{10,16}$/.test(tsHeader) || !/^[0-9a-f]{64}$/.test(sigHeader)) return { ok: false, reason: 'missing_headers' };
  const ts = Number(tsHeader);
  if (Math.abs(now - ts) > windowMs) return { ok: false, reason: 'stale_ts' };
  return ctEq(await signBody(secret, ts, body), sigHeader) ? { ok: true } : { ok: false, reason: 'bad_sig' };
}
