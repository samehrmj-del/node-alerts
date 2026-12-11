// v0.5 (A33–A38): architecture C — runner computes market events only and POSTs them HMAC-signed to the Worker; D1 adapter of AppStore
// (in-memory SQLite fake of the D1 API); Worker ingest / Telegram webhook / cron dispatch / owner no-run alarm; bundled runner;
// Actions minutes; Nobitex unit guard; POC/VA switch removed; privacy v2 (re-acceptance); beta-criteria-v3 metrics.
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import YAML from 'yaml';
import { FakeD1 } from './helpers/fake-d1.js';
import { D1Store, D1_USER_TABLES } from '../worker/src/d1-store.js';
import { handleFetch, handleScheduled, checkRunAlarm, deliver, type WorkerEnv, type Deps } from '../worker/src/app.js';
import { dispatchUrl } from '../worker/src/github.js';
import { AppDb, USER_TABLES } from '../src/node/app-db.js';
import { signBody, verifyBody, signedHeaders, REPLAY_WINDOW_MS, TS_HEADER, SIG_HEADER } from '../src/alert/ingest-auth.js';
import { assertNoUserData, validatePayload, billedMinutes, minutesReport, type IngestPayload } from '../src/alert/ingest-payload.js';
import { isAligned, latencyGroups, gapReport, betaV3Md, INSUFFICIENT_FA } from '../src/alert/beta-v3.js';
import { runGhaTick, runnerEnvGuard, outboxFile } from '../src/node/gha-runner.js';
import { files, readJsonl, type AlertFetchers } from '../src/node/alerts-runner.js';
import { tomanUnitCheck, NOBITEX_UNIT_MAX_DIFF_PCT } from '../src/alert/nobitex.js';
import { formatAlert, DISCLAIMER, bannedHits } from '../src/alert/format.js';
import { SWITCHES, EVENT_KEYS, settingsText, defaultSettings, parseSwitch } from '../src/alert/settings.js';
import { POLICY_VERSION, PRIVACY_FA, ACCEPT_CALLBACK } from '../src/alert/privacy.js';
import { fanout } from '../src/node/fanout.js';
import { drainQueue, type Transport, type TransportResult } from '../src/node/send-queue.js';
import { handleBotUpdate } from '../src/node/bot.js';
import { loadConfig, ROOT } from '../src/node/config.js';
import { openDb, getCandles } from '../src/node/db.js';
import { MS } from '../src/core/time.js';
import type { AlertEvent, ZoneInfo } from '../src/alert/engine.js';

const cfg: any = loadConfig(), Q = 15 * 60_000, T0 = Date.UTC(2026, 11, 11, 8, 0);
const SECRET = 'x'.repeat(40), OWNER = '700', A = '111', B = '222';
const Z = (low: number, high: number): ZoneInfo => ({ low, high, strength: 72, touches: 3, origin1h: true, sources: ['hvn'], parts: { volume: 20, touches: 18.75, origin_1h: 20, fresh: 15 } } as any);
const ev = (x: Partial<AlertEvent> = {}): AlertEvent => ({ key: 'k1', asset: 'BTCUSDT', type: 'node_reach', dir: 1, barTs: T0, asOf: T0 + Q, close: 92_700, atr: 210, zone: Z(92_480, 92_910),
  metrics: {}, profile: { poc: 92_600, vah: 92_900, val: 92_300 }, ctx: { trend1h: 1, trend4h: -1, adx1h: 24, atrRatio: 1 }, nextNode: null, ...x } as any);
const fake = (t0: number) => { let t = t0; return { now: () => t, sleep: async (ms: number) => { t += Math.max(1, ms); }, set: (v: number) => { t = v; }, adv: (ms: number) => { t += ms; } }; };
class FT implements Transport { readonly mode = 'telegram' as const; calls: { chat: string; text: string; at: number }[] = [];
  constructor(private clock: () => number, public f: (n: number) => TransportResult = () => ({ ok: true, status: 200 })) {}
  async send(chat: string, text: string) { this.calls.push({ chat, text, at: this.clock() }); return this.f(this.calls.length - 1); } }
const run = (id: number, finishedAt: number, lastTs: number, x: Partial<IngestPayload['run']> = {}): IngestPayload['run'] => ({ runId: id, ghRunId: 'g' + id, ghRunAttempt: 1, startedAt: finishedAt - 20_000,
  finishedAt, durationMs: 20_000, jobElapsedMs: 35_000, status: 'ok', newBars: { BTCUSDT: 1, PAXGUSDT: 1 }, lastBar: {}, lastTs: { BTCUSDT: lastTs, PAXGUSDT: lastTs }, events: 0, errors: 0, warnings: 0, nobitex: 'ok', ...x });
const payload = (r: IngestPayload['run'], events: AlertEvent[] = []): IngestPayload => ({ v: 1, run: { ...r, events: events.length }, events: events.map((e) => ({ key: e.key, asOf: e.asOf, status: 'ingested', message: formatAlert(e), ev: e })) });
function world(t0 = T0 + Q + 60_000, envX: Partial<WorkerEnv> = {}) {
  const d1 = new FakeD1(), c = fake(t0), t = new FT(c.now), gh: { url: string; init: any }[] = [];
  let ghStatus = 204;
  const env: WorkerEnv = { DB: d1, INGEST_HMAC_SECRET: SECRET, OWNER_CHAT_ID: OWNER, TELEGRAM_WEBHOOK_SECRET: 'whsec-123', TELEGRAM_BOT_TOKEN: 'test-token', BETA_OPEN: '1',
    GH_DISPATCH_TOKEN: 'gh-test', GH_OWNER: 'me', GH_REPO: 'alerts-private', ...envX };
  const deps: Deps = { now: c.now, sleep: c.sleep, transport: t, fetch: async (url: string, init: any) => { gh.push({ url, init }); return { ok: ghStatus < 300, status: ghStatus, json: async () => ({}) }; } };
  const store = new D1Store(d1, c.now);
  const post = async (p: unknown, opt: { secret?: string; ts?: number; body?: string } = {}) => {
    const body = opt.body ?? JSON.stringify(p), ts = opt.ts ?? c.now();
    const h = await signedHeaders(opt.secret ?? SECRET, body, ts);
    let after: Promise<unknown> | null = null;
    const res = await handleFetch(new Request('https://w.example/ingest', { method: 'POST', headers: h, body }), env, deps, (x) => { after = x; });
    if (after) await after;
    return res;
  };
  return { d1, c, t, gh, env, deps, store, post, setGh: (s: number) => { ghStatus = s; } };
}
const acceptD1 = async (s: D1Store, ...u: string[]) => { for (const x of u) { await s.allow(x, 1); await s.accept(x, POLICY_VERSION, 1); } };

describe('A33 HMAC-SHA256 ingest auth (body + timestamp, replay window)', () => {
  it('accepts a valid signature; rejects wrong secret, tampered body, missing headers, short secret and timestamps outside ±5 min', async () => {
    const body = '{"a":1}', ts = T0, sig = await signBody(SECRET, ts, body);
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    expect(await verifyBody(SECRET, String(ts), sig, body, ts + 1000)).toEqual({ ok: true });
    expect(await verifyBody(SECRET, String(ts), sig, body, ts + REPLAY_WINDOW_MS)).toEqual({ ok: true });
    expect(await verifyBody(SECRET, String(ts), sig, body, ts + REPLAY_WINDOW_MS + 1)).toEqual({ ok: false, reason: 'stale_ts' });
    expect(await verifyBody(SECRET, String(ts), sig, body, ts - REPLAY_WINDOW_MS - 1)).toEqual({ ok: false, reason: 'stale_ts' });
    expect(await verifyBody('y'.repeat(40), String(ts), sig, body, ts)).toEqual({ ok: false, reason: 'bad_sig' });
    expect(await verifyBody(SECRET, String(ts), sig, '{"a":2}', ts)).toEqual({ ok: false, reason: 'bad_sig' });
    expect(await verifyBody(SECRET, String(ts + 1), sig, body, ts)).toEqual({ ok: false, reason: 'bad_sig' });     // ts is signed
    expect(await verifyBody(SECRET, null, sig, body, ts)).toEqual({ ok: false, reason: 'missing_headers' });
    expect(await verifyBody('short', String(ts), sig, body, ts)).toEqual({ ok: false, reason: 'no_secret' });
    expect(await verifyBody(undefined, String(ts), sig, body, ts)).toEqual({ ok: false, reason: 'no_secret' });
    await expect(signBody('short', ts, body)).rejects.toThrow();
  });
});

describe('A33 payload carries market data only', () => {
  it('assertNoUserData / validatePayload reject user ids, chat ids, settings and bot tokens', () => {
    const p = payload(run(1, T0, T0), [ev()]);
    expect(() => assertNoUserData(p)).not.toThrow(); expect(validatePayload(p)).toBeNull();
    for (const bad of [{ ...p, users: ['1'] }, { ...p, run: { ...p.run, chat_id: 5 } }, { ...p, events: [{ ...p.events[0], userId: '1' }] }, { ...p, run: { ...p.run, ghRunId: '123456789:' + 'A'.repeat(35) } }]) {
      expect(() => assertNoUserData(bad)).toThrow(); expect(validatePayload(bad)).toBe('user_data');
    }
    expect(validatePayload({ v: 2 })).toBe('shape');
    expect(validatePayload({ ...p, events: [{ ...p.events[0], key: 'other' }] })).toBe('event');
  });
  it('runner env guard: refuses Telegram/user/dispatch variables; needs the /ingest URL and a ≥ 32-char secret', () => {
    const ok = { INGEST_URL: 'https://w.example/ingest', INGEST_HMAC_SECRET: SECRET };
    expect(runnerEnvGuard(ok)).toEqual({ url: ok.INGEST_URL, secret: SECRET });
    for (const k of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'OWNER_CHAT_ID', 'GH_DISPATCH_TOKEN', 'OWNER_CLAIM_SHA256']) expect(() => runnerEnvGuard({ ...ok, [k]: 'x' })).toThrow(/refuses/);
    expect(() => runnerEnvGuard({ ...ok, INGEST_HMAC_SECRET: 'short' })).toThrow();
    expect(() => runnerEnvGuard({ ...ok, INGEST_URL: 'https://w.example/other' })).toThrow();
  });
});

describe('A33 D1 adapter = AppStore semantics of AppDb (in-memory SQLite fake of the D1 API)', () => {
  it('worker/schema.sql is generated from sql/app.sql + sql/journal.sql + worker tables and is current; every AppDb table exists', async () => {
    const { d1Schema } = await import('../scripts/build-d1-schema.mjs' as any);
    expect(readFileSync(path.join(ROOT, 'worker/schema.sql'), 'utf8')).toBe(d1Schema());
    const t = (db: any) => (db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`).all() as any[]).map((r) => r.name).sort();
    const app = new AppDb(':memory:'), d1 = new FakeD1();
    expect(t(d1.raw)).toEqual([...t(app.db), 'gha_runs', 'market_events', 'owner_claim'].sort());
    expect(D1_USER_TABLES).toEqual(USER_TABLES);
  });
  it('same results as AppDb for subscribers, invites (cap, single use), revoke, pending, queue, flags, monitor, stats', async () => {
    const app = new AppDb(':memory:'), d = new D1Store(new FakeD1());
    const both = async (f: (s: any) => any) => { const a = await f(app), b = await f(d); expect(JSON.parse(JSON.stringify(b ?? null))).toEqual(JSON.parse(JSON.stringify(a ?? null))); return b; };
    await both((s) => s.ensureSubscriber(A, 1)); await both((s) => s.accept(A, POLICY_VERSION, 2)); await both((s) => s.subscriber(A));
    await both((s) => s.setSettings(A, { ...defaultSettings(), toman: false }, 3)); await both((s) => s.activeSubscribers()); await both((s) => s.acceptedCount(OWNER));
    // invites: codes are random → create in each, redeem, cap
    for (const s of [app, d] as any[]) {
      const c1 = await s.createCode(1), c2 = await s.createCode(1), c3 = await s.createCode(1);
      expect(await s.redeemCode(c1, B, 5, 2)).toBe(true); expect(await s.redeemCode(c1, '333', 5, 2)).toBe(false);        // single use
      expect(await s.redeemCode(c2, '333', 5, 2)).toBe(true); expect(await s.redeemCode(c3, '444', 5, 2)).toBe(false);     // cap 2 reached
      expect(await s.redeemCode(c3, B, 6, 2)).toBe(true);                                                                   // already allowlisted → allowed
      expect((await s.listInvites()).codes.filter((x: any) => x.used).length).toBe(3);
      expect(await s.revoke('nope', 7)).toBeNull(); expect(await s.revoke(OWNER, 7)).toBeNull();
    }
    await both((s) => s.isAllowlisted(B)); await both((s) => s.revoke(B, 8)); await both((s) => s.isAllowlisted(B));
    for (const s of [app, d] as any[]) { const n = await s.setPending(A, 'delete', 10); expect(await s.takePending(A, 'delete', 'bad', 11)).toBe(false);
      const m = await s.setPending(A, 'delete', 10); expect(await s.takePending(A, 'delete', m, 10 + 5 * 60_000)).toBe(true); expect(n).toMatch(/^[0-9a-f]{8}$/); }
    await both((s) => s.enqueue({ alertKey: 'e1', userId: A, text: 't', eventAt: 100, now: 100 })); await both((s) => s.enqueue({ alertKey: 'e1', userId: A, text: 't', eventAt: 100, now: 100 }));
    await both((s) => s.enqueue({ alertKey: 'r1', userId: A, kind: 'reply', text: 'r', buttons: [[{ text: 'x', callback_data: 'y' }]], eventAt: 100, now: 100 }));
    await both((s) => s.dueRows(100)); await both((s) => s.dueRows(100, 200, true)); await both((s) => s.nextDueAt()); await both((s) => s.alertsQueuedSince(A, 0));
    await both((s) => s.update(1, { status: 'sent', sent_at: 150, attempts: 1, last_error: null })); await both((s) => s.log({ queueId: 1, userId: A, kind: 'alert', at: 150, outcome: 'sent', http: 200, latencyMs: 50 }));
    await both((s) => s.sentAlertLatenciesOver(0, 10)); await both((s) => s.recipientsOf('e1')); await both((s) => s.blockUserQueue(A));
    await both((s) => s.setFlag('halt', '{}', 1)); await both((s) => s.halted()); await both((s) => s.setFlag('halt', null, 2)); await both((s) => s.halted());
    await both((s) => s.monitorEmit('x', 5, 'd')); await both((s) => s.monitorSuppress('x')); await both((s) => s.monitorState('x'));
    await both((s) => s.monitorEnqueue('x', 'txt', 5)); await both((s) => s.monitorDue(5)); await both((s) => s.monitorMark(1, { status: 'sent', attempts: 1, sent_at: 6 })); await both((s) => s.monitorDue(6));
    await both((s) => s.fanoutDone('e1')); await both((s) => s.markFanout('e1', 1, 1)); await both((s) => s.fanoutDone('e1'));
    await both((s) => s.journal.add({ userId: A, symbol: 'BTCUSDT', side: 'long', entry: 1, exit: 2, size: 1, fees: 0, sl: null, reason: 'r', openedAt: 1, closedAt: 2 }));
    await both((s) => s.journal.list(A)); await both((s) => s.stats(0, 1e15)); await both((s) => s.pruneLog(1e15));
  });
  it('/delete in one D1 batch removes every row holding the user id (all columns of all tables scanned); other users intact', async () => {
    const d1 = new FakeD1(), s = new D1Store(d1); await acceptD1(s, A, B);
    const code = await s.createCode(1); await s.redeemCode(code, A, 2);
    for (const u of [A, B]) { await s.enqueue({ alertKey: 'e', userId: u, text: 't', eventAt: 1, now: 1 }); await s.log({ queueId: 1, userId: u, kind: 'alert', at: 1, outcome: 'sent' });
      await s.journal.add({ userId: u, symbol: 'BTCUSDT', side: 'long', entry: 1, exit: 2, size: 1, fees: 0, sl: null, reason: '', openedAt: 1, closedAt: 2 }); await s.setPending(u, 'delete', 1); }
    await s.enqueue({ alertKey: `contact:${A}:9`, userId: OWNER, kind: 'contact', text: 'hi', eventAt: 1, now: 1 });
    const out = await s.deleteUser(A);
    expect(out.subscribers).toBe(1); expect(out.contact_messages).toBe(1); expect(out.invite_codes).toBe(1);
    for (const { name } of d1.raw.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as any[]) {
      const cols = (d1.raw.prepare(`PRAGMA table_info(${name})`).all() as any[]).map((c) => c.name);
      for (const c of cols) expect((d1.raw.prepare(`SELECT COUNT(*) n FROM ${name} WHERE CAST(${c} AS TEXT)=? OR CAST(${c} AS TEXT) LIKE ?`).get(A, `%:${A}:%`) as any).n, `${name}.${c}`).toBe(0);
    }
    expect((await s.subscriber(B))?.status).toBe('active'); expect((await s.journal.all(B)).length).toBe(1);
  });
  it('fan-out + 429-respecting send queue run unchanged on the D1 store', async () => {
    const s = new D1Store(new FakeD1()); await acceptD1(s, A, B);
    const c = fake(T0 + Q + 60_000), t = new FT(c.now, (n) => n === 0 ? { ok: false, status: 429, retryAfterSec: 7 } : { ok: true, status: 200 });
    const f = await fanout({ db: s, now: c.now(), dailyCap: 10, maxAgeMin: 30, events: [{ ev: ev(), message: formatAlert(ev()) }], format: (e) => formatAlert(e) });
    expect(f.queued).toBe(2);
    const r = await drainQueue({ db: s, transport: t, clock: c.now, sleep: c.sleep });
    expect(r).toMatchObject({ sent: 2, retries429: 1 });
    expect(t.calls[1].at - t.calls[0].at).toBeGreaterThanOrEqual(7000);           // retry_after honoured for every send
    expect(t.calls.every((x) => x.text.endsWith(DISCLAIMER))).toBe(true);
    expect((await fanout({ db: s, now: c.now(), dailyCap: 10, maxAgeMin: 30, events: [{ ev: ev(), message: null }], format: (e) => formatAlert(e) })).skippedDone).toBe(1);
  });
});

describe('A33 Worker /ingest → D1 → fan-out (user data only in the Worker)', () => {
  it('signed run is stored once, events fanned out once to accepted users; replays are idempotent; bad/stale signatures and user data rejected', async () => {
    const w = world(); await acceptD1(w.store, A, B, OWNER);
    const p = payload(run(1, w.c.now(), T0), [ev(), ev({ key: 'k2', asset: 'PAXGUSDT', close: 2650, zone: Z(2640, 2645) })]);
    const r1 = await w.post(p); expect(r1.status).toBe(200); expect(await r1.json()).toEqual({ ok: true, newRun: true, newEvents: 2 });
    expect(w.t.calls.filter((x) => x.text.includes('بیت‌کوین')).map((x) => x.chat).sort()).toEqual([OWNER, A, B].sort());   // owner is a normal subscriber now
    expect(w.t.calls.length).toBe(6);
    const r2 = await w.post(p); expect(await r2.json()).toEqual({ ok: true, newRun: false, newEvents: 0 });
    expect(w.t.calls.length).toBe(6);                                                                                     // no duplicate sends
    expect((await w.post(p, { secret: 'z'.repeat(40) })).status).toBe(401);
    expect((await w.post(p, { ts: w.c.now() - REPLAY_WINDOW_MS - 1 })).status).toBe(401);
    const bad = { ...p, run: { ...p.run, runId: 2 }, users: [A] };
    expect((await w.post(bad)).status).toBe(400);
    expect((await handleFetch(new Request('https://w.example/ingest', { method: 'POST', body: JSON.stringify(p) }), w.env, w.deps)).status).toBe(401);
    const runs = await w.store.runsBetween(0, 1e15); expect(runs.length).toBe(1); expect(runs[0]).toMatchObject({ durationMs: 20_000, jobElapsedMs: 35_000, billedMinutes: 1 });
  });
  it('stale-data guard from the ingested runner state: lag > 3 candles ⇒ nothing fanned out, one pause notice; fresh run ⇒ one resume', async () => {
    const w = world(); await acceptD1(w.store, A);
    await w.post(payload(run(1, w.c.now(), T0 - 5 * Q), [ev()]));
    const toA = () => w.t.calls.filter((x) => x.chat === A).map((x) => [...x.text][0]);
    expect(toA()).toEqual(['⏸']);
    expect(w.t.calls.some((x) => x.chat === OWNER && x.text.includes('داده کهنه'))).toBe(true);                       // owner monitoring lane
    await w.post(payload(run(2, w.c.now() + 1, T0 - 5 * Q))); expect(toA().length).toBe(1);                              // same outage → nothing new
    await w.post(payload(run(3, w.c.now() + 2, T0), [ev({ key: 'k3' })]));
    expect(toA()).toEqual(['⏸', '▶', '🔷', '🔷']);   // the event held during the outage (still < 30 min old) and the new one
  });
});

describe('A33/A35 cron: workflow_dispatch with the fine-grained token; owner alarm after 45 min without a completed run', () => {
  it('dispatches POST /repos/{owner}/{repo}/actions/workflows/alerts.yml/dispatches {ref} with the Worker secret; failure goes to the owner lane', async () => {
    const w = world();
    const s = await handleScheduled(w.env, w.deps);
    expect(s.dispatch).toEqual({ ok: true, status: 204 });
    expect(w.gh[0].url).toBe('https://api.github.com/repos/me/alerts-private/actions/workflows/alerts.yml/dispatches');
    expect(dispatchUrl({ token: 't', owner: 'me', repo: 'alerts-private', workflow: 'alerts.yml', ref: 'main' })).toBe(w.gh[0].url);
    expect(w.gh[0].init.method).toBe('POST'); expect(JSON.parse(w.gh[0].init.body)).toEqual({ ref: 'main' });
    expect(w.gh[0].init.headers.authorization).toBe('Bearer gh-test'); expect(w.gh[0].init.headers['x-github-api-version']).toBe('2022-11-28');
    w.setGh(403); w.c.adv(30 * 60_000);
    expect((await handleScheduled(w.env, w.deps)).dispatch).toEqual({ ok: false, status: 403 });
    expect(w.t.calls.some((x) => x.chat === OWNER && x.text.includes('workflow_dispatch') && x.text.includes('403'))).toBe(true);
    expect(JSON.stringify(w.t.calls)).not.toContain('gh-test');
  });
  it('exactly one alarm per outage, checked on each tick, then one recovery message after a completed run', async () => {
    const w = world(T0, { GH_DISPATCH_TOKEN: '' }); const o = () => w.t.calls.filter((x) => x.chat === OWNER && /🚨|✅ پایش/.test(x.text));
    expect(await checkRunAlarm(w.env, w.store, w.deps)).toBe('none');                       // first tick starts the watch
    await w.post(payload(run(1, w.c.now(), T0)));
    w.c.adv(44 * 60_000); expect(await checkRunAlarm(w.env, w.store, w.deps)).toBe('none');
    w.c.adv(2 * 60_000); expect(await checkRunAlarm(w.env, w.store, w.deps)).toBe('alarm');
    for (let k = 0; k < 6; k++) { w.c.adv(30 * 60_000); expect(await checkRunAlarm(w.env, w.store, w.deps)).toBe('none'); }   // 3 h outage → no repeat
    expect(o().length).toBe(1); expect(o()[0].text).toContain('46 دقیقه');
    await w.post(payload(run(2, w.c.now(), Math.floor(w.c.now() / Q) * Q - Q)));
    expect(await checkRunAlarm(w.env, w.store, w.deps)).toBe('recovery');
    expect(await checkRunAlarm(w.env, w.store, w.deps)).toBe('none');
    expect(o().map((x) => [...x.text][0])).toEqual(['🚨', '✅']);
    w.c.adv(50 * 60_000); expect(await checkRunAlarm(w.env, w.store, w.deps)).toBe('alarm');   // a new outage → a new single alarm
  });
  it('a failed alarm send is retried on the next tick (flag set only after success)', async () => {
    const w = world(T0); await checkRunAlarm(w.env, w.store, w.deps); w.c.adv(46 * 60_000);
    w.t.f = () => ({ ok: false, status: 500 }); expect(await checkRunAlarm(w.env, w.store, w.deps)).toBe('none');
    w.t.f = () => ({ ok: true, status: 200 }); w.c.adv(30 * 60_000); expect(await checkRunAlarm(w.env, w.store, w.deps)).toBe('alarm');
  });
});

describe('A33 Telegram webhook on the Worker reuses routeUpdate + the bot handler', () => {
  const tg = (w: ReturnType<typeof world>, u: unknown, secret = 'whsec-123') => {
    let after: Promise<unknown> | null = null;
    return handleFetch(new Request('https://w.example/telegram', { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': secret }, body: JSON.stringify(u) }), w.env, w.deps, (p) => { after = p; })
      .then(async (r) => { if (after) await after; return r; });
  };
  const msg = (uid: string, text: string, n: number) => ({ update_id: n, message: { chat: { id: Number(uid), type: 'private' }, from: { id: Number(uid) }, text } });
  it('secret header required; owner /start → accept → settings without the POC/VA switch; outsiders get the beta-closed reply', async () => {
    const w = world(T0, { BETA_OPEN: '0' });
    expect((await tg(w, msg(OWNER, '/start', 1), 'wrong')).status).toBe(401);
    expect((await tg(w, msg(OWNER, '/start', 1))).status).toBe(200);
    expect(w.t.calls.at(-1)!.text).toContain('می‌پذیرم');
    await tg(w, { update_id: 2, callback_query: { id: 'q', from: { id: Number(OWNER) }, data: ACCEPT_CALLBACK, message: { chat: { id: Number(OWNER), type: 'private' } } } });
    expect((await w.store.subscriber(OWNER))?.policyVersion).toBe(POLICY_VERSION);
    await tg(w, msg(OWNER, '/settings', 3)); const st = w.t.calls.at(-1)!.text;
    expect(st).not.toMatch(/POC|VAH|VAL|\bva\b/); expect(st).toContain('رسیدن به گره قوی');
    await tg(w, msg(B, '/start', 4)); expect(w.t.calls.at(-1)).toMatchObject({ chat: B }); expect(w.t.calls.at(-1)!.text).toContain('آزمایش بسته');
    expect(await w.store.subscriber(B)).toBeNull();
  });
});

describe('A34 bundled runner, run duration, Actions minutes', () => {
  let C: Record<string, any[]>;
  beforeAll(() => { const db = openDb(cfg.data.db_path), s = Date.UTC(2026, 0, 13);
    C = { BTCUSDT: getCandles(db, 'BTCUSDT', '15m', s - 70 * MS.day, s + 2 * MS.day), PAXGUSDT: getCandles(db, 'PAXGUSDT', '15m', s - 70 * MS.day, s + 2 * MS.day) }; db.close(); });
  const fx = (nb: any = { ok: true, usdtIrt: 100_000, btcIrt: 9.5e9, at: 0 }): AlertFetchers => ({ c15: async (a, from, to, now) => C[a].filter((k) => k.ts >= from && k.ts <= to && k.ts + Q <= now), nobitex: async () => nb });
  it('runner → signed POST → Worker (fake D1) end to end; payload has no user data; outbox retried after an ingest failure; gha_tick logged', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gha-')), now0 = Date.UTC(2026, 0, 13, 12, 3);
    const w = world(now0); await acceptD1(w.store, A);
    let down = false; const bodies: string[] = [];
    const ingestFetch = async (url: string, init: any) => { bodies.push(init.body); if (down) return { ok: false, status: 503, json: async () => ({}) };
      let after: Promise<unknown> | null = null; w.c.set(Number(init.headers[TS_HEADER]));
      const r = await handleFetch(new Request(url, init), w.env, w.deps, (p) => { after = p; }); if (after) await after; return r as any; };
    const tick = (now: number) => runGhaTick({ dir, cfg, news: [], now, fetchers: fx(), clock: () => now + 1500, ingest: { url: 'https://w.example/ingest', secret: SECRET, fetch: ingestFetch as any },
      gh: { runId: '99', runAttempt: '1', jobStartedMs: now - 20_000 } });
    const s1 = await tick(now0);
    expect(s1.posted).toBe(1); expect(s1.pendingOutbox).toBe(0); expect(s1.billedMinutes).toBe(1);
    for (const b of bodies) expect(() => assertNoUserData(JSON.parse(b))).not.toThrow();
    // A43: candle prices may contain the digits 111 — check for the user id as a standalone value only
    expect(bodies.join('')).not.toMatch(new RegExp(`(^|[^0-9.])${A}([^0-9.]|$)`));
    const p1 = JSON.parse(bodies[0]); expect(p1.nodes.BTCUSDT.nodes.length).toBeGreaterThan(0); expect(p1.run.jobElapsedMs).toBe(21_500);
    expect((await w.store.flag('nodes:BTCUSDT'))).toBeTruthy();
    // walk forward with the Worker down: payloads accumulate in the outbox, then all are delivered in order
    down = true; let t = now0, evs = 0;
    for (let k = 0; k < 6; k++) { t += 30 * 60_000; const s = await tick(t); evs += s.events; expect(s.pendingOutbox).toBe(k + 1); }
    down = false; t += 30 * 60_000; const s8 = await tick(t);
    expect(s8.posted).toBe(7); expect(s8.pendingOutbox).toBe(0); expect(readJsonl(outboxFile(dir))).toEqual([]);
    const runs = await w.store.runsBetween(0, 1e15); expect(runs.length).toBe(8);
    const ticks = readJsonl(files(dir).runs).filter((r) => r.kind === 'gha_tick'); expect(ticks.length).toBe(8);
    expect(ticks.every((r) => typeof r.durationMs === 'number' && r.billedMinutes >= 1)).toBe(true);
    expect(Number((w.d1.raw.prepare('SELECT COUNT(*) n FROM market_events').get() as any).n)).toBe(s1.events + evs + s8.events);
  }, 120_000);
  it('dist/alerts-gha.mjs is the committed single-file bundle of scripts/alerts-gha.ts (fresh build is byte-identical, no native deps)', async () => {
    const { bundleRunner } = await import('../scripts/build-runner.mjs' as any);
    const r = await bundleRunner(path.join(tmpdir(), 'x.mjs'), false);
    const committed = readFileSync(path.join(ROOT, 'dist/alerts-gha.mjs'), 'utf8');
    expect(r.outputFiles[0].text).toBe(committed);
    expect(committed).not.toMatch(/better-sqlite3|TELEGRAM_BOT_TOKEN"\]|chat_id/);
  }, 60_000);
  it('workflow: workflow_dispatch only (no schedule), concurrency group, timeout 2 min, secrets only from Actions secrets; wrangler.toml placeholders only', () => {
    const wf = YAML.parse(readFileSync(path.join(ROOT, '.github/workflows/alerts.yml'), 'utf8'));
    expect(Object.keys(wf.on)).toEqual(['workflow_dispatch']); expect(wf.concurrency.group).toBeTruthy();
    expect(wf.jobs.tick['timeout-minutes']).toBe(2);
    const txt = readFileSync(path.join(ROOT, '.github/workflows/alerts.yml'), 'utf8');
    expect(txt).not.toMatch(/schedule:|TELEGRAM|OWNER_CHAT|GH_DISPATCH/); expect(txt).toContain('node dist/alerts-gha.mjs');
    const wr = readFileSync(path.join(ROOT, 'worker/wrangler.toml'), 'utf8');
    expect(wr).toContain('crons = ["*/15 * * * *"]'); expect(wr).toContain('"<D1_DATABASE_ID>"');
    expect(wr).not.toMatch(/token\s*=|secret\s*=|[0-9a-f]{32}/i);
  });
  it('worker bundles for a neutral (non-Node) platform — no node: builtins', async () => {
    const r = await build({ entryPoints: [path.join(ROOT, 'worker/src/index.ts')], bundle: true, write: false, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], logLevel: 'silent' });
    expect(r.outputFiles[0].text).not.toMatch(/from\s+["']node:/);
  });
  it('worker config.gen.ts equals the locked config.yaml values', async () => {
    const { workerConfigTs } = await import('../scripts/build-worker-config.mjs' as any);
    expect(readFileSync(path.join(ROOT, 'worker/src/config.gen.ts'), 'utf8')).toBe(workerConfigTs());
  });
  it('billed minutes = ceil(duration / 60 s) per run; monthly sum + projection vs the 2000-min quota and the v3 limit', () => {
    expect([billedMinutes(1), billedMinutes(59_999), billedMinutes(60_000), billedMinutes(60_001)]).toEqual([1, 1, 1, 2]);
    const rows = Array.from({ length: 480 }, (_, k) => ({ runId: k, finishedAt: Date.UTC(2027, 0, 1) + k * 30 * 60_000, durationMs: 40_000, jobElapsedMs: k % 10 === 0 ? 70_000 : 45_000 }));
    const r = minutesReport(rows, '2027-01', Date.UTC(2027, 0, 11));
    expect(r.runs).toBe(480); expect(r.billedMinutes).toBe(480 + 48); expect(r.daysElapsed).toBe(10);
    expect(r.projectedMinutes).toBe(Math.round(528 / 10 * 31)); expect(r.overBetaLimit).toBe(false);
    expect(minutesReport(rows, '2027-02', Date.UTC(2027, 1, 2)).runs).toBe(0);
    const heavy = minutesReport(rows.map((x) => ({ ...x, jobElapsedMs: 130_000 })), '2027-01', Date.UTC(2027, 0, 11));
    expect(heavy.overBetaLimit).toBe(true);
  });
});

describe('A36 Nobitex unit guard (3 %)', () => {
  it('tomanUnitCheck: both sides of 3 %; missing BTCIRT is unverifiable', () => {
    expect(NOBITEX_UNIT_MAX_DIFF_PCT).toBe(3);
    expect(tomanUnitCheck(100_000 * 1.0299 * 100_000, 100_000, 100_000).ok).toBe(true);
    expect(tomanUnitCheck(100_000 * 0.9701 * 100_000, 100_000, 100_000).ok).toBe(true);
    expect(tomanUnitCheck(100_000 * 1.0301 * 100_000, 100_000, 100_000)).toMatchObject({ ok: false, reason: 'unit_mismatch' });
    expect(tomanUnitCheck(100_000 * 0.9699 * 100_000, 100_000, 100_000)).toMatchObject({ ok: false, reason: 'unit_mismatch' });
    expect(tomanUnitCheck(100_000 * 10 * 100_000, 100_000 * 10, 100_000 / 10)).toMatchObject({ ok: false });       // rial-vs-toman style error
    expect(tomanUnitCheck(null, 100_000, 100_000)).toMatchObject({ ok: false, reason: 'unverifiable' });
  });
  it('runner: > 3 % ⇒ Toman line AND bubble line dropped + warning logged; ≤ 3 % ⇒ both shown', async () => {
    const db = openDb(cfg.data.db_path), s = Date.UTC(2026, 0, 13);
    const C = { BTCUSDT: getCandles(db, 'BTCUSDT', '15m', s - 70 * MS.day, s + 2 * MS.day), PAXGUSDT: getCandles(db, 'PAXGUSDT', '15m', s - 70 * MS.day, s + 2 * MS.day) } as Record<string, any[]>; db.close();
    const { runAlerts } = await import('../src/node/alerts-runner.js'); const { CollectSender } = await import('../src/alert/sender.js');
    const go = async (ratio: number) => {
      const dir = mkdtempSync(path.join(tmpdir(), 'nb-')), sender = new CollectSender();
      const c15 = async (a: string, from: number, to: number, now: number) => C[a].filter((k) => k.ts >= from && k.ts <= to && k.ts + Q <= now);
      const at = (now: number) => C.BTCUSDT.filter((k) => k.ts + Q <= now).at(-1).c;
      for (let now = s + 3 * MS.minute; now < s + 40 * MS.hour; now += 30 * MS.minute) {
        await runAlerts({ dir, cfg, news: [], now, sender, clock: () => now + 1000, fetchers: { c15, nobitex: async () => ({ ok: true, usdtIrt: 100_000, btcIrt: at(now) * 100_000 * ratio, at: now }) } });
      }
      return { msgs: sender.items.map((x) => x.text), dir, warns: readJsonl(files(dir).errors).filter((r) => r.kind === 'nobitex_unit_guard') };
    };
    const ok = await go(1.02), bad = await go(1.04), low = await go(0.95);
    expect(ok.msgs.length).toBeGreaterThan(0); expect(ok.msgs.some((m) => m.startsWith('🔷'))).toBe(true);
    expect(ok.msgs.every((m) => m.includes('تومان'))).toBe(true); expect(ok.msgs.some((m) => m.includes('حباب'))).toBe(true); expect(ok.warns).toEqual([]);
    for (const r of [bad, low]) {
      expect(r.msgs.length).toBe(ok.msgs.length);
      expect(r.msgs.some((m) => m.includes('تومان') || m.includes('حباب') || m.includes('💱'))).toBe(false);
      expect(r.msgs.every((m) => m.endsWith(DISCLAIMER) && !bannedHits(m).length)).toBe(true);
      expect(r.warns.length).toBeGreaterThan(0); expect(r.warns[0]).toMatchObject({ level: 'warn', reason: 'unit_mismatch' });
    }
  }, 120_000);
});

describe('A37 POC/VA switch removed; POC/VAH/VAL still displayed; privacy v2 forces re-acceptance', () => {
  it('no va switch anywhere in the user interface; crossing events never delivered; POC line still in messages', () => {
    expect(SWITCHES as readonly string[]).not.toContain('va'); expect(EVENT_KEYS as readonly string[]).not.toContain('va');
    expect(parseSwitch('va')).toBeNull(); expect(parseSwitch('poc')).toBeNull();
    expect(settingsText(defaultSettings())).not.toMatch(/POC|VAH|VAL|\bva\b/);
    const html = readFileSync(path.join(ROOT, 'web/alerts-app/index.html'), 'utf8'); expect(html).not.toMatch(/\bva: '/);
    expect(formatAlert(ev())).toContain('POC: ');
    expect(cfg.alerts.value_area_events).toBe(false);
  });
  it('privacy v2: architecture C described, no EU-server claim, version bumped; v1 acceptors get no alerts and must accept again', async () => {
    expect(POLICY_VERSION).toBe('privacy-fa-v2-2026-12-11');
    expect(PRIVACY_FA).not.toMatch(/اتحادیه اروپا/); expect(PRIVACY_FA).toMatch(/GitHub Actions/); expect(PRIVACY_FA).toMatch(/آمریکا/);
    expect(PRIVACY_FA).toMatch(/Cloudflare Worker/); expect(PRIVACY_FA).toMatch(/Binance/); expect(PRIVACY_FA).toMatch(/Nobitex/);
    expect(readFileSync(path.join(ROOT, 'docs/privacy-fa.md'), 'utf8').trim()).toBe(PRIVACY_FA);
    const db = new AppDb(':memory:'); db.allow(A, 1); db.accept(A, 'privacy-fa-v1-2026-12-11', 1); db.allow(B, 1); db.accept(B, POLICY_VERSION, 1);
    const f = await fanout({ db, now: T0 + Q + 60_000, dailyCap: 10, maxAgeMin: 30, events: [{ ev: ev(), message: formatAlert(ev()) }], format: (e) => formatAlert(e) });
    expect(f.filtered.policy_outdated).toBe(1); expect(f.queued).toBe(1);
    await handleBotUpdate('user', A, { update_id: 5, message: { chat: { id: 111, type: 'private' }, from: { id: 111 }, text: '/start' } }, { db, now: () => T0, ownerUserId: OWNER, sendDirect: () => {} });
    const r = (db.db.prepare(`SELECT * FROM send_queue WHERE user_id=? AND kind='reply'`).all(A) as any[]).at(-1);
    expect(JSON.parse(r.buttons)[0][0].callback_data).toBe(ACCEPT_CALLBACK);
  });
});

describe('A32 beta-criteria-v3 metrics in alerts:report', () => {
  it('aligned = candle closing at :00/:30 UTC; medians only with n ≥ 30 per group; gaps bucketed; n-independent part separate', () => {
    expect(isAligned(Date.UTC(2027, 0, 1, 10, 0))).toBe(true); expect(isAligned(Date.UTC(2027, 0, 1, 10, 30))).toBe(true);
    expect(isAligned(Date.UTC(2027, 0, 1, 10, 15))).toBe(false); expect(isAligned(Date.UTC(2027, 0, 1, 10, 45))).toBe(false);
    const al = Array.from({ length: 30 }, (_, k) => ({ asOf: Date.UTC(2027, 0, 1, k % 24, 30), latencyMs: 120_000 + k }));
    const na = Array.from({ length: 29 }, (_, k) => ({ asOf: Date.UTC(2027, 0, 1, k % 24, 45), latencyMs: 900_000 }));
    const g = latencyGroups([...al, ...na]);
    expect(g.aligned).toMatchObject({ n: 30, verdict: 'pass' }); expect(g.nonAligned).toMatchObject({ n: 29, medianMs: null, verdict: 'insufficient' });
    expect(latencyGroups(al.map((x) => ({ ...x, latencyMs: 180_000 }))).aligned.verdict).toBe('fail');          // < 3 min is strict
    const from = Date.UTC(2027, 0, 1), runs = Array.from({ length: 100 }, (_, k) => from + (k + 1) * 30 * 60_000);
    expect(gapReport('BTCUSDT', runs, from, runs.at(-1)!)).toMatchObject({ runs: 100, over90: 0, soft45to90: 0, verdict: 'pass' });
    const holes = runs.filter((_, k) => ![10, 20, 30].includes(k));                                                 // three 60-min gaps = 3.09 % of 97 runs
    expect(gapReport('BTCUSDT', holes, from, runs.at(-1)!)).toMatchObject({ soft45to90: 3, verdict: 'fail' });
    expect(gapReport('BTCUSDT', runs.filter((_, k) => ![10, 20].includes(k)), from, runs.at(-1)!)).toMatchObject({ soft45to90: 2, verdict: 'pass' });
    expect(gapReport('BTCUSDT', runs.filter((_, k) => ![10, 11, 12].includes(k)), from, runs.at(-1)!)).toMatchObject({ over90: 1, verdict: 'fail' });
    const md = betaV3Md({ from, to: runs.at(-1)!, sent: [...al, ...na], assets: ['BTCUSDT'], runs: runs.map((t) => ({ finishedAt: t, durationMs: 40_000, processed: ['BTCUSDT'] })),
      duplicates: 0, bannedText: 0, sendOk: 100, sendFailedExcl403: 0, months: [{ month: '2027-01', billedMinutes: 100, projectedMinutes: 1500 }] }).join('\n');
    expect(md.indexOf('مستقل از n')).toBeLessThan(md.indexOf('وابسته به n'));
    expect(md).toContain(INSUFFICIENT_FA); expect(md).toContain('هشدار تکراری: 0 ✅');
  });
  it('alerts:report daily file contains the v3 section from the local run log', async () => {
    const { buildReport } = await import('../src/node/alerts-report.js');
    const dir = mkdtempSync(path.join(tmpdir(), 'rep-'));
    writeFileSync(files(dir).runs, [1, 2, 3].map((k) => JSON.stringify({ kind: 'run_finish', runId: T0 + k, at: T0 + k * 30 * 60_000, durationMs: 30_000, newBars: { BTCUSDT: 2, PAXGUSDT: 2 } }))
      .concat([JSON.stringify({ kind: 'gha_tick', runId: T0 + 1, at: T0 + 30 * 60_000, durationMs: 31_000, jobElapsedMs: 50_000 })]).join('\n') + '\n');
    const md = buildReport(dir, '2026-12-11');
    expect(md).toContain('معیارهای بتا v3'); expect(md).toContain('شکاف BTCUSDT'); expect(md).toContain(INSUFFICIENT_FA);
  });
});
