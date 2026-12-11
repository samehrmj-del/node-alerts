// `npm run drill -- [out.md]` — END-TO-END drill (DECISIONS.md A30) in an ISOLATED temp directory. The live scheduled runner's
// data/alerts (alerts.jsonl, state.json, store) is only READ (store copied as a fixture) and never written.
// Simulated 12-hour timeline (ticks every 15 min, :02 past each quarter, simulated clock) using the REAL runner (runAlerts), the real
// delivery tick (stale guard, kill switch, fan-out, rate-limited queue, owner monitoring lane) and the real receive path
// (routeUpdate → handleBotUpdate) in dry-run:
//   (a) source outage: the fixture source throws for 2 h → runner logs source_outage, stale guard trips → recovery back-fills
//   (b) owner /halt … /resume through the receive path (2 h)
// Output: Markdown report (default ../docs/drill-<date>.md) + JSON next to it.
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { newsFromJson } from '../src/core/news.js';
import { runAlerts, files, readJsonl } from '../src/node/alerts-runner.js';
import { DryRunSender } from '../src/alert/sender.js';
import { AppDb } from '../src/node/app-db.js';
import { DryRunTransport } from '../src/node/send-queue.js';
import { deliveryTick, monitorLogPath } from '../src/node/delivery-tick.js';
import { accessFromEnv, routeUpdate, BetaReplyLimiter, type TgUpdate } from '../src/alert/receive.js';
import { handleBotUpdate } from '../src/node/bot.js';
import { POLICY_VERSION } from '../src/alert/privacy.js';
import { formatAlert, nextHighImpact } from '../src/alert/format.js';
import { parseQuiet, setSwitch, defaultSettings } from '../src/alert/settings.js';
import type { Candle } from '../src/core/types.js';

const Q = 15 * 60_000, TEH = 3.5 * 3_600_000;
const teh = (t: number) => { const d = new Date(t + TEH), p = (n: number) => String(n).padStart(2, '0'); return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`; };
const cfg: any = JSON.parse(JSON.stringify(loadConfig())); cfg.alerts.intrabar.enabled = false;
const news = newsFromJson(JSON.parse(readFileSync(path.join(ROOT, 'data/news/usd-high-impact.json'), 'utf8')));
const liveStore = path.join(ROOT, 'data', 'alerts', 'store');
const fixture: Record<string, Candle[]> = {};
for (const a of cfg.alerts.assets as string[]) fixture[a] = JSON.parse(readFileSync(path.join(liveStore, `${a}-15m.json`), 'utf8'));   // read-only copy in memory

const tmp = mkdtempSync(path.join(tmpdir(), 'alert-drill-')), dir = path.join(tmp, 'alerts');
mkdirSync(dir, { recursive: true });
const lastBar = Math.min(...Object.values(fixture).map((c) => c[c.length - 1].ts));
const S = lastBar - 12 * 3_600_000 + Q;                       // first simulated "last closed bar" open time
const OUT0 = S + 3 * 3_600_000, OUT1 = S + 5 * 3_600_000;     // source outage window (sim time)
const HALT = S + 7 * 3_600_000 + 5 * 60_000, RESUME = S + 9 * 3_600_000 + 5 * 60_000;
let simNow = 0; const clock = () => simNow, sleep = async (ms: number) => { simNow += Math.max(1, ms); };
const fetchers = {
  async c15(asset: string, from: number, to: number, now: number) {
    if (now >= OUT0 && now < OUT1) throw new Error('drill: simulated source outage (HTTP 503)');
    return fixture[asset].filter((k) => k.ts >= from && k.ts <= to && k.ts + Q <= now);
  },
  async nobitex() { return { ok: false as const, error: 'drill: nobitex not called', at: clock() }; },
};
const OWNER = '9000001', U = { A: '9000011', B: '9000012', C: '9000013' };
const env = { OWNER_CHAT_ID: OWNER, BETA_OPEN: '1', BETA_CAP: '20' }, access = accessFromEnv(env);
const db = new AppDb(path.join(tmp, 'app.sqlite'));
for (const u of Object.values(U)) { db.allow(u, S); db.accept(u, POLICY_VERSION, S); }
db.accept(OWNER, POLICY_VERSION, S);
db.setSettings(U.B, setSwitch(defaultSettings(), 'PAXGUSDT', false), S);
db.setSettings(U.C, { ...defaultSettings(), toman: false, quiet: parseQuiet('02:00-06:00') }, S);
const transport = new DryRunTransport();
const sentLog: { at: number; chat: string; text: string }[] = [];
const origSend = transport.send.bind(transport);
(transport as any).send = async (chat: string, text: string) => { sentLog.push({ at: clock(), chat, text }); return origSend(chat, text); };
const ignored: unknown[] = [];
const route = (u: TgUpdate) => routeUpdate({ access, store: db, limiter: new BetaReplyLimiter(), logIgnored: (r) => ignored.push(r), now: clock,
  replyBetaClosed: () => {}, handle: (role, uid, upd) => handleBotUpdate(role, uid, upd, { db, now: clock, ownerUserId: access.ownerUserId, sendDirect: () => {}, betaCap: access.betaCap }) }, u);
let updId = 1;
const ownerSays = (text: string) => route({ update_id: updId++, message: { chat: { id: Number(OWNER), type: 'private' }, from: { id: Number(OWNER) }, text } });

const ticks: any[] = [], ownerEvents: string[] = [];
let haltDone = false, resumeDone = false;
for (let t = S + Q + 2 * 60_000; t <= lastBar + Q + 2 * 60_000; t += Q) {
  simNow = t;
  if (!haltDone && t >= HALT) { await ownerSays('/halt'); haltDone = true; ownerEvents.push(`${teh(clock())} مالک: /halt`); }
  if (!resumeDone && t >= RESUME) { await ownerSays('/resume'); resumeDone = true; ownerEvents.push(`${teh(clock())} مالک: /resume`); }
  const run = await runAlerts({ dir, cfg, news, now: t, fetchers, sender: new DryRunSender(files(dir).outbox, clock), clock, warmBars: 32 });
  simNow = t + 30_000;
  const d = await deliveryTick({ db, dir, cfg, now: simNow, clock, sleep, transport, ownerChatId: OWNER, excludeUserIds: [OWNER], 
    monitor: { dryRunLog: monitorLogPath(dir) }, format: (ev) => formatAlert(ev, { toman: null, nextNews: nextHighImpact(news, ev.asOf, cfg.veto_detail.news_impact_keywords), disclaimer: cfg.alerts.disclaimer }) });
  ticks.push({ tick: teh(t), runErrors: run.errors, events: run.events, runnerDelivered: run.delivered, suppressed: run.suppressed, lag: d.stale.lagBars, stale: d.stale.stale,
    guard: d.guard.event, notices: d.guard.notices, halted: d.halted, held: d.fanout.held ?? null, fanoutQueued: d.fanout.queued, sent: d.drain.sent, monitor: d.monitor });
}
const mon = existsSync(monitorLogPath(dir)) ? readJsonl(monitorLogPath(dir)) : [];
const per = (uid: string) => { const m = sentLog.filter((x) => x.chat === uid);
  return { total: m.length, pause: m.filter((x) => x.text.startsWith('⏸')).length, resume: m.filter((x) => x.text.startsWith('▶️ داده')).length,
    alerts: m.filter((x) => !x.text.startsWith('⏸') && !x.text.startsWith('▶️ داده')).length, times: m.map((x) => `${teh(x.at)} ${x.text.split('\n')[0].slice(0, 70)}`) }; };
const users = { A: per(U.A), B: per(U.B), C: per(U.C), owner: per(OWNER) };
const liveUntouched = readdirSync(path.join(ROOT, 'data', 'alerts')).join(',');
const res = { tmp, window: { start: teh(S + Q + 2 * 60_000), end: teh(lastBar + Q + 2 * 60_000), outage: [teh(OUT0), teh(OUT1)], halt: [teh(HALT), teh(RESUME)] },
  ticks, users, monitor: mon.map((m: any) => ({ at: teh(m.at), class: m.class, text: m.text })), ownerEvents, runnerAlerts: readJsonl(files(dir).alerts).length, ignored: ignored.length, liveDir: liveUntouched };

const outMd = process.argv[2] ?? path.join(ROOT, '..', 'docs', `drill-${teh(Date.now()).slice(0, 10)}.md`);
writeFileSync(outMd.replace(/\.md$/, '.json'), JSON.stringify(res, null, 1));
const L: string[] = [`# تمرین سرتاسری (drill) — اجرای ${teh(Date.now())} تهران`, '',
  `محیط جدا: پوشه موقت \`${path.basename(tmp)}\` (رانر واقعی \`runAlerts\`، تیک تحویل واقعی، مسیر دریافت واقعی، dry-run). داده زنده \`data/alerts\` فقط خوانده شد (کندل‌های ذخیره به‌عنوان fixture)؛ هیچ فایلی از آن نوشته نشد.`,
  `زمان شبیه‌سازی (تهران): ${res.window.start} تا ${res.window.end}، هر ۱۵ دقیقه (:۰۲). قطعی منبع: ${res.window.outage[0]} تا ${res.window.outage[1]}. توقف مالک: /halt ${res.window.halt[0]} و /resume ${res.window.halt[1]}.`,
  `کاربران: A (پیش‌فرض)، B (PAXG خاموش)، C (بدون خط تومانی، سکوت ۰۲:۰۰–۰۶:۰۰)؛ مالک از fan-out مستثناست. پیش‌فرض‌های معماری رایگان (A31): نگهبان داده کهنه بیش از ۳ کندل، آستانه تأخیر پایش ۶۰۰ ثانیه.`, '',
  '## خلاصه هر کاربر (پیام‌های فرستاده‌شده در dry-run)', '| کاربر | کل | اعلان توقف | اعلان ادامه | هشدار/پاسخ دیگر |', '|---|---|---|---|---|',
  ...Object.entries(users).map(([k, v]) => `| ${k} | ${v.total} | ${v.pause} | ${v.resume} | ${v.alerts} |`), '',
  '## پایش مالک (مسیر جدا، dry-run ⇒ فایل لاگ)', ...(res.monitor.length ? res.monitor.map((m) => `- ${m.at} — ${m.class}: ${m.text.replace(/\n/g, ' / ')}`) : ['- —']), '',
  '## رویدادهای مالک', ...ownerEvents.map((x) => `- ${x}`), '',
  '## تیک‌ها', '| تیک (تهران) | رویداد رانر | خطای رانر | تأخیر داده (کندل) | کهنه | نگهبان | توقف مالک | نگه‌داشت | صف‌شده | ارسال |', '|---|---|---|---|---|---|---|---|---|---|',
  ...ticks.map((x) => `| ${x.tick} | ${x.events} | ${x.runErrors} | ${Object.values(x.lag).join('/')} | ${x.stale ? 'بله' : '—'} | ${x.guard ?? '—'}${x.notices ? ` (${x.notices})` : ''} | ${x.halted ? 'بله' : '—'} | ${x.held ?? '—'} | ${x.fanoutQueued} | ${x.sent} |`), '',
  '## پیام‌های هر کاربر (زمان تهران، خط اول)', ...Object.entries(users).flatMap(([k, v]) => [`### ${k}`, ...(v.times.length ? v.times.map((t) => `- ${t}`) : ['- —'])])];
writeFileSync(outMd, L.join('\n') + '\n');
console.log(JSON.stringify({ out: outMd, users: Object.fromEntries(Object.entries(users).map(([k, v]) => [k, { total: v.total, pause: v.pause, resume: v.resume, alerts: v.alerts }])), monitor: res.monitor.length, tmp }));
db.close();
