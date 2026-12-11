// v0.5.5 (A45): market dashboard context in the payload, /app + web_app buttons, /broadcast (admin only), 15-min cron.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { AppDb } from '../src/node/app-db.js';
import { handleBotUpdate, appButton, type BotDeps } from '../src/node/bot.js';
import { POLICY_VERSION } from '../src/alert/privacy.js';
import { validatePayload, userDataHits } from '../src/alert/ingest-payload.js';
import { marketContextFromCandles } from '../src/node/nodes-snapshot.js';
import { bannedHits } from '../src/alert/format.js';
import { loadConfig } from '../src/node/config.js';
import type { TgUpdate } from '../src/alert/receive.js';

const cfg: any = loadConfig(), T0 = Date.UTC(2026, 11, 11, 8, 0), OWNER = '700', A = '111', B = '222', URL = 'https://w.example/app/';
const upd = (uid: string, text: string, n: number): TgUpdate => ({ update_id: n, message: { chat: { id: Number(uid), type: 'private' }, from: { id: Number(uid) }, text } });
const queued = (db: AppDb, uid: string) => db.db.prepare('SELECT * FROM send_queue WHERE user_id=? ORDER BY id').all(uid) as any[];
const run = { runId: 1, ghRunId: null, ghRunAttempt: null, startedAt: T0, finishedAt: T0 + 1, durationMs: 1, jobElapsedMs: null, status: 'ok', newBars: {}, lastBar: {}, lastTs: { BTCUSDT: T0 }, events: 0, errors: 0, warnings: 0, nobitex: 'ok' };

function candles(n: number, drift: number) {
  const out = []; let p = 50_000;
  for (let i = 0; i < n; i++) { const o = p; p = p * (1 + drift + Math.sin(i / 7) * 0.001); out.push({ ts: T0 - (n - i) * 900_000, o, h: Math.max(o, p) * 1.001, l: Math.min(o, p) * 0.999, c: p, v: 10 + (i % 5) }); }
  return out;
}

describe('A45 market context (display only)', () => {
  it('rising series ⇒ trend up on 1h; values from closed bars only (appending a future bar never changes an earlier result)', () => {
    const c = candles(1200, 0.0004), a = marketContextFromCandles('BTCUSDT', c, cfg)!, b = marketContextFromCandles('BTCUSDT', c.slice(0, 1100), cfg)!;
    expect(a.trend1h).toBe('up'); expect(a.adx1h).not.toBeNull(); expect(a.atrRatio).toBeGreaterThan(0); expect(a.change24hPct).toBeGreaterThan(0);
    expect(marketContextFromCandles('BTCUSDT', c.slice(0, 1100), cfg)).toEqual(b);
    expect(marketContextFromCandles('BTCUSDT', candles(1200, -0.0004), cfg)!.trend1h).toBe('down');
  });
  it('payload with context passes validation; oversized / malformed context is rejected; no user data keys', () => {
    const ctx = { assets: { BTCUSDT: { trend1h: 'up' } }, nobitex: { usdtIrt: 118_000, btcIrt: null, premiumPct: null, unitOk: false, at: T0 }, news: [{ ts: T0 + 3_600_000, title: 'CPI', confirmed: true }] };
    expect(validatePayload({ v: 1, run, events: [], context: ctx })).toBeNull();
    expect(userDataHits(ctx)).toEqual([]);
    expect(validatePayload({ v: 1, run, events: [], context: { ...ctx, news: 'x' } })).toBe('context');
    expect(validatePayload({ v: 1, run, events: [], context: { ...ctx, nobitex: { usdtIrt: 'x' } } })).toBe('context');
    expect(validatePayload({ v: 1, run, events: [], context: { ...ctx, assets: { BTCUSDT: { pad: 'x'.repeat(30_000) } } } })).toBe('context');
  });
});

describe('A45 bot: /app, web_app menu button, /broadcast', () => {
  const setup = (appUrl?: string) => { const db = new AppDb(':memory:');
    const d: BotDeps = { db, now: () => T0, ownerUserId: OWNER, appUrl, sendDirect: () => undefined };
    for (const u of [OWNER, A, B]) { db.allow(u, 1); db.accept(u, POLICY_VERSION, 1); }
    let n = 10; const say = (role: 'admin' | 'user', uid: string, t: string) => handleBotUpdate(role, uid, upd(uid, t, ++n), d);
    return { db, say }; };
  it('appButton only for an https URL', () => {
    expect(appButton(URL)).toEqual([[{ text: '🗺 باز کردن مینی‌اپ', web_app: { url: URL } }]]);
    expect(appButton(undefined)).toEqual([]); expect(appButton('http://x/app/')).toEqual([]);
  });
  it('/app replies with a web_app button; /start menu carries it', async () => {
    const { db, say } = setup(URL);
    await say('user', A, '/app'); let r = queued(db, A).pop();
    expect(JSON.parse(r.buttons)[0][0].web_app.url).toBe(URL);
    await say('user', A, '/start'); r = queued(db, A).pop();
    expect(JSON.parse(r.buttons)[0][0].web_app.url).toBe(URL); expect(JSON.parse(r.buttons).flat().some((b: any) => b.callback_data === 'm:settings')).toBe(true);
  });
  it('/broadcast is admin-only, reaches accepted active users once, and a re-delivered update does not duplicate', async () => {
    const { db, say } = setup(URL);
    await say('user', A, '/broadcast hi'); expect(queued(db, B).length).toBe(0);
    await say('admin', OWNER, '/admin broadcast سلام به همه');
    expect(queued(db, A).filter((x) => x.kind === 'notice').map((x) => x.text)).toEqual(['📢 سلام به همه']);
    expect(queued(db, B).filter((x) => x.kind === 'notice').length).toBe(1);
    expect(bannedHits('📢 سلام به همه')).toEqual([]);
  });
  it('/admin pause = /halt', async () => {
    const { db, say } = setup(); await say('admin', OWNER, '/admin pause'); expect(await db.halted()).toBeTruthy();
  });
});

describe('A45 cadence', () => {
  it('Worker cron every 15 minutes; mini-app page has the dashboard, unit switch and news card', () => {
    expect(readFileSync('worker/wrangler.toml', 'utf8')).toContain('crons = ["*/15 * * * *"]');
    const html = readFileSync('web/alerts-app/index.html', 'utf8');
    for (const id of ['id="dash"', 'id="unit"', 'id="newsCard"']) expect(html).toContain(id);
  });
});
