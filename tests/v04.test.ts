// v0.4 (A21–A25): closed-beta access router, per-user settings + fan-out, persistent rate-limited send queue (fake clock), /stop,
// /delete completeness, admin isolation, privacy/start texts, locked thresholds.
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { AppDb, USER_TABLES } from '../src/node/app-db.js';
import { accessFromEnv, classify, routeUpdate, startLongPolling, BetaReplyLimiter, type TgUpdate, type IgnoredLog, type Role } from '../src/alert/receive.js';
import { defaultSettings, wantsEvent, inQuietHours, parseQuiet, setSwitch, normalizeSettings } from '../src/alert/settings.js';
import { fanout, eventsFromLog, withoutToman } from '../src/node/fanout.js';
import { drainQueue, type Transport, type TransportResult } from '../src/node/send-queue.js';
import { handleBotUpdate, privacyPlain, type BotDeps } from '../src/node/bot.js';
import { handleApi } from '../src/alert/api.js';
import { signInitData } from '../src/alert/webapp-auth.js';
import { PRIVACY_FA, POLICY_VERSION, startText, BETA_CLOSED_FA, ACCEPT_CALLBACK } from '../src/alert/privacy.js';
import { formatAlert, DISCLAIMER } from '../src/alert/format.js';
import type { AlertEvent, ZoneInfo } from '../src/alert/engine.js';
import { loadConfig, ROOT } from '../src/node/config.js';

const cfg: any = loadConfig();
const Q = 15 * 60_000, T0 = Date.UTC(2026, 11, 11, 8, 0);
const Z = (low: number, high: number, strength = 72): ZoneInfo => ({ low, high, strength, touches: 3, origin1h: true, sources: ['hvn'], parts: { volume: 20, touches: 18.75, origin_1h: 20, fresh: 15 } });
const ev = (extra: Partial<AlertEvent> = {}): AlertEvent => ({ key: 'k1', asset: 'BTCUSDT', type: 'node_reach', dir: 1, barTs: T0, asOf: T0 + Q, close: 92_700, atr: 210,
  zone: Z(92_480, 92_910), metrics: {}, profile: { poc: 91_850, vah: 92_900, val: 90_700 }, ctx: { trend1h: 1, trend4h: -1, adx1h: 24, atrRatio: 1 }, nextNode: null, ...extra });
const TOMAN = { usdtIrt: 100_000, btcIrt: 9_300_000_000, premiumPct: 0.3, flagPct: 0.5 };
const msg = (e: AlertEvent, toman = true) => formatAlert(e, { toman: toman ? TOMAN : null });
const OWNER = '700', A = '111', B = '222', C = '333';
const upd = (uid: string | null, text: string, n = 1, type = 'private'): TgUpdate =>
  ({ update_id: n, message: { chat: { id: uid === null ? 1 : Number(uid), type }, ...(uid === null ? {} : { from: { id: Number(uid), first_name: 'Name' } }), text } });
const cb = (uid: string, data: string, n = 1): TgUpdate => ({ update_id: n, callback_query: { id: 'q' + n, from: { id: Number(uid) }, data, message: { chat: { id: Number(uid), type: 'private' } } } });
function accepted(db: AppDb, ...uids: string[]) { for (const u of uids) { db.allow(u, 1); db.accept(u, POLICY_VERSION, 1); } }
/** Fake clock + sleep. */
const fakeClock = (start: number) => { let t = start; return { now: () => t, sleep: async (ms: number) => { t += Math.max(1, ms); }, adv: (ms: number) => { t += ms; } }; };
class FakeTransport implements Transport {
  readonly mode = 'telegram' as const; calls: { chatId: string; at: number; text: string }[] = [];
  constructor(private clock: () => number, private script: (chatId: string, n: number) => TransportResult = () => ({ ok: true, status: 200 })) {}
  async send(chatId: string, text: string) { const n = this.calls.filter((c) => c.chatId === chatId).length; this.calls.push({ chatId, at: this.clock(), text }); return this.script(chatId, n); }
}
const queued = (db: AppDb, uid?: string) => db.db.prepare(`SELECT * FROM send_queue ${uid ? 'WHERE user_id=?' : ''} ORDER BY id`).all(...(uid ? [uid] : [])) as any[];

describe('A21 closed-beta access router', () => {
  it('needs a numeric OWNER_CHAT_ID; BETA_OPEN defaults to 0', async () => {
    expect(() => accessFromEnv({})).toThrow(/OWNER_CHAT_ID/);
    expect(() => accessFromEnv({ OWNER_CHAT_ID: 'x' })).toThrow(/OWNER_CHAT_ID/);
    expect(accessFromEnv({ OWNER_CHAT_ID: OWNER })).toEqual({ ownerChatId: OWNER, ownerUserId: OWNER, betaOpen: false, betaCap: 20 });
    expect(accessFromEnv({ OWNER_CHAT_ID: OWNER, BETA_OPEN: 'yes' }).betaOpen).toBe(false);
    expect(accessFromEnv({ OWNER_CHAT_ID: OWNER, BETA_OPEN: '1' }).betaOpen).toBe(true);
    let called = 0;
    await expect(startLongPolling({ env: { TELEGRAM_BOT_TOKEN: 'x' }, store: new AppDb(':memory:'), fetch: async () => { called++; return { ok: true, status: 200, json: async () => ({}) }; },
      handle: () => {}, logIgnored: () => {}, maxPolls: 1 })).rejects.toThrow(/OWNER_CHAT_ID/);
    expect(called).toBe(0);
  });
  it('owner = admin; BETA_OPEN=0 → everyone else (even invited) beta-closed; BETA_OPEN=1 → invited = user; single-use codes', async () => {
    const db = new AppDb(':memory:'); db.allow(A, 1);
    const closed = accessFromEnv({ OWNER_CHAT_ID: OWNER }), open = accessFromEnv({ OWNER_CHAT_ID: OWNER, BETA_OPEN: '1' });
    expect(await classify(closed, db, upd(OWNER, '/start'), 5)).toEqual({ role: 'admin', uid: OWNER });
    expect(await classify(closed, db, upd(A, '/start'), 5)).toMatchObject({ role: null, reason: 'beta_closed' });
    expect(await classify(open, db, upd(A, '/start'), 5)).toEqual({ role: 'user', uid: A });
    expect(await classify(open, db, upd(B, '/start'), 5)).toMatchObject({ role: null, reason: 'beta_closed' });
    expect(await classify(open, db, upd(B, '/start x', 1, 'group'), 5)).toMatchObject({ role: null, reason: 'not_private' });
    expect(await classify(open, db, upd(null, '/start'), 5)).toMatchObject({ role: null, reason: 'no_user' });
    const code = db.createCode(5);
    expect(await classify(closed, db, upd(B, `/start ${code}`), 6)).toMatchObject({ role: null });          // closed beta: codes not redeemable
    expect(await classify(open, db, upd(B, `/start ${code}`), 6)).toEqual({ role: 'user', uid: B });
    expect(await classify(open, db, upd(C, `/start ${code}`), 7)).toMatchObject({ role: null, reason: 'beta_closed' });   // single use
    expect(db.isAllowlisted(B)).toBe(true);
    const c2 = db.createCode(8); expect(db.revoke(c2, 9)).toBe('code');
    expect(await classify(open, db, upd(C, `/start ${c2}`), 10)).toMatchObject({ role: null });
    expect(db.revoke(A, 11)).toBe('user');
    expect(await classify(open, db, upd(A, '/start'), 12)).toMatchObject({ role: null, reason: 'beta_closed' });
  });
  it('beta-closed reply: polite Persian text, rate-limited per user and globally, nothing of the message logged', async () => {
    const db = new AppDb(':memory:'), logs: IgnoredLog[] = [], replies: string[] = [], handled: string[] = [];
    const d = { access: accessFromEnv({ OWNER_CHAT_ID: OWNER, BETA_OPEN: '1' }), store: db, limiter: new BetaReplyLimiter(86_400_000, 2, 3_600_000),
      handle: (r: Role, uid: string) => { handled.push(`${r}:${uid}`); }, replyBetaClosed: (chat: string, t: string) => { replies.push(`${chat}:${t}`); }, logIgnored: (l: IgnoredLog) => logs.push(l) };
    let t = 1000; const now = () => t;
    expect(await routeUpdate({ ...d, now }, upd(B, 'سلام secret text', 1))).toBe('beta_closed');
    expect(await routeUpdate({ ...d, now }, upd(B, 'again', 2))).toBe('beta_closed');                      // same user within 24 h → no 2nd reply
    expect(await routeUpdate({ ...d, now }, upd(C, 'hi', 3))).toBe('beta_closed');
    expect(await routeUpdate({ ...d, now }, upd('444', 'hi', 4))).toBe('beta_closed');                   // global cap 2/h reached
    expect(await routeUpdate({ ...d, now }, upd(OWNER, '/health', 5))).toBe('admin');
    expect(replies).toEqual([`${B}:${BETA_CLOSED_FA}`, `${C}:${BETA_CLOSED_FA}`]);
    expect(logs.map((l) => l.reason)).toEqual(['beta_closed', 'beta_closed_rate_limited', 'beta_closed', 'beta_closed_rate_limited']);
    expect(JSON.stringify(logs)).not.toMatch(/سلام|secret|again|Name|222|333|444/);
    t += 86_400_000;
    expect(await routeUpdate({ ...d, now }, upd(B, 'x', 6))).toBe('beta_closed'); expect(replies.length).toBe(3);
    expect(handled).toEqual([`admin:${OWNER}`]);
    expect(queued(db)).toEqual([]);                                                                       // non-users leave no queue row
  });
  it('long-polling stub: stranger gets exactly one beta-closed sendMessage, invited user reaches the handler', async () => {
    const db = new AppDb(':memory:'); db.allow(A, 1);
    const calls: { m: string; body: any }[] = [], served: string[] = [];
    const r = await startLongPolling({ env: { OWNER_CHAT_ID: OWNER, TELEGRAM_BOT_TOKEN: 'test-not-a-token', BETA_OPEN: '1' }, store: db, maxPolls: 1,
      fetch: async (url, init: any) => { calls.push({ m: url.split('/').pop()!, body: JSON.parse(init.body) });
        return { ok: true, status: 200, json: async () => ({ ok: true, result: [upd(A, '/start', 10), upd(B, 'hello', 11), upd(B, 'hello2', 12)] }) }; },
      handle: (role, uid) => { served.push(`${role}:${uid}`); }, logIgnored: () => {} });
    expect(r).toEqual({ polls: 1, served: 1, ignored: 2 }); expect(served).toEqual([`user:${A}`]);
    expect(calls.map((c) => c.m)).toEqual(['getUpdates', 'sendMessage']);
    expect(calls[1].body).toEqual({ chat_id: B, text: BETA_CLOSED_FA });
  });
});

describe('A22 per-user settings and fan-out (computation shared once per event)', () => {
  it('settings: on/off only, quiet hours on the Tehran clock (wrap midnight), POC/VA events default off', () => {
    const s = defaultSettings();
    expect('va' in s.events).toBe(false); expect(s.toman)   // A37: no POC/VA crossing switch any more; crossing events always off
   .toBe(true); expect(s.symbols).toEqual({ BTCUSDT: true, PAXGUSDT: true });
    expect(wantsEvent(s, { asset: 'BTCUSDT', type: 'va_exit' }, T0)).toEqual({ ok: false, reason: 'event_off' });
    expect(wantsEvent(s, { asset: 'BTCUSDT', type: 'node_reach_live' }, T0)).toEqual({ ok: true });
    expect(wantsEvent(setSwitch(s, 'PAXGUSDT', false), { asset: 'PAXGUSDT', type: 'retest' }, T0)).toEqual({ ok: false, reason: 'symbol_off' });
    const q = parseQuiet('23:00-07:00');
    expect(inQuietHours(q, Date.UTC(2026, 11, 11, 19, 30))).toBe(true);    // 23:00 Tehran
    expect(inQuietHours(q, Date.UTC(2026, 11, 11, 3, 29))).toBe(true);     // 06:59 Tehran
    expect(inQuietHours(q, Date.UTC(2026, 11, 11, 3, 30))).toBe(false);    // 07:00 Tehran
    expect(inQuietHours(parseQuiet('۱۲:۰۰-۱۳:۰۰'), Date.UTC(2026, 6, 1, 8, 45))).toBe(true);   // summer: still +03:30
    expect(() => parseQuiet('25:00-07:00')).toThrow(); expect(parseQuiet('off')).toBeNull();
    expect(normalizeSettings({ symbols: { BTCUSDT: 'yes' }, strong_node_min: 10, events: { va: true } })).toEqual(defaultSettings());   // A37: legacy va switch dropped
    expect(wantsEvent({ ...s, events: { ...s.events, va: true } as any }, { asset: 'BTCUSDT', type: 'va_poc_cross' }, T0)).toEqual({ ok: false, reason: 'event_off' });
  });
  it('fan-out: each user gets only what their switches allow; Toman variant; per-user locked daily cap; owner excluded; idempotent', async () => {
    const db = new AppDb(':memory:'); accepted(db, A, B, C, OWNER);
    db.setSettings(B, { ...setSwitch(defaultSettings(), 'PAXGUSDT', false), toman: false }, 2);
    db.setSettings(C, { ...setSwitch(defaultSettings(), 'node_reach', false), events: { ...setSwitch(defaultSettings(), 'node_reach', false).events, va: true } as any }, 2);   // legacy va:true has no effect (A37)
    db.accept('555', POLICY_VERSION, 1); db.setStatus('555', 'stopped', 2);
    const e1 = ev({ key: 'e1' }), e2 = ev({ key: 'e2', asset: 'PAXGUSDT', close: 2650.5, type: 'node_breakout', zone: Z(2640, 2645) }), e3 = ev({ key: 'e3', type: 'va_exit', zone: undefined, level: { name: 'VAH', price: 92_900 } });
    let formats = 0;
    const run = (events: AlertEvent[], now = T0 + Q + 60_000) => fanout({ db, now, dailyCap: cfg.alerts.daily_cap, maxAgeMin: cfg.alerts.max_alert_age_min, excludeUserIds: [OWNER],
      events: events.map((e) => ({ ev: e, message: e.key === 'e1' ? msg(e) : null })), format: (e) => { formats++; return msg(e, false); } });
    const s = await run([e1, e2, e3]);
    expect(formats).toBe(2);                                                           // one format per event without a stored message, shared by all
    const rows = queued(db).map((r) => `${r.alert_key}>${r.user_id}`).sort();
    expect(rows).toEqual(['e1>111', 'e1>222', 'e2>111', 'e2>333'].sort());   // B: PAXG off; C: reach off; VA crossing events never delivered (A37)
    expect(s.filtered).toMatchObject({ excluded: 3, symbol_off: 1, event_off: 4 });
    const tB = queued(db, B)[0].text, tA = queued(db, A).find((r) => r.alert_key === 'e1').text;
    expect(tA).toContain('💱'); expect(tB).not.toContain('💱'); expect(tB).toBe(withoutToman(tA));
    expect(queued(db).every((r) => r.text.endsWith(DISCLAIMER))).toBe(true);
    expect(await run([e1, e2, e3])).toMatchObject({ skippedDone: 3, queued: 0 });          // rerun → nothing new
    expect(db.enqueue({ alertKey: 'e1', userId: A, text: 'dup', eventAt: 1, now: 2 })).toBe(false);   // UNIQUE(alert_key, user_id)
    // per-user daily cap = locked cfg.alerts.daily_cap (10)
    const many = Array.from({ length: 12 }, (_, k) => ev({ key: 'm' + k, asOf: T0 + Q + k }));
    const r2 = await run(many, T0 + Q + 120_000);
    expect(queued(db, A).length).toBe(cfg.alerts.daily_cap); expect(r2.filtered.daily_cap).toBeGreaterThan(0);
    // stale events (> max_alert_age_min) are never fanned out
    expect(await run([ev({ key: 'old', asOf: T0 - 3_600_000 })])).toMatchObject({ skippedStale: 1, queued: 0 });
  });
  it('quiet hours suppress at fan-out time', async () => {
    const db = new AppDb(':memory:'); accepted(db, A);
    db.setSettings(A, { ...defaultSettings(), quiet: parseQuiet('11:00-12:00') }, 2);   // T0+Q+1m = 08:16 UTC = 11:46 Tehran
    const s = await fanout({ db, now: T0 + Q + 60_000, dailyCap: 10, maxAgeMin: 30, events: [{ ev: ev(), message: msg(ev()) }], format: (e) => msg(e) });
    expect(s.filtered.quiet_hours).toBe(1); expect(queued(db)).toEqual([]);
  });
  it('events come from the runner log once per key (runner unchanged); suppressed_stale / intrabar-suppressed are not fanned out', () => {
    const rows = [{ kind: 'event', key: 'a', status: 'dry_run', event: ev({ key: 'a' }), message: 'm' }, { kind: 'event', key: 'a', status: 'dry_run', event: ev({ key: 'a' }) },
      { kind: 'event', key: 'b', status: 'suppressed_stale', event: ev({ key: 'b' }) }, { kind: 'event', key: 'c', status: 'suppressed_by_intrabar', event: ev({ key: 'c' }) },
      { kind: 'event', key: 'd', status: 'suppressed_cap', event: ev({ key: 'd' }) }, { kind: 'event_retry', key: 'e', status: 'sent', event: ev({ key: 'e' }) }];
    expect(eventsFromLog(rows).map((x) => x.ev.key)).toEqual(['a', 'd']);
  });
});

describe('A22 persistent send queue (fake clock)', () => {
  const mk = (n: number, users: string[], at: number) => { const db = new AppDb(':memory:'); accepted(db, ...users);
    for (const u of users) for (let k = 0; k < n; k++) db.enqueue({ alertKey: `k${k}`, userId: u, text: `t${k}`, eventAt: at, now: at }); return db; };
  it('≤ 1 msg/s per chat and ≤ 25 msg/s overall', async () => {
    const users = Array.from({ length: 60 }, (_, k) => String(1000 + k)), c = fakeClock(T0), db = mk(2, users, T0), tr = new FakeTransport(c.now);
    const s = await drainQueue({ db, transport: tr, clock: c.now, sleep: c.sleep });
    expect(s.sent).toBe(120);
    for (const u of users) { const t = tr.calls.filter((x) => x.chatId === u).map((x) => x.at); expect(t[1] - t[0]).toBeGreaterThanOrEqual(1000); }
    const ts = tr.calls.map((x) => x.at);
    for (let i = 0; i < ts.length; i++) expect(ts.filter((t) => t >= ts[i] && t < ts[i] + 1000).length).toBeLessThanOrEqual(25);
    expect(queued(db).every((r) => r.status === 'sent')).toBe(true);
    expect((db.db.prepare(`SELECT COUNT(*) n FROM send_log WHERE outcome='sent'`).get() as any).n).toBe(120);
  });
  it('HTTP 429 → waits retry_after for every send, then delivers once; other errors back off; 5 failures → failed', async () => {
    const c = fakeClock(T0), db = mk(1, [A, B], T0);
    const tr = new FakeTransport(c.now, (chat, n) => chat === A && n === 0 ? { ok: false, status: 429, retryAfterSec: 7 } : { ok: true, status: 200 });
    const s = await drainQueue({ db, transport: tr, clock: c.now, sleep: c.sleep });
    expect(s).toMatchObject({ sent: 2, retries429: 1 });
    const aCalls = tr.calls.filter((x) => x.chatId === A).map((x) => x.at), bCall = tr.calls.find((x) => x.chatId === B)!.at;
    expect(aCalls.length).toBe(2); expect(aCalls[1] - aCalls[0]).toBeGreaterThanOrEqual(7000);
    expect(bCall - aCalls[0]).toBeGreaterThanOrEqual(7000);                         // global pause honoured too
    const c2 = fakeClock(T0), db2 = mk(1, [A], T0), tr2 = new FakeTransport(c2.now, () => ({ ok: false, status: 502 }));
    const s2 = await drainQueue({ db: db2, transport: tr2, clock: c2.now, sleep: c2.sleep });
    expect(s2).toMatchObject({ failed: 1, retriesError: 4, sent: 0 });
    const gaps = tr2.calls.map((x, i, a) => i ? x.at - a[i - 1].at : 0).slice(1);
    expect(gaps).toEqual([1000, 2000, 4000, 8000]);                                  // exponential backoff
    expect(queued(db2)[0]).toMatchObject({ status: 'failed', attempts: 5 });
  });
  it('403 blocked by user → row blocked + subscriber deactivated, later alerts not sent; alerts older than 30 min dropped', async () => {
    const c = fakeClock(T0), db = mk(3, [A, B], T0), tr = new FakeTransport(c.now, (chat) => chat === A ? { ok: false, status: 403, description: 'Forbidden: bot was blocked by the user' } : { ok: true, status: 200 });
    const s = await drainQueue({ db, transport: tr, clock: c.now, sleep: c.sleep });
    expect(s.blocked).toBe(1); expect(tr.calls.filter((x) => x.chatId === A).length).toBe(1);
    expect(db.subscriber(A)!.status).toBe('blocked'); expect(queued(db, A).every((r) => r.status === 'blocked')).toBe(true);
    expect(queued(db, B).every((r) => r.status === 'sent')).toBe(true);
    expect(db.activeSubscribers().map((x) => x.userId)).toEqual([B]);
    const c2 = fakeClock(T0 + 31 * 60_000), db2 = mk(1, [A], T0), tr2 = new FakeTransport(c2.now);
    expect(await drainQueue({ db: db2, transport: tr2, clock: c2.now, sleep: c2.sleep })).toMatchObject({ dropped_stale: 1, sent: 0 });
    expect(tr2.calls).toEqual([]);
  });
  it('restart-safe and idempotent: a second drain sends nothing again', async () => {
    const c = fakeClock(T0), db = mk(2, [A], T0), tr = new FakeTransport(c.now);
    await drainQueue({ db, transport: tr, clock: c.now, sleep: c.sleep });
    await drainQueue({ db, transport: tr, clock: c.now, sleep: c.sleep });
    expect(tr.calls.length).toBe(2);
  });
});

describe('A23/A24 bot: /start accept, /stop, /delete, admin isolation', () => {
  const setup = () => { const db = new AppDb(':memory:'), c = fakeClock(T0), direct: string[] = [];
    const d: BotDeps = { db, now: c.now, ownerUserId: OWNER, sendDirect: (chat, t) => { direct.push(`${chat}:${t}`); } };
    let n = 100; const say = (role: Role, uid: string, text: string) => handleBotUpdate(role, uid, upd(uid, text, ++n), d);
    const press = (role: Role, uid: string, data: string) => handleBotUpdate(role, uid, cb(uid, data, ++n), d);
    const last = (uid: string) => { const r = queued(db, uid).filter((x) => x.kind === 'reply'); return r[r.length - 1]; };
    return { db, c, d, direct, say, press, last }; };
  it('/start: welcome + disclaimer + privacy + explicit accept button; nothing subscribed before accept; acceptance time + version stored', async () => {
    const { db, say, press, last, c } = setup(); db.allow(A, 1);
    await say('user', A, '/start');
    const r = last(A);
    expect(r.text).toBe(startText({ accepted: false, active: false }));
    expect(r.text).toContain(DISCLAIMER); expect(r.text).toContain('/privacy'); expect(r.text).toContain('مشاوره سرمایه‌گذاری نیستند');
    expect(JSON.parse(r.buttons)).toEqual([[{ text: '✅ می‌پذیرم — شروع هشدارها', callback_data: ACCEPT_CALLBACK }]]);
    expect(db.activeSubscribers()).toEqual([]);
    await say('user', A, '/trade BTCUSDT long 100 110 1 0.1 95');
    expect(last(A).text).toContain('بعد از پذیرش'); expect(db.journal.all(A)).toEqual([]);
    c.adv(5000); await press('user', A, ACCEPT_CALLBACK);
    expect(db.subscriber(A)).toMatchObject({ status: 'active', acceptedAt: T0 + 5000, policyVersion: POLICY_VERSION });
    await say('user', A, '/privacy'); expect(last(A).text).toBe(privacyPlain());
    await say('user', A, '/off paxg'); expect(db.subscriber(A)!.settings.symbols.PAXGUSDT).toBe(false);
    await say('user', A, '/on va'); expect(last(A).text).toContain('نام نامعتبر'); expect('va' in db.subscriber(A)!.settings.events).toBe(false);   // A37
    await say('user', A, '/on strong_node_min'); expect(last(A).text).toContain('آستانه‌ها قابل تغییر نیستند');
    await say('user', A, '/quiet 23:00-07:00'); expect(db.subscriber(A)!.settings.quiet).toEqual({ start: '23:00', end: '07:00' });
  });
  it('/stop keeps data and stops alerts (queued ones too); /start resumes', async () => {
    const { db, say, press, c } = setup(); db.allow(A, 1);
    await say('user', A, '/start'); await press('user', A, ACCEPT_CALLBACK);
    await say('user', A, '/trade BTCUSDT long 100 110 1 0.1 95 test');
    db.enqueue({ alertKey: 'x1', userId: A, text: 'alert ' + DISCLAIMER, eventAt: c.now(), now: c.now() });
    await say('user', A, '/stop');
    expect(db.subscriber(A)!.status).toBe('stopped'); expect(db.journal.all(A).length).toBe(1);
    expect((await fanout({ db, now: T0 + Q + 1, dailyCap: 10, maxAgeMin: 30, events: [{ ev: ev(), message: msg(ev()) }], format: msg })).queued).toBe(0);
    const tr = new FakeTransport(c.now); await drainQueue({ db, transport: tr, clock: c.now, sleep: c.sleep });
    expect(tr.calls.some((x) => x.text.startsWith('alert'))).toBe(false);
    expect(queued(db, A).find((r) => r.alert_key === 'x1')).toMatchObject({ status: 'failed', last_error: 'unsubscribed' });
    await say('user', A, '/start'); expect(db.subscriber(A)!.status).toBe('active');
  });
  it('/delete needs confirmation, then NOTHING keyed by the user remains in any table; other users untouched', async () => {
    const { db, say, press, direct, c, d } = setup(); db.allow(B, 1); db.accept(B, POLICY_VERSION, 1); db.journal.add({ userId: B, symbol: 'BTCUSDT', side: 'long', entry: 1, exit: 2, size: 1, fees: 0, sl: null, reason: 'b', openedAt: 1, closedAt: 2 });
    const code = db.createCode(1); db.redeemCode(code, A, 2);
    await say('user', A, '/start'); await press('user', A, ACCEPT_CALLBACK);
    await say('user', A, '/trade BTCUSDT long 100 110 1 0.1 95 my reason');
    await say('user', A, '/quiet 01:00-02:00');
    await say('user', A, '/contact hello admin');
    db.enqueue({ alertKey: 'e9', userId: A, text: 't', eventAt: c.now(), now: c.now() });
    await drainQueue({ db, transport: new FakeTransport(c.now), clock: c.now, sleep: c.sleep });
    expect((db.db.prepare('SELECT COUNT(*) n FROM send_log WHERE user_id=?').get(A) as any).n).toBeGreaterThan(0);
    await say('user', A, '/delete');
    expect(db.subscriber(A)).not.toBeNull();                                         // not deleted before confirmation
    await say('user', A, '/delete wrongnonce'); expect(db.subscriber(A)).not.toBeNull();
    await say('user', A, '/delete');
    const nonce = (db.db.prepare(`SELECT nonce FROM pending_actions WHERE user_id=?`).get(A) as any).nonce;
    await press('user', A, `del:${nonce}`);
    expect(direct).toEqual([`${A}:🗑 همه داده‌های تو پاک شد. برای استفاده دوباره به دعوت تازه نیاز است.`]);
    // scan EVERY column of EVERY table for the user id
    const tables = (db.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`).all() as any[]).map((t) => t.name);
    expect(tables).toEqual(expect.arrayContaining([...USER_TABLES.map(([t]) => t), 'fanout_done']));
    for (const t of tables) for (const row of db.db.prepare(`SELECT * FROM ${t}`).all() as any[])
      for (const v of Object.values(row)) expect(String(v ?? ''), `${t}`).not.toMatch(new RegExp(`(^|\\D)${A}(\\D|$)`));
    expect(db.isAllowlisted(A)).toBe(false); expect(db.journal.all(A)).toEqual([]);
    expect(db.subscriber(B)!.status).toBe('active'); expect(db.journal.all(B).length).toBe(1);
    void d;
  });
  it('admin manages invites and sees aggregate health only — never another user\'s journal or settings', async () => {
    const { db, say, last } = setup(); accepted(db, A); db.accept(OWNER, POLICY_VERSION, 1);
    db.journal.add({ userId: A, symbol: 'BTCUSDT', side: 'long', entry: 1, exit: 2, size: 1, fees: 0, sl: null, reason: 'PRIVATE-REASON-A', openedAt: 1, closedAt: 2 });
    await say('user', A, '/invite 999'); expect(last(A).text).toContain('ناشناخته'); expect(db.isAllowlisted('999')).toBe(false);
    await say('admin', OWNER, '/invite 999'); expect(db.isAllowlisted('999')).toBe(true);
    await say('admin', OWNER, '/invite'); expect(last(OWNER).text).toMatch(/کد دعوت یک‌بارمصرف: b[0-9a-f]{12}/);
    await say('admin', OWNER, '/invites'); expect(last(OWNER).text).toContain('999');
    await say('admin', OWNER, '/health'); const h = last(OWNER).text;
    await say('admin', OWNER, `/journal ${A}`); const j = last(OWNER).text;
    for (const t of [h, j]) { expect(t).not.toContain('PRIVATE-REASON-A'); }
    expect(j).toContain('ژورنال خالی است');                                         // /journal is always the caller's own journal
    // API: admin initData → own journal only; admin endpoints aggregate only
    const TOKEN = '123456:TEST-token-not-real', now = T0, auth = String(Math.floor(now / 1000) - 60);
    const init = (id: string) => signInitData({ auth_date: auth, user: JSON.stringify({ id: Number(id) }) }, TOKEN);
    const app = Object.assign(db, { access: accessFromEnv({ OWNER_CHAT_ID: OWNER, BETA_OPEN: '1' }) });
    const deps = { botToken: TOKEN, journal: db.journal, now: () => now, app };
    const call = async (id: string, method: string, p: string, body?: unknown) => handleApi({ method, path: p, headers: { authorization: 'tma ' + await init(id) }, body: body === undefined ? undefined : JSON.stringify(body) }, deps) as any;
    const own = await call(OWNER, 'GET', `/api/journal?user=${A}&userId=${A}`);
    expect(own.status).toBe(200); expect(own.body.userId).toBe(OWNER); expect(own.body.n).toBe(0);
    for (const p of ['/api/admin/health', '/api/admin/invites']) { const r = await call(OWNER, 'GET', p); expect(r.status).toBe(200); expect(JSON.stringify(r.body)).not.toContain('PRIVATE-REASON-A'); }
    expect((await call(OWNER, 'GET', `/api/admin/journal/${A}`)).status).toBe(404);
    expect((await call(A, 'GET', '/api/admin/health')).status).toBe(403);
    expect((await call(A, 'GET', '/api/journal')).body.recent[0].reason).toBe('PRIVATE-REASON-A');   // the owner of the data still sees it
    expect((await call('888', 'GET', '/api/me')).body).toEqual({ error: 'beta_closed', message: BETA_CLOSED_FA });
    expect((await call(OWNER, 'POST', '/api/admin/invites', { userId: '777' })).body).toEqual({ allowed: '777' });
    expect((await call(OWNER, 'DELETE', '/api/admin/invites/777')).body).toEqual({ revoked: 'user' });
    // settings API: switches only, thresholds locked; accept needs the current policy version
    db.allow(C, 1);
    expect((await call(C, 'GET', '/api/settings')).status).toBe(403);
    expect((await call(C, 'POST', '/api/accept', { accept: true, policyVersion: 'old' })).status).toBe(400);
    expect((await call(C, 'POST', '/api/accept', { accept: true, policyVersion: POLICY_VERSION })).status).toBe(200);
    expect((await call(C, 'POST', '/api/settings', { strong_node_min: 10 })).body.error).toBe('locked');
    expect((await call(C, 'POST', '/api/settings', { switch: 'btc', on: false })).body.settings.symbols.BTCUSDT).toBe(false);
    expect((await call(C, 'GET', '/api/me')).body).toMatchObject({ role: 'user', accepted: true });
    expect((await call(C, 'GET', '/api/privacy')).body.text).toBe(PRIVACY_FA);
  });
});

describe('A24 privacy text + A22 locked thresholds', () => {
  it('docs/privacy-fa.md and the mini app carry exactly the policy text; /start and privacy texts verbatim-stable', () => {
    expect(readFileSync(path.join(ROOT, 'docs/privacy-fa.md'), 'utf8').trim()).toBe(PRIVACY_FA);
    const html = readFileSync(path.join(ROOT, 'web/alerts-app/index.html'), 'utf8');
    for (const l of PRIVACY_FA.split('\n').filter((x) => x.startsWith('- '))) expect(html).toContain(l.slice(2));
    expect(PRIVACY_FA).toContain('/delete'); expect(PRIVACY_FA).not.toContain('اتحادیه اروپا'); expect(PRIVACY_FA).toContain('GitHub Actions'); expect(PRIVACY_FA).toContain('Cloudflare D1'); expect(PRIVACY_FA).toMatch(/فروخته نمی‌شوند/);
  });
  it('alert thresholds in config.yaml unchanged by v0.4', () => {
    const a = cfg.alerts;
    expect([a.strong_node_min, a.breakout_node_min, a.retest_window, a.cooldown_bars, a.daily_cap, a.max_alert_age_min, a.value_area_events, cfg.nodes.min_strength, cfg.nodes.max_distance_atr])
      .toEqual([60, 40, [3, 16], 8, 10, 30, false, 40, 4]);
  });
});

describe('A22 report: per-user queue stats aggregated', () => {
  it('queueStatsMd shows totals only (no user ids), latency only from n ≥ 30', async () => {
    const { queueStatsMd } = await import('../src/node/alerts-report.js');
    const db = new AppDb(':memory:'); accepted(db, A, B);
    for (const u of [A, B]) db.enqueue({ alertKey: 'k', userId: u, text: 't', eventAt: T0, now: T0 });
    const c = fakeClock(T0 + 2000); await drainQueue({ db, transport: new FakeTransport(c.now), clock: c.now, sleep: c.sleep });
    const md = queueStatsMd(db.stats(T0 - 1, T0 + 86_400_000)).join('\n');
    expect(md).toContain('active: 2'); expect(md).toContain('sent: 2'); expect(md).toContain('نمونه کافی نیست (n=2');
    expect(md).not.toContain(A); expect(md).not.toContain(B);
  });
});

describe('A25 public repo personal-data scan', () => {
  it('scanner flags a planted email / phone / personal token / non-noreply author (values masked)', async () => {
    const { mkdtempSync, writeFileSync: wf } = await import('node:fs'), { tmpdir } = await import('node:os'), { execFileSync } = await import('node:child_process');
    const { scanPublicRepo } = await import('../src/node/secrets-scan.js');
    const d = mkdtempSync(path.join(tmpdir(), 'pub-')), g = (...a: string[]) => execFileSync('git', a, { cwd: d });
    g('init', '-q'); g('config', 'user.name', 'alert-bot'); g('config', 'user.email', 'alert-bot@users.noreply.github.com'); g('config', 'core.hooksPath', '/dev/null');
    wf(path.join(d, 'a.md'), 'clean text\n'); g('add', '.'); g('commit', '-qm', 'init');
    expect(scanPublicRepo(d, ['zz-private-name'])).toEqual([]);
    wf(path.join(d, 'b.md'), 'call 0912' + '3456789, mail someone' + '@' + 'mail.com, hi ZZ-Private-Name\n'); g('add', '.');
    g('-c', 'user.email=' + 'real' + '@' + 'mail.com', 'commit', '-qm', 'x');
    const f = scanPublicRepo(d, ['zz-private-name']), rules = new Set(f.map((x) => x.rule));
    for (const r of ['phone_ir', 'email', 'personal_token', 'author_email']) expect(rules.has(r)).toBe(true);
    expect(JSON.stringify(f)).not.toMatch(/3456789|someone|private-name/i);
  });
  const pub = path.join(ROOT, '..', 'public-repo'), tokFile = process.env.PERSONAL_SCAN_FILE ?? path.join(ROOT, '..', 'work', 'personal-scan-tokens.txt');
  it.runIf(existsSyncSafe(path.join(pub, '.git')) && existsSyncSafe(tokFile))('the public repo (worktree + history + metadata) has zero findings', async () => {
    const { scanPublicRepo, readTokenFile } = await import('../src/node/secrets-scan.js');
    const toks = readTokenFile(tokFile);
    expect(toks.length).toBeGreaterThan(0);
    expect(scanPublicRepo(pub, toks)).toEqual([]);
    const { execFileSync } = await import('node:child_process');
    expect(execFileSync('git', ['remote'], { cwd: pub }).toString().trim()).toBe('');
  });
});
function existsSyncSafe(p: string) { return existsSync(p); }
