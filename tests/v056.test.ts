// v0.5.6 (A47): live chart — /live/<asset> serves the current unclosed 15m candles (public market data only).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { FakeD1 } from './helpers/fake-d1.js';
import { handleFetch, type WorkerEnv, type Deps } from '../worker/src/app.js';

const T0 = Date.UTC(2026, 11, 11, 16, 0);
function world(fetchImpl: (u: string) => Promise<any>, t = T0) {
  const env: WorkerEnv = { DB: new FakeD1(), INGEST_HMAC_SECRET: 'x'.repeat(40), TELEGRAM_WEBHOOK_SECRET: 'w', TELEGRAM_BOT_TOKEN: '1:T', BETA_OPEN: '0' };
  const calls: string[] = [];
  const deps: Deps = { now: () => t, sleep: async () => undefined, log: () => undefined, fetch: (async (u: string) => { calls.push(u); return fetchImpl(u); }) as any };
  return { calls, get: (p: string) => handleFetch(new Request('https://w.example' + p), env, deps) };
}
const bin = [[1797003000000, '46203.0', '46578.0', '46188.7', '46345.7', '1'], [1797003900000, '46345.7', '46623.8', '46343.4', '46610.9', '1']];

describe('A47 live candles', () => {
  it('returns Binance candles in seconds, sorted, with no user data', async () => {
    const w = world(async () => ({ ok: true, status: 200, json: async () => bin }), T0 + 1);
    const r = await w.get('/live/BTCUSDT'); expect(r.status).toBe(200);
    const j: any = await r.json();
    expect(j.source).toBe('binance'); expect(j.candles).toEqual([[1797003000, 46203, 46578, 46188.7, 46345.7], [1797003900, 46345.7, 46623.8, 46343.4, 46610.9]]);
    expect(w.calls[0]).toContain('data-api.binance.vision'); expect(JSON.stringify(j)).not.toMatch(/user|chat/);
  });
  it('falls back to OKX when Binance fails; unknown asset is 404', async () => {
    const w = world(async (u) => u.includes('binance') ? { ok: false, status: 451, json: async () => ({}) } : { ok: true, status: 200, json: async () => ({ data: [['1797003900000', '3673.8', '3680', '3670', '3675', '1'], ['1797003000000', '3676', '3685', '3673', '3674', '1']] }) }, T0 + 100_000);
    const j: any = await (await w.get('/live/PAXGUSDT')).json();
    expect(j.source).toBe('okx'); expect(j.candles[0][0]).toBe(1797003000);
    expect((await w.get('/live/ETHUSDT')).status).toBe(404);
  });
  it('the page polls /live and still never shows trade words', () => {
    const html = readFileSync('web/alerts-app/index.html', 'utf8');
    expect(html).toContain("'/live/'"); expect(html).toContain('series.update');
    expect(html).not.toMatch(/حد ضرر|تارگت|وین ?ریت|سیگنال خرید/);
  });
});
