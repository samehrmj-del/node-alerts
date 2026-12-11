// v0.5.2 (A42): owner-live replies in dry_run, main-menu buttons, invite link with the bot username.
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { FakeD1 } from './helpers/fake-d1.js';
import { D1Store } from '../worker/src/d1-store.js';
import { handleFetch, transportFor, type WorkerEnv, type Deps } from '../worker/src/app.js';
import { handleBotUpdate, MENU_BUTTONS } from '../src/node/bot.js';

const T0 = Date.UTC(2026, 11, 11, 12, 0), CODE = 'claim-TEST-only-not-a-real-code-2', OWNER = '700', OTHER = '333';
const HASH = createHash('sha256').update(CODE).digest('hex');
let n = 0;
const pm = (uid: string, text: string) => ({ update_id: ++n, message: { chat: { id: Number(uid), type: 'private' }, from: { id: Number(uid) }, text } });
const cbq = (uid: string, data: string) => ({ update_id: ++n, callback_query: { id: 'q' + n, from: { id: Number(uid) }, data, message: { chat: { id: Number(uid), type: 'private' } } } });

function world(envX: Partial<WorkerEnv> = {}) {
  const d1 = new FakeD1(); let t = T0; const sent: { url: string; body: any }[] = [];
  const env: WorkerEnv = { DB: d1, INGEST_HMAC_SECRET: 'x'.repeat(40), TELEGRAM_WEBHOOK_SECRET: 'whsec-123', TELEGRAM_BOT_TOKEN: 'test-token', BETA_OPEN: '0',
    OWNER_CLAIM_SHA256: HASH, GH_DISPATCH_TOKEN: 'gh', GH_OWNER: 'me', GH_REPO: 'r', ...envX };
  const deps: Deps = { now: () => t, sleep: async (ms) => { t += Math.max(1, ms); }, log: () => undefined,
    fetch: async (url: string, init?: any) => { sent.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
      return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) } as any; } };
  const store = new D1Store(d1, () => t);
  const tg = async (u: unknown) => { let after: Promise<unknown> | null = null;
    await handleFetch(new Request('https://w.example/telegram', { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'whsec-123' }, body: JSON.stringify(u) }), env, deps, (p) => { after = p; });
    if (after) await after; };
  const msgs = () => sent.filter((s) => s.url.endsWith('/sendMessage'));
  return { env, deps, store, tg, sent, msgs };
}

describe('A42 OWNER_LIVE in dry_run', () => {
  it('OWNER_LIVE=0 (default): nothing at all leaves the Worker, not even the claim confirmation', async () => {
    const w = world();
    await w.tg(pm(OWNER, `/claim ${CODE}`)); await w.tg(pm(OWNER, '/help'));
    expect(w.sent).toHaveLength(0);
  });
  it('OWNER_LIVE=1: owner replies go out for real; other chats and alert rows stay log-only', async () => {
    const w = world({ OWNER_LIVE: '1' });
    await w.tg(pm(OWNER, `/claim ${CODE}`));
    await w.tg(pm(OWNER, '/help'));
    expect(w.msgs().length).toBeGreaterThanOrEqual(2);
    expect(w.msgs().every((m) => String(m.body.chat_id) === OWNER)).toBe(true);
    const t = transportFor(w.env, w.deps, w.store), before = w.msgs().length;
    await t.send(OWNER, 'alert text', undefined, 'alert');
    await t.send(OTHER, 'reply text', undefined, 'reply');
    expect(w.msgs().length).toBe(before);
    await t.send(OWNER, 'notice', undefined, 'reply');
    expect(w.msgs().length).toBe(before + 1);
  });
  it('OWNER_LIVE=1 is ignored when ALERTS_MODE=telegram (normal transport) and without a bot token', async () => {
    const w = world({ OWNER_LIVE: '1', TELEGRAM_BOT_TOKEN: undefined as any });
    await w.tg(pm(OWNER, `/claim ${CODE}`));
    expect(w.sent).toHaveLength(0);
  });
  it('callback answers go out only for the owner in owner-live mode', async () => {
    const w = world({ OWNER_LIVE: '1' });
    await w.tg(pm(OWNER, `/claim ${CODE}`));
    await w.tg(cbq(OWNER, 'm:help'));
    expect(w.sent.some((s) => s.url.endsWith('/answerCallbackQuery'))).toBe(true);
  });
});

describe('A42 main menu buttons and invite link', () => {
  const deps = (q: any[], extra: any = {}) => {
    const subs = new Map<string, any>();
    const db: any = {
      enqueue: async (r: any) => { q.push(r); }, subscriber: async (u: string) => subs.get(u) ?? null,
      ensureSubscriber: async (u: string) => { if (!subs.has(u)) subs.set(u, { status: 'active', settings: {}, acceptedAt: null }); return subs.get(u); },
      createCode: async () => 'abc123', setStatus: async () => undefined,
    };
    return { db, now: () => T0, ownerUserId: OWNER, sendDirect: async () => undefined, ...extra };
  };
  it('menu callbacks run the same command as typing it (help/privacy); unknown data is ignored', async () => {
    const q: any[] = [];
    await handleBotUpdate('admin', OWNER, cbq(OWNER, 'm:help') as any, deps(q));
    await handleBotUpdate('admin', OWNER, cbq(OWNER, 'm:privacy') as any, deps(q));
    await handleBotUpdate('admin', OWNER, cbq(OWNER, 'm:delete') as any, deps(q));
    await handleBotUpdate('admin', OWNER, cbq(OWNER, 'zzz') as any, deps(q));
    expect(q).toHaveLength(2);
    expect(q[0].text).toContain('/settings'); expect(q[1].text).toContain('🔒');
  });
  it('menu has only harmless commands (no delete/stop/admin) and no trading words', () => {
    const all = JSON.stringify(MENU_BUTTONS);
    expect(all).not.toMatch(/delete|stop|halt|invite|trade|calc|stats|journal/);
    expect(all).not.toMatch(/سیگنال|ورود|حد ضرر|حدضرر|سود/);
  });
  it('/invite link uses BOT_USERNAME when valid, placeholder otherwise', async () => {
    const q: any[] = [];
    await handleBotUpdate('admin', OWNER, pm(OWNER, '/invite') as any, deps(q, { botUsername: 'signal_appme_bot' }));
    await handleBotUpdate('admin', OWNER, pm(OWNER, '/invite') as any, deps(q, { botUsername: 'bad name!' }));
    expect(q[0].text).toContain('https://t.me/signal_appme_bot?start=abc123');
    expect(q[1].text).toContain('https://t.me/<bot>?start=abc123');
  });
});
