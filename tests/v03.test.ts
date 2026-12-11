// alert v0.3 fixes (DECISIONS.md A15–A20): DST-aware ET→UTC + fixed Tehran display, FOMC decision day + «تأییدنشده», BLS contact
// only from env, exact alert-v0.2 split, latency only from n ≥ 30 + intrabar mode, owner-only Telegram receive guard, secret scan.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { etToUtcMs, etOffsetMs, tehranWall, UNCONFIRMED_FA } from '../src/core/news-time.js';
import { tehHm, tehDay, formatAlert, bannedHits, newsLabel } from '../src/alert/format.js';
import { newsFromJson } from '../src/core/news.js';
import { ALERT_V02, tagInstantFromGit, v02Split } from '../src/node/release-marks.js';
import { buildMetrics, buildRangeReport, buildReport, MIN_LATENCY_N } from '../src/node/alerts-report.js';
import { files, intrabarFromEnv, intrabarModeEnv } from '../src/node/alerts-runner.js';
import { makeOwnerGuard, routeUpdate, startLongPolling, updateChatId, type IgnoredLog, type TgUpdate } from '../src/alert/receive.js';
import { scanText, scanPath, scanWorktree, mask } from '../src/node/secrets-scan.js';
import { ROOT } from '../src/node/config.js';
import type { AlertEvent } from '../src/alert/engine.js';

const H = 3_600_000, Q = 15 * 60_000;
const cal = JSON.parse(readFileSync(path.join(ROOT, 'data/news/usd-high-impact.json'), 'utf8'));

describe('A15 ET→UTC via America/New_York (DST 2027-03-14 / 2027-11-07) and fixed Tehran display', () => {
  it('synthetic cases around both 2027 transitions', () => {
    // spring forward Sun 2027-03-14 02:00 EST → 03:00 EDT
    expect(etToUtcMs('2027-03-10', '08:30')).toBe(Date.UTC(2027, 2, 10, 13, 30));   // before: EST −5
    expect(etToUtcMs('2027-03-13', '14:00')).toBe(Date.UTC(2027, 2, 13, 19, 0));    // day before
    expect(etToUtcMs('2027-03-14', '01:30')).toBe(Date.UTC(2027, 2, 14, 6, 30));    // last EST minute block
    expect(() => etToUtcMs('2027-03-14', '02:30')).toThrow(/nonexistent/);           // gap does not exist
    expect(etToUtcMs('2027-03-14', '03:30')).toBe(Date.UTC(2027, 2, 14, 7, 30));    // first EDT hour
    expect(etToUtcMs('2027-03-17', '14:00')).toBe(Date.UTC(2027, 2, 17, 18, 0));    // after: EDT −4
    // fall back Sun 2027-11-07 02:00 EDT → 01:00 EST
    expect(etToUtcMs('2027-11-05', '08:30')).toBe(Date.UTC(2027, 10, 5, 12, 30));   // before: EDT −4
    expect(etToUtcMs('2027-11-07', '00:30')).toBe(Date.UTC(2027, 10, 7, 4, 30));
    expect(etToUtcMs('2027-11-07', '01:30')).toBe(Date.UTC(2027, 10, 7, 5, 30));    // ambiguous → first occurrence (EDT), like zoneinfo fold=0
    expect(etToUtcMs('2027-11-07', '03:00')).toBe(Date.UTC(2027, 10, 7, 8, 0));     // EST
    expect(etToUtcMs('2027-11-10', '08:30')).toBe(Date.UTC(2027, 10, 10, 13, 30));  // after: EST −5
    expect(etToUtcMs('2027-11-17', '14:00')).toBe(Date.UTC(2027, 10, 17, 19, 0));   // FOMC after the switch
    expect(etOffsetMs(Date.UTC(2027, 2, 14, 6, 59))).toBe(-5 * H); expect(etOffsetMs(Date.UTC(2027, 2, 14, 7, 0))).toBe(-4 * H);
    expect(etOffsetMs(Date.UTC(2027, 10, 7, 5, 59))).toBe(-4 * H); expect(etOffsetMs(Date.UTC(2027, 10, 7, 6, 0))).toBe(-5 * H);
  });
  it('the real 2027 calendar entries next to the transitions', () => {
    const f = (k: string, d: string) => cal.events.find((e: any) => e.kind === k && e.date_et === d).ts;
    expect(f('CPI', '2027-03-10')).toBe(Date.UTC(2027, 2, 10, 13, 30));
    expect(f('FOMC', '2027-03-17')).toBe(Date.UTC(2027, 2, 17, 18, 0));
    expect(f('FED_CHAIR', '2027-03-17')).toBe(Date.UTC(2027, 2, 17, 18, 30));
    expect(f('NFP', '2027-11-05')).toBe(Date.UTC(2027, 10, 5, 12, 30));
    expect(f('CPI', '2027-11-10')).toBe(Date.UTC(2027, 10, 10, 13, 30));
    expect(f('FOMC', '2027-11-17')).toBe(Date.UTC(2027, 10, 17, 19, 0));
  });
  it('every stored ts (Python zoneinfo) equals the TS conversion — all 2020–2027 events', () => {
    const bad = cal.events.filter((e: any) => etToUtcMs(e.date_et, e.time_et) !== e.ts);
    expect(bad).toEqual([]);
    expect(cal.events.length).toBeGreaterThan(400);
  });
  it('Tehran display = fixed UTC+03:30 all year (no DST), independent of host tzdata', () => {
    expect(tehranWall(Date.UTC(2027, 0, 15, 12, 0))).toBe('2027-01-15 15:30');
    expect(tehranWall(Date.UTC(2027, 5, 15, 12, 0))).toBe('2027-06-15 15:30');    // summer: still +03:30 (pre-2022 DST would give 16:30)
    expect(tehranWall(Date.UTC(2027, 2, 21, 20, 30))).toBe('2027-03-22 00:00');   // around Nowruz / old DST start
    expect(tehHm(Date.UTC(2027, 5, 15, 12, 0))).toBe('۱۵:۳۰');
    expect(tehHm(Date.UTC(2027, 10, 17, 19, 0))).toBe('۲۲:۳۰');                    // FOMC 14:00 EST → 22:30 Tehran
    expect(tehHm(Date.UTC(2027, 2, 17, 18, 0))).toBe('۲۱:۳۰');                     // FOMC 14:00 EDT → 21:30 Tehran
    const intl = new Intl.DateTimeFormat('fa-IR', { timeZone: 'Asia/Tehran', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    for (const ts of [Date.UTC(2027, 5, 15, 12, 0), Date.UTC(2027, 0, 1, 0, 0), Date.UTC(2026, 11, 11, 1, 20)]) expect(tehHm(ts)).toBe(intl.format(ts));
    expect(tehDay(Date.UTC(2027, 2, 17, 18, 0))).toBe(new Intl.DateTimeFormat('fa-IR', { timeZone: 'Asia/Tehran', weekday: 'long', day: 'numeric', month: 'long' }).format(Date.UTC(2027, 2, 17, 18, 0)));
  });
});

describe('A16 FOMC = decision day (day 2) + «تأییدنشده» for tentative dates and the 14:30 press conference', () => {
  const off = JSON.parse(readFileSync(path.join(ROOT, 'data/news/official-schedules.json'), 'utf8'));
  const MON = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  it('each 2027 FOMC entry is the 2nd day of its official two-day meeting, with a note', () => {
    const f27 = cal.events.filter((e: any) => e.kind === 'FOMC' && e.date_et.startsWith('2027'));
    expect(f27.map((e: any) => e.date_et)).toEqual(['2027-01-27', '2027-03-17', '2027-04-28', '2027-06-09', '2027-07-28', '2027-09-15', '2027-10-27', '2027-11-17']);
    for (const e of f27) {
      const o = off.events.find((x: any) => x.kind === 'FOMC' && x.date_et === e.date_et);
      const [, m, d1, d2] = /^([A-Za-z]+) (\d+)-(\d+)$/.exec(o.meeting)!;
      expect(+d2 - +d1).toBe(1);
      expect(e.date_et).toBe(`2027-${String(MON.indexOf(m) + 1).padStart(2, '0')}-${d2.padStart(2, '0')}`);
      expect(e.decision_day).toBe(2); expect(e.note).toMatch(/decision announcement day = day 2/); expect(e.time_et).toBe('14:00');
    }
  });
  it('future FOMC dates and press conferences: confirmed=false + status «تأییدنشده»; CPI/PPI/NFP untouched', () => {
    const fut = cal.events.filter((e: any) => (e.kind === 'FOMC' || e.kind === 'FED_CHAIR') && e.date_et >= '2027-01-01');
    expect(fut.length).toBe(16);
    for (const e of fut) { expect(e.confirmed).toBe(false); expect(e.status).toBe(UNCONFIRMED_FA); }
    expect(cal.events.filter((e: any) => ['CPI', 'PPI', 'NFP'].includes(e.kind) && 'confirmed' in e)).toEqual([]);
    const news = newsFromJson(cal), n = news.find((x) => x.ts === Date.UTC(2027, 2, 17, 18, 30))!;
    expect(n.confirmed).toBe(false);
    expect(news.find((x) => x.ts === Date.UTC(2027, 2, 10, 13, 30))!.confirmed).toBeUndefined();
  });
  it('alert news line shows «(تأییدنشده)» only for unconfirmed events; still no banned text', () => {
    const e = { key: 'k', asset: 'BTCUSDT', type: 'node_reach', dir: 1, barTs: Date.UTC(2027, 2, 16, 10, 0), asOf: Date.UTC(2027, 2, 16, 10, 15), close: 92_700, atr: 210,
      metrics: {}, ctx: { trend1h: 1, trend4h: -1, adx1h: 24, atrRatio: 1 } } as unknown as AlertEvent;
    const fomc = { ts: Date.UTC(2027, 2, 17, 18, 0), currency: 'USD', impact: 'High', title: 'FOMC Statement / Interest Rate Decision', confirmed: false };
    const msg = formatAlert(e, { nextNews: fomc });
    expect(msg).toContain('خبر پراثر بعدی: FOMC Statement / Interest Rate Decision'); expect(msg).toContain('۲۱:۳۰ (تأییدنشده)');
    expect(bannedHits(msg)).toEqual([]);
    expect(newsLabel({ ...fomc, confirmed: undefined })).not.toContain(UNCONFIRMED_FA);
  });
});

describe('A16 BLS contact only from env BLS_CONTACT', () => {
  it('fetch script has no hard-coded contact and reads BLS_CONTACT; no email in news data', () => {
    const py = readFileSync(path.join(ROOT, 'scripts/fetch-news-official.py'), 'utf8');
    expect(py).toContain("os.environ.get('BLS_CONTACT'");
    expect(scanText(py, 'x').filter((f) => f.rule === 'email')).toEqual([]);
    for (const f of ['data/news/official-schedules.json', 'data/news/usd-high-impact.json', 'config.yaml', 'DECISIONS.md'])
      expect(scanText(readFileSync(path.join(ROOT, f), 'utf8'), f).filter((x) => x.rule === 'email')).toEqual([]);
  });
});

describe('A17 exact alert-v0.2 split', () => {
  it('constant = tagger date of the annotated tag (git), 2026-12-11T01:19:57Z', () => {
    expect(new Date(ALERT_V02.utcMs).toISOString()).toBe('2026-12-11T01:19:57.000Z');
    const g = tagInstantFromGit('alert-v0.2', ROOT);
    if (g) { expect(g).toEqual(ALERT_V02); expect(v02Split(ROOT)).toEqual(ALERT_V02); }
    expect(tagInstantFromGit('no-such-tag-xyz', ROOT)).toBeNull();
  });
  it('runs/events split at the exact second (by run start), not by hour', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'split-')), F = files(d), T = ALERT_V02.utcMs;
    writeFileSync(F.runs, [T - 1000, T, T + 1000].map((at) => JSON.stringify({ kind: 'run_start', runId: at, at })).join('\n') + '\n');
    writeFileSync(F.alerts, [
      { kind: 'event', key: 'a', runId: T - 1000, status: 'dry_run', latencyMs: 100_000, asOf: T - 300_000 },
      { kind: 'event', key: 'b', runId: T, status: 'dry_run', latencyMs: 110_000, asOf: T - 300_000 },
      { kind: 'event', key: 'c', runId: T + 1000, status: 'suppressed_stale', latencyMs: null, asOf: T - 300_000 },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    const m = buildMetrics(d, T - H, T + H, { now: T + H, split: ALERT_V02 });
    expect(m.split.pre).toEqual({ runs: 1, events: 1, delivered: 1, latencyMs: [100_000] });
    expect(m.split.post).toEqual({ runs: 2, events: 2, delivered: 1, latencyMs: [110_000] });
    const md = buildRangeReport(d, T - H, T + H, { now: T + H, split: ALERT_V02 });
    expect(md).toContain('2026-12-11T01:19:57Z'); expect(md).toContain('تاریخ tagger');
  });
});

describe('A18 latency only from n ≥ 30; intrabar off by default and printed', () => {
  const mk = (n: number) => {
    const d = mkdtempSync(path.join(tmpdir(), 'lat-')), F = files(d), S = Date.UTC(2026, 11, 12, 0, 0);
    writeFileSync(F.runs, [{ kind: 'run_start', runId: S + 1000, at: S + 1000, intrabar: false }, { kind: 'run_start', runId: S + 2000, at: S + 2000 }]
      .map((r) => JSON.stringify(r)).join('\n') + '\n');
    writeFileSync(F.alerts, Array.from({ length: n }, (_, k) => JSON.stringify({ kind: 'event', key: 'k' + k, runId: S + 1000, status: 'dry_run', latencyMs: 100_000 + k * 1000, asOf: S })).join('\n') + '\n');
    return { d, S };
  };
  it('n=29 → «نمونه کافی نیست (n=29…)», no median; n=30 → median and worst', () => {
    expect(MIN_LATENCY_N).toBe(30);
    const a = mk(29), md = buildRangeReport(a.d, a.S, a.S + 2 * H, { now: a.S + 2 * H, intrabarEnv: intrabarModeEnv({}) });
    expect(md).toContain('نمونه کافی نیست (n=29'); expect(md).not.toMatch(/n=29: میانه/);
    expect(md).toContain('خاموش: 1 / روشن: 0 / ثبت‌نشده'); expect(md).toContain('ALERTS_INTRABAR=0 (پیش‌فرض، تنظیم نشده)');
    const b = mk(30), mb = buildRangeReport(b.d, b.S, b.S + 2 * H, { now: b.S + 2 * H });
    expect(mb).toContain('n=30: میانه 114.5 s، بدترین 129.0 s');
    expect(buildReport(a.d, '2026-12-12')).toContain('نمونه کافی نیست (n=29');
    expect(buildReport(b.d, '2026-12-12')).toContain('n=30: کمینه 100.0 s');
  });
  it('ALERTS_INTRABAR: unset ⇒ off (even with --intrabar); 0 wins; 1 or explicit flag with non-zero ⇒ on', () => {
    expect(intrabarFromEnv({})).toBe(false);
    expect(intrabarFromEnv({}, ['--intrabar'])).toBe(false);
    expect(intrabarFromEnv({ ALERTS_INTRABAR: '0' }, ['--intrabar'])).toBe(false);
    expect(intrabarFromEnv({ ALERTS_INTRABAR: '1' })).toBe(true);
    expect(intrabarModeEnv({ ALERTS_INTRABAR: '1' })).toBe('1');
  });
});

describe('A19 Telegram receive: owner-only guard', () => {
  const OWNER = '111222333', upd = (id: number | string | null, n = 1, text = 'سلام /stats secret'): TgUpdate =>
    ({ update_id: n, message: id === null ? { text } : { chat: { id: id as any, type: 'private' }, text, from: { id: 5, first_name: 'Name' } } as any });
  it('refuses to start without a numeric OWNER_CHAT_ID', async () => {
    expect(() => makeOwnerGuard({})).toThrow(/OWNER_CHAT_ID/);
    expect(() => makeOwnerGuard({ OWNER_CHAT_ID: 'abc' })).toThrow(/OWNER_CHAT_ID/);
    let called = 0;
    await expect(startLongPolling({ env: { TELEGRAM_BOT_TOKEN: 'x' }, fetch: async () => { called++; return { ok: true, status: 200, json: async () => ({}) }; },
      handle: () => {}, logIgnored: () => {}, maxPolls: 1 })).rejects.toThrow(/OWNER_CHAT_ID/);
    expect(called).toBe(0);                                                                   // no network call before the guard
  });
  it('owner handled; everyone else silently ignored, logged without content', async () => {
    const g = makeOwnerGuard({ OWNER_CHAT_ID: OWNER }), handled: TgUpdate[] = [], logs: IgnoredLog[] = [];
    expect(await routeUpdate(g, upd(OWNER, 1), (u) => { handled.push(u); }, (r) => logs.push(r), () => 5)).toBe('handled');
    expect(await routeUpdate(g, upd(Number(OWNER), 2), (u) => { handled.push(u); }, (r) => logs.push(r), () => 5)).toBe('handled');   // numeric id
    expect(await routeUpdate(g, upd('999', 3), (u) => { handled.push(u); }, (r) => logs.push(r), () => 6)).toBe('ignored');
    expect(await routeUpdate(g, upd(null, 4), (u) => { handled.push(u); }, (r) => logs.push(r), () => 7)).toBe('ignored');
    const cb: TgUpdate = { update_id: 5, callback_query: { data: 'x', message: { chat: { id: 999 } } } };
    expect(await routeUpdate(g, cb, (u) => { handled.push(u); }, (r) => logs.push(r), () => 8)).toBe('ignored');
    expect(handled.map((u) => u.update_id)).toEqual([1, 2]);
    expect(logs).toEqual([{ at: 6, update_id: 3, reason: 'not_owner' }, { at: 7, update_id: 4, reason: 'no_chat' }, { at: 8, update_id: 5, reason: 'not_owner' }]);
    expect(JSON.stringify(logs)).not.toMatch(/سلام|secret|Name|999/);
    expect(updateChatId(cb)).toBe('999');
  });
  it('long-polling stub: only owner updates reach the handler, no reply call for others', async () => {
    const calls: string[] = [], handled: number[] = [];
    const res = await startLongPolling({ env: { OWNER_CHAT_ID: OWNER, TELEGRAM_BOT_TOKEN: 'test-not-a-token' }, maxPolls: 1,
      fetch: async (url) => { calls.push(url.replace(/bot[^/]+/, 'bot***')); return { ok: true, status: 200, json: async () => ({ ok: true, result: [upd(OWNER, 10), upd('42', 11), upd(OWNER, 12)] }) }; },
      handle: (u) => { handled.push(u.update_id); }, logIgnored: () => {} });
    expect(res).toEqual({ polls: 1, handled: 2, ignored: 1 }); expect(handled).toEqual([10, 12]);
    expect(calls).toEqual(['https://api.telegram.org/bot***/getUpdates']);                   // no sendMessage to the stranger
  });
});

describe('A20 secret scan', () => {
  it('detects and masks token / key / email / phone patterns (fake values built at runtime)', () => {
    const tg = '12345678' + '9:' + 'A'.repeat(20) + 'b_c-' + 'd'.repeat(11), gh = 'gh' + 'p_' + 'x'.repeat(36);
    const text = [`TELEGRAM_BOT_TOKEN=${tg}`, `t=${gh}`, `CLOUDFLARE_API_TOKEN=${'Z'.repeat(40)}`, `"api_key": "${'q1'.repeat(14)}"`,
      'mail: ' + 'someone' + '@' + 'mail.com', 'tel 0912' + '3456789', 'tel +98 912 345 ' + '6789', 'x ' + 'noreply' + '@' + 'example.com', 'price 0.0912345678901'].join('\n');
    const f = scanText(text, 't.txt');
    expect(f.map((x) => x.rule).sort()).toEqual(['cloudflare_token', 'email', 'generic_secret', 'github_token', 'phone_ir', 'phone_ir', 'telegram_bot_token'].sort());
    expect(f.find((x) => x.rule === 'telegram_bot_token')!.masked).toBe('1234…(45)');
    expect(JSON.stringify(f)).not.toContain(tg.slice(5)); expect(mask('abcdefgh')).toBe('abcd…(8)');
    expect(scanText('x ' + 'a@b.com secrets-scan:allow', 'y')).toEqual([]);
  });
  it('path rules: env, logs, databases, journal exports, alert logs (not the .env example)', () => {
    for (const p of ['.env', 'deploy/.env.local', 'x/prod.env', 'run.log', 'logs/a.txt', 'data/journal.sqlite', 'data/journal-wal.db', 'data/journal-2026.csv', 'data/alerts/alerts.jsonl'])
      expect(scanPath(p).length).toBeGreaterThan(0);
    for (const p of ['deploy/hark-alerts.env.example', 'src/alert/journal.ts', 'sql/journal.sql', 'data/news/usd-high-impact.json']) expect(scanPath(p)).toEqual([]);
  });
  it('the working tree has no blocking findings', () => {
    expect(scanWorktree(ROOT)).toEqual([]);
  });
});
