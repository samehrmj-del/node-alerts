// A26–A29: owner kill switch, stale-data guard (multi-hour outage → 1 pause + 1 resume per user), beta cap, rate limits,
// owner monitoring lane (bounded under a repeating error).
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AppDb } from '../src/node/app-db.js';
import { staleCheck, staleGuard, staleMaxBarsFromEnv, STALE_MAX_BARS_DEFAULT, MON_LATENCY_MS_DEFAULT, monitorNotify, drainMonitor, runFailures, PAUSE_FA, RESUME_FA } from '../src/node/guards.js';
import { deliveryTick } from '../src/node/delivery-tick.js';
import { fanout } from '../src/node/fanout.js';
import { drainQueue, type Transport, type TransportResult } from '../src/node/send-queue.js';
import { handleBotUpdate, BETA_FULL_FA, SLOW_FA, type BotDeps } from '../src/node/bot.js';
import { TokenBuckets } from '../src/alert/ratelimit.js';
import { accessFromEnv, classify, type TgUpdate, type Role } from '../src/alert/receive.js';
import { handleApi } from '../src/alert/api.js';
import { signInitData } from '../src/alert/webapp-auth.js';
import { POLICY_VERSION, ACCEPT_CALLBACK } from '../src/alert/privacy.js';
import { formatAlert, DISCLAIMER } from '../src/alert/format.js';
import type { AlertEvent, ZoneInfo } from '../src/alert/engine.js';
import { loadConfig } from '../src/node/config.js';

const cfg: any = loadConfig(), Q = 15 * 60_000, T0 = Date.UTC(2026, 11, 11, 8, 0);
const Z = (low: number, high: number): ZoneInfo => ({ low, high, strength: 72, touches: 3, origin1h: true, sources: ['hvn'], parts: { volume: 20, touches: 18.75, origin_1h: 20, fresh: 15 } });
const ev = (x: Partial<AlertEvent> = {}): AlertEvent => ({ key: 'k1', asset: 'BTCUSDT', type: 'node_reach', dir: 1, barTs: T0, asOf: T0 + Q, close: 92_700, atr: 210, zone: Z(92_480, 92_910),
  metrics: {}, profile: null, ctx: { trend1h: 1, trend4h: -1, adx1h: 24, atrRatio: 1 }, nextNode: null, ...x });
const OWNER = '700', A = '111', B = '222', C = '333';
const accept = (db: AppDb, ...u: string[]) => { for (const x of u) { db.allow(x, 1); db.accept(x, POLICY_VERSION, 1); } };
const fake = (t0: number) => { let t = t0; return { now: () => t, sleep: async (ms: number) => { t += Math.max(1, ms); }, set: (v: number) => { t = v; } }; };
class FT implements Transport { readonly mode = 'telegram' as const; calls: { chat: string; text: string; at: number }[] = [];
  constructor(private clock: () => number, private f: (n: number) => TransportResult = () => ({ ok: true, status: 200 })) {}
  async send(chat: string, text: string) { this.calls.push({ chat, text, at: this.clock() }); return this.f(this.calls.length - 1); } }
const upd = (uid: string, text: string, n: number): TgUpdate => ({ update_id: n, message: { chat: { id: Number(uid), type: 'private' }, from: { id: Number(uid) }, text } });
const cb = (uid: string, data: string, n: number): TgUpdate => ({ update_id: n, callback_query: { id: 'q', from: { id: Number(uid) }, data, message: { chat: { id: Number(uid), type: 'private' } } } });
const rows = (db: AppDb, where = '1=1') => db.db.prepare(`SELECT * FROM send_queue WHERE ${where} ORDER BY id`).all() as any[];

describe('A26 owner kill switch /halt /resume', () => {
  it('owner only; halt persists, blocks fan-out and holds queued alerts; replies still go; resume restores', async () => {
    const db = new AppDb(':memory:'); accept(db, A); const c = fake(T0 + Q + 60_000);
    const d: BotDeps = { db, now: c.now, ownerUserId: OWNER, sendDirect: () => {} };
    await handleBotUpdate('user', A, upd(A, '/halt', 1), d); expect(db.halted()).toBe(false);
    await handleBotUpdate('admin', OWNER, upd(OWNER, '/halt', 2), d); expect(db.halted()).toBe(true);
    db.enqueue({ alertKey: 'q1', userId: A, text: 'x ' + DISCLAIMER, eventAt: c.now(), now: c.now() });
    expect(await fanout({ db, now: c.now(), dailyCap: 10, maxAgeMin: 30, events: [{ ev: ev(), message: formatAlert(ev()) }], format: (e) => formatAlert(e) })).toMatchObject({ held: 'halt', queued: 0 });
    const t = new FT(c.now); await drainQueue({ db, transport: t, clock: c.now, sleep: c.sleep, holdAlerts: db.halted() });
    expect(t.calls.some((x) => x.text.startsWith('x '))).toBe(false);                   // alert held
    expect(t.calls.filter((x) => x.chat === A).length).toBe(1);                        // the reply to A's /halt attempt still went
    expect(rows(db, "alert_key='q1'")[0].status).toBe('queued');
    await handleBotUpdate('admin', OWNER, upd(OWNER, '/resume', 3), d); expect(db.halted()).toBe(false);
    const f = await fanout({ db, now: c.now(), dailyCap: 10, maxAgeMin: 30, events: [{ ev: ev(), message: formatAlert(ev()) }], format: (e) => formatAlert(e) });
    expect(f.queued).toBe(1);
    await drainQueue({ db, transport: t, clock: c.now, sleep: c.sleep, holdAlerts: db.halted() });
    expect(t.calls.filter((x) => x.chat === A && x.text.endsWith(DISCLAIMER)).length).toBe(2);
  });
});

describe('A27 stale-data guard', () => {
  it('default (A31, free architecture): lag > 3 closed bars on any asset ⇒ stale; configurable; latency alarm default 600 s', () => {
    const now = T0 + 10 * Q + 60_000, lastClosed = T0 + 9 * Q;
    expect([STALE_MAX_BARS_DEFAULT, MON_LATENCY_MS_DEFAULT, staleMaxBarsFromEnv({}), staleMaxBarsFromEnv({ STALE_GUARD_BARS: '2' })]).toEqual([3, 600_000, 3, 2]);
    expect(staleCheck({ assets: { BTCUSDT: { lastTs: lastClosed }, PAXGUSDT: { lastTs: lastClosed - 3 * Q } } }, ['BTCUSDT', 'PAXGUSDT'], now)).toEqual({ stale: false, lagBars: { BTCUSDT: 0, PAXGUSDT: 3 } });
    expect(staleCheck({ assets: { BTCUSDT: { lastTs: lastClosed }, PAXGUSDT: { lastTs: lastClosed - 4 * Q } } }, ['BTCUSDT', 'PAXGUSDT'], now).stale).toBe(true);
    expect(staleCheck({ assets: { BTCUSDT: { lastTs: lastClosed }, PAXGUSDT: { lastTs: lastClosed - 3 * Q } } }, ['BTCUSDT', 'PAXGUSDT'], now, 2).stale).toBe(true);
    expect(staleCheck(null, ['BTCUSDT'], now).stale).toBe(true);
    expect(staleCheck({ assets: { BTCUSDT: { lastTs: lastClosed - 5 * Q } } }, ['BTCUSDT'], now, 5).stale).toBe(false);
  });
  it('multi-hour outage (5 h, tick every 15 min) ⇒ exactly 1 pause + 1 resume per user; no alerts during; a 2nd outage gets its own pair', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'stale-')), db = new AppDb(':memory:'); accept(db, A, B); const c = fake(T0);
    const write = (lastTs: number) => writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ v: 1, assets: { BTCUSDT: { lastTs }, PAXGUSDT: { lastTs } } }));
    const t = new FT(c.now), base = { db, dir, cfg, clock: c.now, sleep: c.sleep, transport: t, ownerChatId: OWNER, excludeUserIds: [OWNER], format: (e: AlertEvent) => formatAlert(e), monitor: { dryRunLog: path.join(dir, 'mon.jsonl') } };
    const frozen = T0;                                                        // source stops delivering after this bar
    let pauses = 0, resumes = 0;
    for (let k = 1; k <= 20; k++) {                                           // 20 ticks × 15 min = 5 h of outage
      const now = T0 + k * Q + 2 * 60_000; c.set(now); write(frozen);
      // an alert event in the log during the outage must not be fanned out
      writeFileSync(path.join(dir, 'alerts.jsonl'), JSON.stringify({ kind: 'event', key: 'ev' + k, status: 'dry_run', event: ev({ key: 'ev' + k, asOf: now - 60_000 }), message: formatAlert(ev()) }) + '\n');
      const s = await deliveryTick({ ...base, now });
      if (s.guard.event === 'pause') pauses++; if (s.guard.event === 'resume') resumes++;
    }
    const now2 = T0 + 21 * Q + 2 * 60_000; c.set(now2); write(T0 + 20 * Q);   // recovered
    const r = await deliveryTick({ ...base, now: now2 }); if (r.guard.event === 'resume') resumes++;
    expect([pauses, resumes]).toEqual([1, 1]);
    for (const u of [A, B]) {
      const got = t.calls.filter((x) => x.chat === u).map((x) => x.text);
      expect(got.filter((x) => x === PAUSE_FA).length).toBe(1); expect(got.filter((x) => x === RESUME_FA).length).toBe(1);
    }
    // ticks 1–4 (lag ≤ 3 bars, default) are healthy; ticks 5–20 are held; ev20 (still < 30 min old) is delivered only after recovery
    const sentKeys = rows(db, "kind='alert'").map((r) => r.alert_key);
    expect(sentKeys.filter((k) => /^ev([5-9]|1\d)$/.test(k))).toEqual([]); expect(sentKeys.sort()).toEqual(["ev1", "ev1", "ev2", "ev2", "ev20", "ev20", "ev3", "ev3", "ev4", "ev4"]);
    expect(t.calls.filter((x) => x.chat === OWNER).length).toBe(0);           // owner monitoring went to the dry-run log, not a user lane
    const mon = readFileSync(path.join(dir, 'mon.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).class);
    expect(mon.filter((x) => x === 'stale_data').length).toBe(1); expect(mon.filter((x) => x === 'stale_recovered').length).toBe(1);
    // second outage → its own single pause/resume
    const g1 = await staleGuard(db, { stale: true, lagBars: {} }, now2 + 3600_000), g2 = await staleGuard(db, { stale: true, lagBars: {} }, now2 + 7200_000), g3 = await staleGuard(db, { stale: false, lagBars: {} }, now2 + 9000_000);
    expect([g1.event, g2.event, g3.event]).toEqual(['pause', null, 'resume']); expect(g1.notices).toBe(2); expect(g3.notices).toBe(2);
    expect(existsSync(dir)).toBe(true);
  });
});

describe('A28 beta cap + rate limits', () => {
  it('BETA_CAP enforced on code redemption and on accept; owner exempt', async () => {
    const db = new AppDb(':memory:'), acc = accessFromEnv({ OWNER_CHAT_ID: OWNER, BETA_OPEN: '1', BETA_CAP: '2' });
    const c1 = db.createCode(1), c2 = db.createCode(1), c3 = db.createCode(1);
    expect(await classify(acc, db, upd(A, `/start ${c1}`, 1), 2)).toMatchObject({ role: 'user' });
    expect(await classify(acc, db, upd(B, `/start ${c2}`, 2), 2)).toMatchObject({ role: 'user' });
    expect(await classify(acc, db, upd(C, `/start ${c3}`, 3), 2)).toMatchObject({ role: null, reason: 'beta_closed' });
    expect(db.listInvites().codes.find((x: any) => x.code === c3).used).toBe(0);   // code stays unused
    db.allow(C, 3);                                                           // admin can still allowlist …
    const d: BotDeps = { db, now: () => 5, ownerUserId: OWNER, sendDirect: () => {}, betaCap: 2 };
    for (const [u, n] of [[A, 10], [B, 11], [C, 12], [OWNER, 13]] as const) await handleBotUpdate(u === OWNER ? 'admin' : 'user', u, cb(u, ACCEPT_CALLBACK, n), d);
    expect([A, B, C, OWNER].map((u) => !!db.subscriber(u)?.acceptedAt)).toEqual([true, true, false, true]);   // … but acceptance is capped
    expect(rows(db, `user_id='${C}'`).pop().text).toBe(BETA_FULL_FA);
    db.deleteUser(A);                                                         // a deleted user frees the seat
    await handleBotUpdate('user', C, cb(C, ACCEPT_CALLBACK, 14), d); expect(!!db.subscriber(C)?.acceptedAt).toBe(true);
  });
  it('token bucket: 60/min then 429 with retry-after on the API; bot replies «slow down» once a minute then stays silent', async () => {
    const tb = new TokenBuckets(60, 60_000); let ok = 0; for (let i = 0; i < 70; i++) if (tb.take('u', 0) === 0) ok++;
    expect(ok).toBe(60); expect(tb.take('u', 1000)).toBe(0); expect(tb.take('u', 1000)).toBeGreaterThan(0); expect(tb.take('other', 1000)).toBe(0);
    const db = new AppDb(':memory:'); accept(db, A);
    const TOKEN = '123456:TEST-token-not-real', now = T0, init = await signInitData({ auth_date: String(Math.floor(now / 1000) - 60), user: JSON.stringify({ id: Number(A) }) }, TOKEN);
    const deps = { botToken: TOKEN, journal: db.journal, now: () => now, app: Object.assign(db, { access: accessFromEnv({ OWNER_CHAT_ID: OWNER, BETA_OPEN: '1' }) }), rateLimit: new TokenBuckets(60, 60_000) };
    const st: number[] = []; let last: any;
    for (let i = 0; i < 61; i++) { last = await handleApi({ method: 'GET', path: '/api/me', headers: { authorization: 'tma ' + init } }, deps); st.push(last.status); }
    expect(st.filter((s) => s === 200).length).toBe(60); expect(last.status).toBe(429); expect(Number(last.headers['retry-after'])).toBeGreaterThan(0);
    let t = T0; const d: BotDeps = { db, now: () => t, ownerUserId: OWNER, sendDirect: () => {}, cmdLimiter: new TokenBuckets(5, 60_000) };
    for (let i = 0; i < 12; i++) await handleBotUpdate('user', A, upd(A, '/help', 100 + i), d);
    const texts = rows(db, `user_id='${A}' AND kind='reply'`).map((r) => r.text);
    expect(texts.length).toBe(6); expect(texts.filter((x) => x === SLOW_FA).length).toBe(1);
    t += 60_000; await handleBotUpdate('user', A, upd(A, '/help', 200), d); expect(rows(db, `user_id='${A}' AND kind='reply'`).length).toBe(7);
  });
});

describe('A29 owner monitoring lane', () => {
  it('a repeating error every minute for 15 h (one UTC day) ⇒ ≤ 1 per 5 min per class, ≤ 20/day total, repeats collapsed into a count', async () => {
    const db = new AppDb(':memory:'); const out: string[] = [];
    for (let m = 0; m < 15 * 60; m++) { const r = await monitorNotify(db, 'run_failed', 'source_outage #' + m, T0 + m * 60_000); if (r === 'queued') out.push(r); }   // detail changes every time
    const q = db.db.prepare('SELECT * FROM monitor_outbox ORDER BY id').all() as any[];
    expect(q.length).toBe(20);
    for (let i = 1; i < q.length; i++) expect(q[i].created_at - q[i - 1].created_at).toBeGreaterThanOrEqual(5 * 60_000);
    expect(q[1].text).toMatch(/\+4 تکرار جمع‌شده/);
    expect(rows(db)).toEqual([]);                                             // nothing in the user queue
    // next UTC day: allowed again, carrying the collapsed count
    const r = await monitorNotify(db, 'run_failed', 'x', Date.UTC(2026, 11, 12, 0, 1)); expect(r).toBe('queued');
    expect((db.db.prepare('SELECT text FROM monitor_outbox ORDER BY id DESC LIMIT 1').get() as any).text).toMatch(/تکرار جمع‌شده/);
  });
  it('the SAME ongoing condition every 15 min for 10 h ⇒ at most hourly, with the collapsed count', async () => {
    const db = new AppDb(':memory:'), res: string[] = [];
    for (let k = 0; k < 40; k++) res.push(await monitorNotify(db, 'run_failed', 'source_outage BTCUSDT', T0 + k * Q));
    expect(res.filter((r) => r === 'queued').length).toBe(10);
    expect((db.db.prepare('SELECT text FROM monitor_outbox ORDER BY id LIMIT 1 OFFSET 1').get() as any).text).toMatch(/\+3 تکرار جمع‌شده/);
  });
  it('drainMonitor sends only to the owner chat; 429 honoured; dry-run logs instead', async () => {
    const db = new AppDb(':memory:'), c = fake(T0); accept(db, A);
    await monitorNotify(db, 'run_failed', 'a', T0); await monitorNotify(db, 'latency_high', 'b', T0);
    const t = new FT(c.now, (n) => n === 0 ? { ok: false, status: 429, retryAfterSec: 3 } : { ok: true, status: 200 });
    expect(await drainMonitor(db, t, OWNER, c.now, c.sleep)).toBe(0);
    c.set(T0 + 3000); expect(await drainMonitor(db, t, OWNER, c.now, c.sleep)).toBe(2);
    expect(new Set(t.calls.map((x) => x.chat))).toEqual(new Set([OWNER]));
    const dir = mkdtempSync(path.join(tmpdir(), 'mon-')), f = path.join(dir, 'm.jsonl');
    expect(await monitorNotify(db, 'stale_data', 'c', T0, { dryRunLog: f })).toBe('logged'); expect(readFileSync(f, 'utf8')).toContain('stale_data');
  });
  it('run failure detection: unfinished run past lock_stale, or source errors in the last run', () => {
    const runs = [{ kind: 'run_start', runId: 1, at: 0 }, { kind: 'run_finish', runId: 1, at: 5 }, { kind: 'run_start', runId: 2, at: 1000 }];
    expect(runFailures(runs, [], 1000 + 5 * 60_000, 10)).toBeNull();
    expect(runFailures(runs, [], 1000 + 11 * 60_000, 10)).toMatch(/پایان نیافت/);
    expect(runFailures(runs.slice(0, 2), [{ runId: 1, kind: 'source_outage', asset: 'BTCUSDT' }, { runId: 1, kind: 'nobitex_unavailable' }], 10, 10)).toBe('آخرین اجرا: source_outage BTCUSDT');
  });
});

describe('A31 storage behind an interface (D1/KV-ready)', () => {
  it('fan-out, queue drain, stale guard, monitoring and the bot run unchanged on a fully ASYNC store (simulated remote adapter)', async () => {
    const real = new AppDb(':memory:');
    const asyncStore: any = new Proxy(real, { get(t, k) { const v = (t as any)[k]; return typeof v === 'function' ? (...a: unknown[]) => Promise.resolve().then(() => v.apply(t, a)) : v; } });
    accept(real, A, B); const c = fake(T0 + Q + 60_000), tr = new FT(c.now);
    const f = await fanout({ db: asyncStore, now: c.now(), dailyCap: 10, maxAgeMin: 30, events: [{ ev: ev(), message: formatAlert(ev()) }], format: (e) => formatAlert(e) });
    expect(f.queued).toBe(2);
    expect((await staleGuard(asyncStore, { stale: true, lagBars: {} }, c.now())).notices).toBe(2);
    expect(await monitorNotify(asyncStore, 'run_failed', 'x', c.now())).toBe('queued');
    const d = await drainQueue({ db: asyncStore, transport: tr, clock: c.now, sleep: c.sleep, holdAlerts: true });
    expect(d.sent).toBe(2);                                                   // the two pause notices; alerts held while stale
    expect(await drainMonitor(asyncStore, tr, OWNER, c.now, c.sleep)).toBe(1);
    const bd: BotDeps = { db: asyncStore, now: c.now, ownerUserId: OWNER, sendDirect: () => {} };
    await handleBotUpdate('admin', OWNER, upd(OWNER, '/halt', 1), bd); expect(real.halted()).toBe(true);
    await handleBotUpdate('user', A, upd(A, '/delete', 2), bd);
    const nonce = (real.db.prepare('SELECT nonce FROM pending_actions WHERE user_id=?').get(A) as any).nonce;
    await handleBotUpdate('user', A, cb(A, `del:${nonce}`, 3), bd);
    expect(real.subscriber(A)).toBeNull(); expect(rows(real, `user_id='${A}'`)).toEqual([]);
  });
});
