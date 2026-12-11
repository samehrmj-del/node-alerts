// v0.5.3 (A43): the mini app is served by the Worker (/app/), market data via /api/market (initData + beta gate), candles in the ingest payload.
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { FakeD1 } from './helpers/fake-d1.js';
import { D1Store } from '../worker/src/d1-store.js';
import { handleFetch, type WorkerEnv, type Deps } from '../worker/src/app.js';
import { signInitData } from '../src/alert/webapp-auth.js';
import { validatePayload, CANDLES_MAX } from '../src/alert/ingest-payload.js';
import { bannedHits } from '../src/alert/format.js';

const T0 = Date.UTC(2026, 11, 11, 12, 0), CODE = 'claim-TEST-only-not-a-real-code-3', OWNER = '700', OTHER = '333', TOKEN = '123456:TEST-token-not-real';
const HASH = createHash('sha256').update(CODE).digest('hex');
function world() {
  const d1 = new FakeD1(); const t = T0;
  const env: WorkerEnv = { DB: d1, INGEST_HMAC_SECRET: 'x'.repeat(40), TELEGRAM_WEBHOOK_SECRET: 'whsec-123', TELEGRAM_BOT_TOKEN: TOKEN, BETA_OPEN: '0', OWNER_CLAIM_SHA256: HASH };
  const deps: Deps = { now: () => t, sleep: async () => undefined, log: () => undefined, fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }) as any };
  const store = new D1Store(d1, () => t);
  const get = (path: string, headers: Record<string, string> = {}) => handleFetch(new Request('https://w.example' + path, { headers }), env, deps);
  const init = (uid: string) => signInitData({ auth_date: String(Math.floor(T0 / 1000) - 60), user: JSON.stringify({ id: Number(uid), first_name: 'X' }) }, TOKEN);
  return { env, deps, store, get, init };
}
async function claim(w: ReturnType<typeof world>) {
  await handleFetch(new Request('https://w.example/telegram', { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'whsec-123' },
    body: JSON.stringify({ update_id: 1, message: { chat: { id: Number(OWNER), type: 'private' }, from: { id: Number(OWNER) }, text: `/claim ${CODE}` } }) }), w.env, w.deps);
}

describe('A43 mini app served by the Worker', () => {
  it('/app redirects to /app/; page and chart bundle are served with security headers and carry no data', async () => {
    const w = world();
    const r0 = await w.get('/app'); expect(r0.status).toBe(301); expect(r0.headers.get('location')).toBe('/app/');
    const r = await w.get('/app/'); expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/html'); expect(r.headers.get('content-security-policy')).toContain("connect-src 'self'");
    const html = await r.text();
    expect(html).toContain('/api/market'); expect(html).toContain('src="lw.js"'); expect(html).not.toContain('data.js'); expect(html).not.toContain('APP_DATA');
    const lw = await w.get('/app/lw.js'); expect(lw.status).toBe(200); expect(await lw.text()).toContain('Lightweight Charts');
    expect((await w.get('/app/other')).status).toBe(404);
  });
  it('the page source is the repo page (generated file is current)', () => {
    const gen = readFileSync('worker/src/webapp.gen.ts', 'utf8'), html = readFileSync('web/alerts-app/index.html', 'utf8');
    expect(gen).toContain(JSON.stringify(html));
  });
  it('/api/market: owner gets candles/nodes/alerts; others beta_closed; no initData 401; no trade wording', async () => {
    const w = world(); await claim(w);
    await w.store.setFlag('candles:BTCUSDT', JSON.stringify([[T0 - 900_000, 1, 2, 0.5, 1.5]]), T0);
    await w.store.setFlag('nodes:BTCUSDT', JSON.stringify({ asset: 'BTCUSDT', barTs: T0 - 900_000, asOf: T0, close: 1.5, atr: 0.1, profile: { poc: 1, vah: 2, val: 0.5 }, nodes: [] }), T0);
    expect((await w.get('/api/market')).status).toBe(401);
    const o = await w.get('/api/market', { authorization: 'tma ' + await w.init(OWNER) }); expect(o.status).toBe(200);
    const j: any = await o.json();
    const btc = j.assets.find((a: any) => a.asset === 'BTCUSDT');
    expect(btc.candles).toEqual([[Math.floor((T0 - 900_000) / 1000), 1, 2, 0.5, 1.5]]); expect(btc.profile.poc).toBe(1);
    expect(j.assets.find((a: any) => a.asset === 'PAXGUSDT').candles).toEqual([]);
    expect(j.disclaimer).toBe('هشدار اطلاعاتی است، توصیه معامله نیست'); expect(bannedHits(JSON.stringify(j))).toEqual([]);
    const x = await w.get('/api/market', { authorization: 'tma ' + await w.init(OTHER) }); expect(x.status).toBe(403);
    expect(((await x.json()) as any).error).toBe('beta_closed');
  });
});

describe('A43 candles in the ingest payload', () => {
  const base = { v: 1, events: [], run: { runId: 1, startedAt: 1, finishedAt: 2, durationMs: 1, status: 'ok', lastTs: {} } };
  it('accepts ≤ CANDLES_MAX numeric 5-tuples; rejects bad shapes and over-long arrays', () => {
    expect(validatePayload({ ...base, candles: { BTCUSDT: [[1, 2, 3, 4, 5]] } })).toBeNull();
    expect(validatePayload({ ...base, candles: { BTCUSDT: [[1, 2, 3, 4]] } })).toBe('candles');
    expect(validatePayload({ ...base, candles: { BTCUSDT: [[1, 2, 3, 4, 'x']] } })).toBe('candles');
    expect(validatePayload({ ...base, candles: { BTCUSDT: Array.from({ length: CANDLES_MAX + 1 }, () => [1, 2, 3, 4, 5]) } })).toBe('candles');
    expect(validatePayload({ ...base, candles: [] })).toBe('candles');
  });
});
