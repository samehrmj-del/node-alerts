// v0.5.1 (A40): owner registration by a one-time claim code (OWNER_CLAIM_SHA256), replacing the OWNER_CHAT_ID Worker secret.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, statSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FakeD1 } from './helpers/fake-d1.js';
import { D1Store } from '../worker/src/d1-store.js';
import { handleFetch, handleScheduled, checkRunAlarm, deliver, type WorkerEnv, type Deps } from '../worker/src/app.js';
import { resolveOwner, CLAIM_MAX_WRONG, CLAIM_OK_FA, sha256Hex } from '../worker/src/owner-claim.js';
import { accessFromEnv, routeUpdate, BetaReplyLimiter } from '../src/alert/receive.js';
import { signedHeaders } from '../src/alert/ingest-auth.js';
import { formatAlert } from '../src/alert/format.js';
import { POLICY_VERSION } from '../src/alert/privacy.js';
import type { Transport, TransportResult } from '../src/node/send-queue.js';
import type { IngestPayload } from '../src/alert/ingest-payload.js';
import type { AlertEvent, ZoneInfo } from '../src/alert/engine.js';
import { ROOT } from '../src/node/config.js';

const Q = 15 * 60_000, T0 = Date.UTC(2026, 11, 11, 8, 0), SECRET = 'x'.repeat(40);
const CODE = 'claim-TEST-only-not-a-real-code-1', OWNER = '700', OTHER = '333', GROUP = '-1001234';
const HASH = createHash('sha256').update(CODE).digest('hex');
class FT implements Transport { readonly mode = 'telegram' as const; calls: { chat: string; text: string }[] = [];
  constructor(public f: () => TransportResult = () => ({ ok: true, status: 200 })) {}
  async send(chat: string, text: string) { this.calls.push({ chat, text }); return this.f(); } }
const Z = (low: number, high: number): ZoneInfo => ({ low, high, strength: 72, touches: 3, origin1h: true, sources: ['hvn'], parts: { volume: 20, touches: 18.75, origin_1h: 20, fresh: 15 } } as any);
const ev = (asOf: number): AlertEvent => ({ key: 'k-' + asOf, asset: 'BTCUSDT', type: 'node_reach', dir: 1, barTs: asOf - Q, asOf, close: 92_700, atr: 210, zone: Z(92_480, 92_910),
  metrics: {}, profile: { poc: 92_600, vah: 92_900, val: 92_300 }, ctx: { trend1h: 1, trend4h: -1, adx1h: 24, atrRatio: 1 }, nextNode: null } as any);
const run = (id: number, finishedAt: number, lastTs: number): IngestPayload['run'] => ({ runId: id, ghRunId: 'g' + id, ghRunAttempt: 1, startedAt: finishedAt - 20_000, finishedAt, durationMs: 20_000,
  jobElapsedMs: 35_000, status: 'ok', newBars: { BTCUSDT: 1, PAXGUSDT: 1 }, lastBar: {}, lastTs: { BTCUSDT: lastTs, PAXGUSDT: lastTs }, events: 0, errors: 0, warnings: 0, nobitex: 'ok' });

function world(envX: Partial<WorkerEnv> = {}, t0 = T0) {
  const d1 = new FakeD1(); let t = t0; const tr = new FT(), logs: Record<string, unknown>[] = [];
  const env: WorkerEnv = { DB: d1, INGEST_HMAC_SECRET: SECRET, TELEGRAM_WEBHOOK_SECRET: 'whsec-123', TELEGRAM_BOT_TOKEN: 'test-token', BETA_OPEN: '1', OWNER_CLAIM_SHA256: HASH,
    GH_DISPATCH_TOKEN: 'gh-test', GH_OWNER: 'me', GH_REPO: 'alerts-private', ...envX };
  let ghStatus = 204;
  const deps: Deps = { now: () => t, sleep: async (ms) => { t += Math.max(1, ms); }, transport: tr, log: (o) => logs.push(o),
    fetch: async () => ({ ok: ghStatus < 300, status: ghStatus, json: async () => ({}) }) as any };
  const store = new D1Store(d1, () => t);
  const call = async (pathname: string, init: RequestInit) => { let after: Promise<unknown> | null = null;
    const r = await handleFetch(new Request('https://w.example' + pathname, init), env, deps, (p) => { after = p; }); if (after) await after; return r; };
  const tg = (u: unknown) => call('/telegram', { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'whsec-123' }, body: JSON.stringify(u) });
  const post = async (p: unknown) => { const body = JSON.stringify(p); return call('/ingest', { method: 'POST', headers: await signedHeaders(SECRET, body, t), body }); };
  const admin = async (p: string) => call(p, { method: 'GET', headers: await signedHeaders(SECRET, `GET ${p}`, t) });
  return { d1, tr, logs, env, deps, store, call, tg, post, admin, adv: (ms: number) => { t += ms; }, now: () => t, setGh: (s: number) => { ghStatus = s; } };
}
let n = 0;
const pm = (uid: string, text: string) => ({ update_id: ++n, message: { chat: { id: Number(uid), type: 'private' }, from: { id: Number(uid) }, text } });
const gm = (uid: string, text: string) => ({ update_id: ++n, message: { chat: { id: Number(GROUP), type: 'supergroup' }, from: { id: Number(uid) }, text } });
const cb = (uid: string) => ({ update_id: ++n, callback_query: { id: 'q' + n, from: { id: Number(uid) }, data: 'x', message: { chat: { id: Number(uid), type: 'private' } } } });
const rows = (w: ReturnType<typeof world>, sql: string) => w.d1.raw.prepare(sql).all() as any[];
/** Nothing secret in what the Worker logged or stored: no code, no hash, no /claim text. */
const noLeak = (w: ReturnType<typeof world>) => {
  const all = JSON.stringify(w.logs) + JSON.stringify(rows(w, 'SELECT * FROM send_queue')) + JSON.stringify(rows(w, 'SELECT * FROM owner_claim')) + JSON.stringify(rows(w, 'SELECT * FROM flags'))
    + JSON.stringify(rows(w, 'SELECT * FROM monitor_outbox')) + JSON.stringify(w.tr.calls);
  expect(all).not.toContain(CODE); expect(all).not.toContain(HASH); expect(all).not.toMatch(/\/claim/);
};

describe('A40 before an owner is claimed the bot is silent to everyone', () => {
  it('no reply to /start, other commands, callbacks or groups (BETA_OPEN 0 or 1); 200 to Telegram; nothing queued', async () => {
    for (const BETA_OPEN of ['0', '1']) {
      const w = world({ BETA_OPEN });
      for (const u of [pm(OWNER, '/start'), pm(OTHER, '/start'), pm(OTHER, '/help'), pm(OTHER, 'hello'), cb(OTHER), gm(OTHER, '/start'), { update_id: ++n }]) expect((await w.tg(u)).status).toBe(200);
      expect(w.tr.calls).toEqual([]);
      expect(rows(w, 'SELECT * FROM send_queue')).toEqual([]); expect(rows(w, 'SELECT * FROM subscribers')).toEqual([]);
      expect(w.logs.filter((l) => l.ignored === 'no_owner').length).toBe(7);
      expect(await resolveOwner(w.env, w.store)).toBeNull();
    }
  });
  it('the Worker starts without OWNER_CHAT_ID; the long-polling path still refuses to start without it', async () => {
    expect(() => accessFromEnv({}, { ownerOptional: true })).not.toThrow();
    expect(accessFromEnv({}, { ownerOptional: true })).toMatchObject({ ownerChatId: '', ownerUserId: '' });
    expect(() => accessFromEnv({})).toThrow(/OWNER_CHAT_ID/);
    expect(() => accessFromEnv({ OWNER_CHAT_ID: 'abc' }, { ownerOptional: true })).toThrow(/OWNER_CHAT_ID/);
    // routeUpdate with an owner-less config answers nobody
    const sent: string[] = [], r = await routeUpdate({ access: accessFromEnv({ BETA_OPEN: '0' }, { ownerOptional: true }), store: { isAllowlisted: () => true, redeemCode: () => true },
      limiter: new BetaReplyLimiter(), handle: () => { sent.push('handled'); }, replyBetaClosed: () => { sent.push('closed'); }, logIgnored: () => {} }, pm(OTHER, '/start') as any);
    expect(r).toBe('ignored'); expect(sent).toEqual([]);
    const w = world(); expect((await w.call('/api/me', { method: 'GET' })).status).toBe(503);
  });
  it('no fan-out and no owner alarm before the claim; owner-lane notes are kept and sent after it', async () => {
    const w = world({}, T0 + Q + 60_000);
    for (const u of [OWNER, OTHER]) { await w.store.allow(u, 1); await w.store.accept(u, POLICY_VERSION, 1); }   // even with subscribers in D1
    const e = ev(T0 + Q);
    expect((await w.post({ v: 1, run: { ...run(1, w.now(), T0), events: 1 }, events: [{ key: e.key, asOf: e.asOf, status: 'ingested', message: formatAlert(e), ev: e }] })).status).toBe(200);
    expect(w.tr.calls).toEqual([]); expect(rows(w, 'SELECT * FROM send_queue')).toEqual([]);
    w.setGh(403); const s = await handleScheduled(w.env, w.deps);
    expect(s.alarm).toBe('none'); expect(s.deliver.noOwner).toBe(true); expect(w.tr.calls).toEqual([]);
    w.adv(60 * 60_000); expect(await checkRunAlarm(w.env, w.store, w.deps)).toBe('none'); expect(w.tr.calls).toEqual([]);
    expect(rows(w, `SELECT * FROM monitor_outbox WHERE status='queued'`).length).toBeGreaterThan(0);           // recorded, not sent
    await w.tg(pm(OWNER, `/claim ${CODE}`));
    expect(w.tr.calls).toEqual([{ chat: OWNER, text: CLAIM_OK_FA }]);
    await deliver(w.env, w.store, w.deps);
    expect(w.tr.calls.some((x) => x.chat === OWNER && x.text.includes('workflow_dispatch'))).toBe(true);        // queued note goes out after the claim
  });
});

describe('A40 wrong codes are silent and lock claiming at 5', () => {
  it('each wrong /claim (incl. no code) is silent and counted; the 5th locks; afterwards even the right code is ignored', async () => {
    const w = world();
    const wrong = [`/claim nope`, '/claim', `/claim ${CODE}x`, `/claim@my_bot ${CODE.toUpperCase()}`];
    for (const [i, t] of wrong.entries()) { await w.tg(pm(OTHER, t)); expect((await w.store.ownerClaim())!.wrongAttempts).toBe(i + 1); expect((await w.store.ownerClaim())!.lockedAt).toBeNull(); }
    await w.tg(pm(OWNER, '/claim still-wrong'));
    const r = (await w.store.ownerClaim())!; expect(r.wrongAttempts).toBe(CLAIM_MAX_WRONG); expect(r.lockedAt).not.toBeNull(); expect(r.lockedReason).toBe('too_many_wrong');
    await w.tg(pm(OWNER, `/claim ${CODE}`)); await w.tg(pm(OWNER, '/claim more'));
    expect((await w.store.ownerClaim())).toMatchObject({ ownerChatId: null, wrongAttempts: 5 });
    expect(w.tr.calls).toEqual([]); expect(await resolveOwner(w.env, w.store)).toBeNull();
    expect(w.logs.map((l) => l.claim).filter(Boolean)).toEqual(['wrong', 'wrong', 'wrong', 'wrong', 'locked_now', 'ignored_locked', 'ignored_locked']);
    noLeak(w);
  });
  it('fewer than 5 wrong attempts still allow the right code; no OWNER_CLAIM_SHA256 ⇒ nothing counted or accepted', async () => {
    const w = world();
    for (let i = 0; i < 4; i++) await w.tg(pm(OTHER, '/claim guess' + i));
    await w.tg(pm(OWNER, `/claim ${CODE}`)); expect((await resolveOwner(w.env, w.store))?.chatId).toBe(OWNER);
    const u = world({ OWNER_CLAIM_SHA256: '' });
    await u.tg(pm(OWNER, `/claim ${CODE}`)); await u.tg(pm(OWNER, '/claim x'));
    expect(await u.store.ownerClaim()).toBeNull(); expect(u.tr.calls).toEqual([]);
    expect(u.logs.map((l) => l.claim)).toEqual(['ignored_unconfigured', 'ignored_unconfigured']);
  });
});

describe('A40 the right code registers the owner once', () => {
  it('stores chat id + user id in D1, sends ONE confirmation, then the owner is admin; nothing secret logged or stored', async () => {
    const w = world({ BETA_OPEN: '0' });
    expect((await w.tg(pm(OWNER, `/claim   ${CODE}  `))).status).toBe(200);
    expect(await w.store.ownerClaim()).toMatchObject({ ownerChatId: OWNER, ownerUserId: OWNER, wrongAttempts: 0, lockedAt: null });
    expect(w.tr.calls).toEqual([{ chat: OWNER, text: CLAIM_OK_FA }]);
    expect(await resolveOwner(w.env, w.store)).toEqual({ chatId: OWNER, userId: OWNER, source: 'd1' });
    await w.tg(pm(OWNER, '/start')); expect(w.tr.calls.at(-1)).toMatchObject({ chat: OWNER }); expect(w.tr.calls.at(-1)!.text).toContain('می‌پذیرم');
    await w.tg(pm(OWNER, '/invite')); expect(w.tr.calls.at(-1)!.text).not.toContain('فرمان ناشناخته');          // admin command served
    await w.tg(pm(OTHER, '/start')); expect(w.tr.calls.at(-1)).toMatchObject({ chat: OTHER }); expect(w.tr.calls.at(-1)!.text).toContain('آزمایش بسته');  // normal routing
    noLeak(w);
    expect(await sha256Hex(CODE)).toBe(HASH);
  });
  it('after consumption every /claim is ignored silently — right code, other user, edited message — and never reaches the bot', async () => {
    const w = world();
    await w.tg(pm(OWNER, `/claim ${CODE}`)); const sent = w.tr.calls.length;
    await w.tg(pm(OWNER, `/claim ${CODE}`)); await w.tg(pm(OTHER, `/claim ${CODE}`)); await w.tg(pm(OTHER, '/claim wrong'));
    await w.tg({ update_id: ++n, edited_message: { chat: { id: Number(OTHER), type: 'private' }, from: { id: Number(OTHER) }, text: `/claim ${CODE}` } });
    expect(w.tr.calls.length).toBe(sent);
    expect(await w.store.ownerClaim()).toMatchObject({ ownerChatId: OWNER, wrongAttempts: 0 });
    expect(rows(w, 'SELECT * FROM send_queue')).toEqual([]);                                                    // no contact forward / reply rows
    expect(w.logs.map((l) => l.claim).filter(Boolean)).toEqual(['claimed', 'ignored_consumed', 'ignored_consumed', 'ignored_consumed', 'ignored_edited']);
    noLeak(w);
  });
});

describe('A40 group chats never claim', () => {
  it('wrong code in a group: silent, not counted; right code in a group: silent and claiming locked (code leaked)', async () => {
    const w = world();
    await w.tg(gm(OWNER, '/claim wrong')); expect(await w.store.ownerClaim()).toBeNull();
    await w.tg(gm(OWNER, `/claim ${CODE}`));
    expect(await w.store.ownerClaim()).toMatchObject({ ownerChatId: null, lockedReason: 'code_seen_in_group' });
    await w.tg(pm(OWNER, `/claim ${CODE}`)); expect(await resolveOwner(w.env, w.store)).toBeNull();
    expect(w.tr.calls).toEqual([]); noLeak(w);
  });
});

describe('A40 owner alarm, owner lane and admin routes use the D1 owner; env OWNER_CHAT_ID still overrides', () => {
  it('no-run alarm and dispatch-failure lane go to the claimed owner; /admin/owner reports status without ids', async () => {
    const w = world({ GH_DISPATCH_TOKEN: '' });
    expect(await (await w.admin('/admin/owner')).json()).toEqual({ owner: null, claimed: false, claimedAt: null, wrongAttempts: 0, locked: false, lockedReason: null, claimConfigured: true });
    expect((await w.call('/admin/owner', { method: 'GET' })).status).toBe(401);
    await w.tg(pm(OTHER, '/claim wrong')); await w.tg(pm(OWNER, `/claim ${CODE}`));
    const st: any = await (await w.admin('/admin/owner')).json();
    expect(st).toMatchObject({ owner: 'd1', claimed: true, wrongAttempts: 1, locked: false }); expect(JSON.stringify(st)).not.toContain(OWNER);
    expect(await checkRunAlarm(w.env, w.store, w.deps)).toBe('none');                                         // watch starts now
    w.adv(46 * 60_000); expect(await checkRunAlarm(w.env, w.store, w.deps)).toBe('alarm');
    expect(w.tr.calls.at(-1)).toMatchObject({ chat: OWNER }); expect(w.tr.calls.at(-1)!.text).toContain('🚨');
    const s = await handleScheduled(w.env, w.deps); expect(s.deliver.noOwner).toBeUndefined();
    expect(w.tr.calls.some((x) => x.chat === OWNER && x.text.includes('workflow_dispatch'))).toBe(true);
    expect(w.tr.calls.every((x) => x.chat === OWNER)).toBe(true);
  });
  it('OWNER_CHAT_ID in env (local/tests) wins over the D1 owner', async () => {
    const w = world({ OWNER_CHAT_ID: '999' });
    expect(await resolveOwner(w.env, w.store)).toEqual({ chatId: '999', userId: '999', source: 'env' });
    await w.tg(pm('999', '/start')); expect(w.tr.calls.at(-1)).toMatchObject({ chat: '999' });
    await w.tg(pm(OWNER, `/claim ${CODE}`));                                                                  // D1 claim still possible …
    expect((await resolveOwner(w.env, w.store))?.source).toBe('env');                                         // … but env overrides it
  });
});

describe('A40 scripts/make-claim-code.mjs', () => {
  const script = path.join(ROOT, 'scripts/make-claim-code.mjs');
  it('stdout = only the SHA-256 hex of the code; code written to a new 0600 file; refuses an existing file or a path in the repo', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'claim-')), f = path.join(dir, 'code.txt');
    const out = execFileSync('node', [script, f], { encoding: 'utf8' });
    expect(out).toMatch(/^[0-9a-f]{64}\n$/);
    const code = readFileSync(f, 'utf8').trim();
    expect(code).toMatch(/^[A-Za-z0-9_-]{32}$/); expect(out.trim()).toBe(createHash('sha256').update(code).digest('hex'));
    expect(statSync(f).mode & 0o777).toBe(0o600); expect(out).not.toContain(code);
    const again = spawnSync('node', [script, f], { encoding: 'utf8' }); expect(again.status).not.toBe(0); expect(again.stdout).toBe('');
    expect(readFileSync(f, 'utf8').trim()).toBe(code);                                                        // not overwritten
    const inRepo = path.join(ROOT, 'claim-code-test.txt'), r = spawnSync('node', [script, inRepo], { encoding: 'utf8' });
    expect(r.status).not.toBe(0); expect(r.stdout).toBe(''); expect(existsSync(inRepo)).toBe(false);
    expect(spawnSync('node', [script], { encoding: 'utf8' }).stdout).toBe('');
  });
});
