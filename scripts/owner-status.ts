// `npm run owner:status` — A40 claim status from the Worker (HMAC-signed GET /admin/owner; ALERTS_WORKER_URL + INGEST_HMAC_SECRET in env).
// Prints {owner: 'd1'|'env'|null, claimed, claimedAt, wrongAttempts, locked, lockedReason, claimConfigured} — never an id, code or hash.
import { signBody, TS_HEADER, SIG_HEADER } from '../src/alert/ingest-auth.js';
const base = (process.env.ALERTS_WORKER_URL ?? '').replace(/\/$/, ''), secret = process.env.INGEST_HMAC_SECRET;
if (!base || !secret) { console.error('set ALERTS_WORKER_URL and INGEST_HMAC_SECRET'); process.exit(2); }
const p = '/admin/owner', now = Date.now();
const res = await fetch(base + p, { headers: { [TS_HEADER]: String(now), [SIG_HEADER]: await signBody(secret, now, `GET ${p}`) } });
if (!res.ok) { console.error(`Worker ${p}: HTTP ${res.status}`); process.exit(1); }
console.log(JSON.stringify(await res.json(), null, 2));
