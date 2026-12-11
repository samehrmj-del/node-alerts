/**
 * Cloudflare Worker logic for architecture C (DECISIONS.md A33–A35). RUNTIME-AGNOSTIC (standard Request/Response, D1 API, injected fetch/
 * clock/sleep) so the same code is tested in Node against an in-memory SQLite fake of D1.
 *   cron (every 30 min)  → dispatch the GitHub Actions workflow (workflow_dispatch) → owner «no run for 45 min» alarm → delivery
 *   POST /ingest         → HMAC-SHA256 (body + timestamp, ±5 min window) → idempotent store of the run + market events → delivery
 *   POST /telegram       → secret-token header → `/claim` (A40, owner registration) | no owner yet ⇒ silent | the SAME routeUpdate/classify
 *                          + bot handler as v0.4 → replies via the queue
 *   /api/*               → the mini-app API (Telegram initData) on the D1 store
 *   GET /admin/owner     → HMAC-signed claim status (claimed/locked/attempts; no ids)
 *   GET /admin/runs, /admin/beta-v3 → HMAC-signed (same secret) aggregate run log / beta-v3 inputs for `alerts:minutes` / `alerts:report`
 * Delivery = stale-data guard → owner monitoring → fan-out (per-user on/off, quiet hours, locked daily cap) → 429-respecting send queue.
 * User data lives ONLY here (D1); the runner never sees it.
 */
import type { D1Database } from './d1.js';
import { D1Store } from './d1-store.js';
import { ALERTS_CFG } from './config.gen.js';
import { dispatchCfgFromEnv, dispatchWorkflow, type FetchFn } from './github.js';
import { verifyBody, TS_HEADER, SIG_HEADER } from '../../src/alert/ingest-auth.js';
import { validatePayload, minutesReport, monthOf, type IngestPayload, type IngestContext } from '../../src/alert/ingest-payload.js';
import { accessFromEnv, withOwner, routeUpdate, BetaReplyLimiter, type TgUpdate } from '../../src/alert/receive.js';
import { resolveOwner, isClaimUpdate, handleClaim } from './owner-claim.js';
import { TokenBuckets } from '../../src/alert/ratelimit.js';
import { handleBotUpdate, appButton } from '../../src/node/bot.js';
import { fanout, type FanoutSummary } from '../../src/node/fanout.js';
import { drainQueue, TelegramTransport, type Transport, type DrainSummary } from '../../src/node/send-queue.js';
import { staleCheck, staleGuard, monitorNotify, drainMonitor, latencyBreaches, STALE_MAX_BARS_DEFAULT, MON_LATENCY_MS_DEFAULT } from '../../src/alert/guards-core.js';
import { formatAlert, tehHm, tehDay } from '../../src/alert/format.js';
import { handleApi } from '../../src/alert/api.js';
import type { NodesSnapshot } from '../../src/alert/commands.js';
import { APP_HTML, APP_LW_JS } from './webapp.gen.js';

export interface WorkerEnv {
  DB: D1Database;
  TELEGRAM_BOT_TOKEN?: string; TELEGRAM_WEBHOOK_SECRET?: string; OWNER_CLAIM_SHA256?: string;
  /** optional override (local runs / tests); in production the owner is registered in D1 by /claim (A40) */
  OWNER_CHAT_ID?: string; OWNER_USER_ID?: string;
  BETA_OPEN?: string; BETA_CAP?: string; ALERTS_MODE?: string; OWNER_LIVE?: string; BOT_USERNAME?: string; /** A45 mini-app URL for web_app buttons */ APP_URL?: string;
  INGEST_HMAC_SECRET?: string;
  GH_DISPATCH_TOKEN?: string; GH_OWNER?: string; GH_REPO?: string; GH_WORKFLOW_FILE?: string; GH_REF?: string;
  STALE_GUARD_BARS?: string; MON_LATENCY_SEC?: string; ALARM_NO_RUN_MIN?: string; BOT_CMD_PER_MIN?: string; API_REQ_PER_MIN?: string; ALERTS_APP_ORIGIN?: string;
  [k: string]: unknown;
}
export interface Deps { fetch: FetchFn; now: () => number; sleep: (ms: number) => Promise<void>; transport?: Transport; log?: (o: Record<string, unknown>) => void }
export const ALARM_NO_RUN_MIN_DEFAULT = 45;
const ownerAlarmFa = (minutes: number, last: number | null) => `🚨 پایش: ${minutes} دقیقه است که هیچ اجرای کاملی از رانر GitHub Actions به Worker نرسیده${last ? ` (آخرین: ${tehHm(last)} تهران، ${tehDay(last)})` : ' (هنوز هیچ اجرایی ثبت نشده)'}. تا رسیدن داده تازه هشداری ساخته نمی‌شود.`;
const ownerRecoveryFa = (since: number, at: number) => `✅ پایش: اجرای کامل رانر دوباره رسید (${tehHm(at)} تهران). قطعی از ${tehHm(since)} تهران، حدود ${Math.round((at - since) / 60_000)} دقیقه.`;

const limiter = new BetaReplyLimiter();
let cmdBuckets: TokenBuckets | null = null, apiBuckets: TokenBuckets | null = null;
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
const num = (v: unknown, d: number) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n > 0 ? n : d; };

/** Telegram transport (ALERTS_MODE=telegram) or a log-only dry run (default — nothing leaves the Worker). */
export function transportFor(env: WorkerEnv, d: Deps, store?: D1Store): Transport {
  if (d.transport) return d.transport;
  if (env.ALERTS_MODE === 'telegram') { if (!env.TELEGRAM_BOT_TOKEN) throw new Error('TELEGRAM_BOT_TOKEN is not set'); return new TelegramTransport(env.TELEGRAM_BOT_TOKEN, d.fetch as any); }
  const dry: Transport = { mode: 'dry_run', async send(_chat: string, text: string) { d.log?.({ dry_run: true, len: text.length }); return { ok: true, status: 200 }; } };
  // A42: OWNER_LIVE=1 in dry_run ⇒ the registered owner's own replies/notices go out for real; alerts (kind 'alert') and every
  // other chat stay log-only. Lets the owner test commands, buttons, /halt and the stale guard without opening anything.
  if (!ownerLive(env) || !store) return dry;
  const live = new TelegramTransport(env.TELEGRAM_BOT_TOKEN!, d.fetch as any);
  return { mode: 'dry_run', async send(chat: string, text: string, buttons?: unknown, kind?: string) {
    const o = kind === 'alert' ? null : await resolveOwner(env, store);
    if (o && String(o.chatId) === String(chat)) return live.send(chat, text, buttons);
    return dry.send(chat, text);
  } };
}
export const ownerLive = (env: WorkerEnv) => env.ALERTS_MODE !== 'telegram' && env.OWNER_LIVE === '1' && !!env.TELEGRAM_BOT_TOKEN;
const ctEq = (a: string, b: string) => { if (a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; };

export interface DeliverSummary { stale: boolean; guard: string | null; halted: boolean; fanout: FanoutSummary; drain: DrainSummary; monitorSent: number; noOwner?: boolean }
const EMPTY_FANOUT: FanoutSummary = { events: 0, skippedDone: 0, skippedStale: 0, queued: 0, filtered: {} as FanoutSummary['filtered'] };
const EMPTY_DRAIN: DrainSummary = { sent: 0, dropped_stale: 0, failed: 0, blocked: 0, retries429: 0, retriesError: 0, unsubscribed: 0 };
/** One delivery pass: stale guard → owner monitoring → fan-out of recent ingested events → queue drain (bounded) → owner lane.
 *  A40: no owner registered yet ⇒ nothing is fanned out or sent (owner-lane notes stay queued in D1 and go out after /claim). */
export async function deliver(env: WorkerEnv, store: D1Store, d: Deps, maxRunMs = 20_000): Promise<DeliverSummary> {
  const now = d.now(), o = await resolveOwner(env, store);
  if (!o) { await store.pruneEvents(now - 7 * 86_400_000); return { stale: false, guard: null, halted: await store.halted(), fanout: EMPTY_FANOUT, drain: EMPTY_DRAIN, monitorSent: 0, noOwner: true }; }
  const transport = transportFor(env, d, store), owner = o.chatId;
  const last = await store.lastCompletedRun();
  const assets = [...ALERTS_CFG.assets] as string[];
  const chk = staleCheck(last ? { assets: Object.fromEntries(assets.map((a) => [a, { lastTs: last.lastTs[a] ?? null }])) } : null, assets, now, num(env.STALE_GUARD_BARS, STALE_MAX_BARS_DEFAULT));
  const guard = await staleGuard(store, chk, now);
  const lag = Object.entries(chk.lagBars).map(([a, l]) => `${a}: ${l === null ? 'بدون داده' : l + ' کندل'}`).join('، ');
  if (guard.event === 'pause') await monitorNotify(store, 'stale_data', `تأخیر داده: ${lag}. اعلان توقف برای ${guard.notices} کاربر در صف.`, now);
  if (guard.event === 'resume') await monitorNotify(store, 'stale_recovered', `داده به‌روز شد (${lag}). اعلان ادامه برای ${guard.notices} کاربر در صف.`, now);
  const latFrom = Number((await store.flag('mon_lat_from')) ?? now - 30 * 60_000);
  const lb = await latencyBreaches([], store, latFrom, num(env.MON_LATENCY_SEC, MON_LATENCY_MS_DEFAULT / 1000) * 1000);
  await store.setFlag('mon_lat_from', String(now), now);
  if (lb) await monitorNotify(store, 'latency_high', lb, now);
  const halted = await store.halted();
  const events = await store.recentEvents(now - ALERTS_CFG.max_alert_age_min * 60_000 - 60 * 60_000);
  const fo = await fanout({ db: store, now, dailyCap: ALERTS_CFG.daily_cap, maxAgeMin: ALERTS_CFG.max_alert_age_min, events, stale: chk.stale,
    format: (ev) => formatAlert(ev, { disclaimer: ALERTS_CFG.disclaimer }), buttons: (() => { const b = appButton(env.APP_URL); return b.length ? b : undefined; })() });
  const dr = await drainQueue({ db: store, transport, clock: d.now, sleep: d.sleep, holdAlerts: halted || chk.stale, maxRunMs });
  const ms = owner ? await drainMonitor(store, transport, owner, d.now, d.sleep) : 0;
  await store.pruneEvents(now - 7 * 86_400_000);
  return { stale: chk.stale, guard: guard.event, halted, fanout: fo, drain: dr, monitorSent: ms };
}

/** A35 owner alarm: no completed run ingested for ALARM_NO_RUN_MIN (45) minutes ⇒ ONE message per outage; ONE recovery message. */
export async function checkRunAlarm(env: WorkerEnv, store: D1Store, d: Deps): Promise<'alarm' | 'recovery' | 'none'> {
  const now = d.now(), lim = num(env.ALARM_NO_RUN_MIN, ALARM_NO_RUN_MIN_DEFAULT) * 60_000, o = await resolveOwner(env, store);
  if (!o) return 'none';                                                       // A40: no owner yet ⇒ no alarm sent (watch starts after /claim)
  const owner = o.chatId;
  let watch = Number(await store.flag('watch_since'));
  if (!watch) { watch = now; await store.setFlag('watch_since', String(now), now); }
  const last = await store.lastCompletedRun(), ref = last ? Math.max(last.ingestedAt, watch) : watch;
  const cur = await store.flag('run_outage'), out = cur ? JSON.parse(cur) as { since: number; at: number } : null;
  const t = transportFor(env, d, store);
  if (now - ref > lim) {
    if (out) return 'none';                                                   // already told for this outage
    const r = await t.send(owner, ownerAlarmFa(Math.round((now - ref) / 60_000), last?.ingestedAt ?? null));
    if (r.ok) { await store.setFlag('run_outage', JSON.stringify({ since: ref, at: now }), now); return 'alarm'; }
    return 'none';                                                             // retried on the next tick
  }
  if (out) {
    const r = await t.send(owner, ownerRecoveryFa(out.since, last?.ingestedAt ?? now));
    if (r.ok) { await store.setFlag('run_outage', null, now); return 'recovery'; }
  }
  return 'none';
}

export async function handleScheduled(env: WorkerEnv, d: Deps): Promise<{ dispatch: { ok: boolean; status: number }; alarm: string; deliver: DeliverSummary }> {
  const store = new D1Store(env.DB, d.now), now = d.now();
  let dispatch = { ok: false, status: -1 };
  try { dispatch = await dispatchWorkflow(dispatchCfgFromEnv(env), d.fetch); } catch (e: any) { d.log?.({ dispatch_config: String(e?.message ?? e) }); }
  await store.setFlag('last_dispatch', JSON.stringify({ at: now, ...dispatch }), now);
  if (!dispatch.ok) await monitorNotify(store, 'dispatch_failed', `ارسال workflow_dispatch به GitHub ناموفق بود (HTTP ${dispatch.status}).`, now);
  const alarm = await checkRunAlarm(env, store, d);
  return { dispatch, alarm, deliver: await deliver(env, store, d) };
}

/** POST /ingest — returns the response and the delivery work to run after it (ctx.waitUntil). */
export async function handleIngest(req: Request, env: WorkerEnv, d: Deps): Promise<{ res: Response; after?: () => Promise<unknown> }> {
  const body = await req.text();
  if (body.length > 2_000_000) return { res: json(413, { error: 'too_large' }) };
  const v = await verifyBody(env.INGEST_HMAC_SECRET, req.headers.get(TS_HEADER), req.headers.get(SIG_HEADER), body, d.now());
  if (!v.ok) { d.log?.({ ingest_rejected: v.reason }); return { res: json(401, { error: 'unauthorized', reason: v.reason }) }; }
  let p: IngestPayload; try { p = JSON.parse(body); } catch { return { res: json(400, { error: 'bad_json' }) }; }
  const bad = validatePayload(p); if (bad) return { res: json(400, { error: 'bad_payload', reason: bad }) };
  const store = new D1Store(env.DB, d.now), now = d.now();
  const r = await store.ingest(p, now);
  if (p.candles) for (const [a, c] of Object.entries(p.candles)) if (c.length && (ALERTS_CFG.assets as readonly string[]).includes(a)) await store.setFlag(`candles:${a}`, JSON.stringify(c), now);
  if (p.context) await store.setFlag('market_context', JSON.stringify(p.context), now);                                   // A45 dashboard
  if (p.nodes) for (const [a, n] of Object.entries(p.nodes)) if (n && (ALERTS_CFG.assets as readonly string[]).includes(a)) await store.setFlag(`nodes:${a}`, JSON.stringify(n), now);
  if (r.newRun && p.run.errors > 0) await monitorNotify(store, 'run_failed', `اجرای ${p.run.runId}: ${p.run.errors} خطا (${p.run.nobitex === 'fail' ? 'نوبیتکس در دسترس نبود؛ ' : ''}جزئیات در لاگ Actions).`, now);
  return { res: json(200, { ok: true, newRun: r.newRun, newEvents: r.newEvents }), after: () => deliver(env, store, d) };
}

export async function handleTelegram(req: Request, env: WorkerEnv, d: Deps): Promise<{ res: Response; after?: () => Promise<unknown> }> {
  const sec = req.headers.get('x-telegram-bot-api-secret-token') ?? '';
  if (!env.TELEGRAM_WEBHOOK_SECRET || !ctEq(sec, env.TELEGRAM_WEBHOOK_SECRET)) return { res: json(401, { error: 'unauthorized' }) };
  let u: TgUpdate; try { u = JSON.parse(await req.text()); } catch { return { res: json(200, { ok: true }) }; }   // never make Telegram retry garbage
  if (!u || typeof u !== 'object') return { res: json(200, { ok: true }) };
  const store = new D1Store(env.DB, d.now), t = transportFor(env, d, store);
  // A40: /claim never reaches the bot handler (its text is never queued, forwarded or logged)
  if (isClaimUpdate(u)) { await handleClaim(u, { store, hashHex: env.OWNER_CLAIM_SHA256, now: d.now(), send: (chat, text) => t.send(chat, text), log: d.log }); return { res: json(200, { ok: true }) }; }
  const o = await resolveOwner(env, store);
  if (!o) { d.log?.({ ignored: 'no_owner', update_id: typeof u.update_id === 'number' ? u.update_id : null }); return { res: json(200, { ok: true }) }; }   // silent to everyone
  const access = withOwner(accessFromEnv(env as any, { ownerOptional: true }), o.chatId, o.userId);
  cmdBuckets ??= new TokenBuckets(num(env.BOT_CMD_PER_MIN, 20), 60_000);
  const nodes = async (asset: string) => { const f = await store.flag(`nodes:${asset}`); return f ? JSON.parse(f) as NodesSnapshot : null; };
  await routeUpdate({ access, store, limiter, now: d.now,
    handle: (role, uid, upd) => handleBotUpdate(role, uid, upd, { db: store, now: d.now, ownerUserId: access.ownerUserId, botUsername: env.BOT_USERNAME, appUrl: env.APP_URL, nodes, betaCap: access.betaCap, cmdLimiter: cmdBuckets!,
      sendDirect: async (chat, text) => { await t.send(chat, text); } }),
    replyBetaClosed: async (chat, text) => { await t.send(chat, text); },
    logIgnored: (r) => d.log?.({ ignored: r.reason, update_id: r.update_id }) }, u);
  const cbFrom = String(u.callback_query?.from?.id ?? '');
  if (u.callback_query?.id && env.TELEGRAM_BOT_TOKEN && (env.ALERTS_MODE === 'telegram' || (ownerLive(env) && cbFrom === String(o.userId))))
    await d.fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ callback_query_id: u.callback_query.id }) }).catch(() => undefined);
  const halted = await store.halted();
  return { res: json(200, { ok: true }), after: () => drainQueue({ db: store, transport: t, clock: d.now, sleep: d.sleep, holdAlerts: halted, maxRunMs: 20_000 }) };
}

/** HMAC-signed admin reads (no user ids): signature over `${METHOD} ${path+query}`. */
async function handleAdmin(req: Request, url: URL, env: WorkerEnv, d: Deps): Promise<Response> {
  const v = await verifyBody(env.INGEST_HMAC_SECRET, req.headers.get(TS_HEADER), req.headers.get(SIG_HEADER), `${req.method} ${url.pathname}${url.search}`, d.now());
  if (!v.ok) return json(401, { error: 'unauthorized', reason: v.reason });
  const store = new D1Store(env.DB, d.now), now = d.now();
  if (url.pathname === '/admin/owner') {
    const r = await store.ownerClaim(), o = await resolveOwner(env, store);
    return json(200, { owner: o ? o.source : null, claimed: !!r?.ownerChatId, claimedAt: r?.claimedAt ?? null, wrongAttempts: r?.wrongAttempts ?? 0, locked: !!r?.lockedAt,
      lockedReason: r?.lockedReason ?? null, claimConfigured: /^[0-9a-fA-F]{64}$/.test(String(env.OWNER_CLAIM_SHA256 ?? '').trim()) });
  }
  if (url.pathname === '/admin/runs') {
    const month = url.searchParams.get('month') ?? monthOf(now);
    if (!/^\d{4}-\d{2}$/.test(month)) return json(400, { error: 'bad_month' });
    const [y, m] = month.split('-').map(Number), from = Date.UTC(y, m - 1, 1), to = Date.UTC(y, m, 1);
    const runs = await store.runsBetween(from, to);
    return json(200, { month, runs, report: minutesReport(runs, month, now) });
  }
  if (url.pathname === '/admin/beta-v3') {
    const from = Number(url.searchParams.get('from')), to = Number(url.searchParams.get('to') ?? now);
    if (!Number.isFinite(from) || !(to > from)) return json(400, { error: 'bad_range' });
    const i = await store.betaV3Inputs(from, to), runs = await store.runsBetween(from, to);
    const { bannedHits } = await import('../../src/alert/format.js');
    return json(200, { from, to, sent: i.sent, duplicates: i.duplicates, sendOk: i.sendOk, sendFailedExcl403: i.sendFailedExcl403,
      bannedText: i.texts.filter((x) => bannedHits(x).length || !x.endsWith(ALERTS_CFG.disclaimer)).length,
      runs: runs.filter((r) => r.status === 'ok').map((r) => ({ finishedAt: r.finishedAt, durationMs: r.durationMs, jobElapsedMs: r.jobElapsedMs, processed: Object.keys(r.lastTs).filter((a) => r.lastTs[a] !== null) })) });
  }
  return json(404, { error: 'not_found' });
}

/** A43: the mini-app market view — market data only (no user data): 15m candles, nodes, POC/VAH/VAL and the 7-day alert texts. */
export async function marketView(store: D1Store, now: number) {
  const assets = [], mc = await store.flag('market_context'), context = mc ? JSON.parse(mc) as IngestContext : null;
  for (const a of ALERTS_CFG.assets as readonly string[]) {
    const n = await store.flag(`nodes:${a}`), c = await store.flag(`candles:${a}`);
    const snap = n ? JSON.parse(n) as NodesSnapshot : null, rows = c ? JSON.parse(c) as number[][] : [];
    assets.push({ asset: a, candles: rows.map((k) => [Math.floor(k[0] / 1000), k[1], k[2], k[3], k[4]]), nodes: snap?.nodes ?? [], profile: snap?.profile ?? null,
      asOf: snap?.asOf ?? null, close: snap?.close ?? null, atr: snap?.atr ?? null, ctx: context?.assets?.[a] ?? null });
  }
  const alerts = (await store.recentEvents(now - 7 * 86_400_000)).filter((r) => r.ev?.asset && (ALERTS_CFG.assets as readonly string[]).includes(r.ev.asset))
    .map((r) => ({ asset: r.ev.asset, type: r.ev.type, dir: r.ev.dir ?? 0, asOf: r.ev.asOf, message: r.message ?? formatAlert(r.ev, { disclaimer: ALERTS_CFG.disclaimer }) }))
    .reverse();
  return { generatedAt: now, disclaimer: ALERTS_CFG.disclaimer, assets, alerts, nobitex: context?.nobitex ?? null, news: (context?.news ?? []).filter((n) => n.ts > now) };
}
/** A47: live (unclosed) 15m candles for the mini-app chart — public market data only, never used for alerts.
 *  Order: data-api.binance.vision (runner source, A3) → OKX → Kraken → Coinbase; per-isolate cache 4 s. Source shown in the app. */
type LiveRow = number[];  // [sec, o, h, l, c]
interface LiveSource { name: string; url: (a: string) => string | null; rows: (j: any) => LiveRow[] }
const UA = { 'user-agent': 'node-alerts/0.5.6 (+https://github.com/samehrmj-del/node-alerts)', accept: 'application/json' };
const LIVE_SOURCES: LiveSource[] = [
  { name: 'binance', url: (a) => ({ BTCUSDT: 'BTCUSDT', PAXGUSDT: 'PAXGUSDT' } as Record<string, string>)[a] ? `https://data-api.binance.vision/api/v3/klines?symbol=${a}&interval=15m&limit=3` : null,
    rows: (j) => (j as unknown[][]).map((k) => [Number(k[0]) / 1000, +k[1]!, +k[2]!, +k[3]!, +k[4]!]) },
  { name: 'okx', url: (a) => { const m: Record<string, string> = { BTCUSDT: 'BTC-USDT', PAXGUSDT: 'PAXG-USDT' }; return m[a] ? `https://www.okx.com/api/v5/market/candles?instId=${m[a]}&bar=15m&limit=3` : null; },
    rows: (j) => ((j.data ?? []) as unknown[][]).map((k) => [Number(k[0]) / 1000, +k[1]!, +k[2]!, +k[3]!, +k[4]!]) },
  { name: 'kraken', url: (a) => { const m: Record<string, string> = { BTCUSDT: 'XBTUSDT', PAXGUSDT: 'PAXGUSD' }; return m[a] ? `https://api.kraken.com/0/public/OHLC?pair=${m[a]}&interval=15` : null; },
    rows: (j) => { const r = j.result ?? {}; const k = Object.keys(r).find((x) => x !== 'last'); return k ? (r[k] as unknown[][]).slice(-3).map((c) => [Number(c[0]), +c[1]!, +c[2]!, +c[3]!, +c[4]!]) : []; } },
  { name: 'coinbase', url: (a) => { const m: Record<string, string> = { BTCUSDT: 'BTC-USDT', PAXGUSDT: 'PAXG-USD' }; return m[a] ? `https://api.exchange.coinbase.com/products/${m[a]}/candles?granularity=900` : null; },
    rows: (j) => (Array.isArray(j) ? (j as unknown[][]).slice(0, 3) : []).map((c) => [Number(c[0]), +c[3]!, +c[2]!, +c[1]!, +c[4]!]) },
];
const liveCache = new Map<string, { at: number; body: unknown }>();
export async function liveCandles(asset: string, d: Deps): Promise<Response> {
  if (!(ALERTS_CFG.assets as readonly string[]).includes(asset) || !LIVE_SOURCES[0]!.url(asset)) return json(404, { error: 'unknown_asset' });
  const now = d.now(), hit = liveCache.get(asset);
  if (hit && now - hit.at < 4000) return json(200, hit.body, { 'cache-control': 'public, max-age=3' });
  const tried: string[] = [];
  for (const src of LIVE_SOURCES) {
    const u = src.url(asset); if (!u) continue;
    try {
      const r = await d.fetch(u, { headers: UA }); tried.push(`${src.name}:${r.status}`);
      if (!r.ok) continue;
      const rows = src.rows(await r.json()).map((k) => [Math.floor(k[0]!), ...k.slice(1)]).filter((k) => k.length === 5 && k.every(Number.isFinite)).sort((x, y) => x[0]! - y[0]!);
      if (!rows.length) continue;
      const body = { asset, at: now, source: src.name, candles: rows, note: 'کندل جاری بسته نشده؛ هشدارها فقط با بسته‌شدن کندل ۱۵ دقیقه' };
      liveCache.set(asset, { at: now, body });
      return json(200, body, { 'cache-control': 'public, max-age=3' });
    } catch { tried.push(`${src.name}:err`); }
  }
  return json(502, { error: 'live_unavailable', tried });
}
const APP_CSP = "default-src 'none'; script-src 'self' 'unsafe-inline' https://telegram.org; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors https://web.telegram.org https://*.telegram.org; base-uri 'none'; form-action 'none'";
function serveApp(path: string): Response | null {
  const sec = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
  if (path === '/app') return new Response(null, { status: 301, headers: { location: '/app/' } });
  if (path === '/app/') return new Response(APP_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'content-security-policy': APP_CSP, ...sec } });
  if (path === '/app/lw.js') return new Response(APP_LW_JS, { headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=86400', ...sec } });
  return null;
}

export async function handleFetch(req: Request, env: WorkerEnv, d: Deps, waitUntil: (p: Promise<unknown>) => void = () => {}): Promise<Response> {
  const url = new URL(req.url);
  try {
    if (url.pathname === '/ingest' && req.method === 'POST') { const r = await handleIngest(req, env, d); if (r.after) waitUntil(r.after()); return r.res; }
    if (url.pathname === '/telegram' && req.method === 'POST') { const r = await handleTelegram(req, env, d); if (r.after) waitUntil(r.after()); return r.res; }
    if (url.pathname.startsWith('/admin/') && req.method === 'GET') return await handleAdmin(req, url, env, d);
    if (req.method === 'GET' && (url.pathname === '/app' || url.pathname.startsWith('/app/'))) return serveApp(url.pathname) ?? json(404, { error: 'not_found' });
    if (req.method === 'GET' && url.pathname.startsWith('/live/')) return await liveCandles(url.pathname.slice(6), d);
    if (url.pathname.startsWith('/api/')) {
      if (!env.TELEGRAM_BOT_TOKEN) return json(503, { error: 'not_configured' });
      const store = new D1Store(env.DB, d.now), o = await resolveOwner(env, store);
      if (!o) return json(503, { error: 'not_configured' });                                    // A40: no owner registered yet
      apiBuckets ??= new TokenBuckets(num(env.API_REQ_PER_MIN, 60), 60_000);
      const headers: Record<string, string> = {}; req.headers.forEach((v, k) => { headers[k] = v; });
      const r = await handleApi({ method: req.method, path: url.pathname + url.search, headers, body: req.method === 'GET' ? undefined : await req.text() },
        { botToken: env.TELEGRAM_BOT_TOKEN, journal: store.journal, now: d.now, market: () => marketView(store, d.now()), allowOrigin: env.ALERTS_APP_ORIGIN, rateLimit: apiBuckets, app: Object.assign(store, { access: withOwner(accessFromEnv(env as any, { ownerOptional: true }), o.chatId, o.userId) }) });
      return new Response(r.body === null ? null : JSON.stringify(r.body), { status: r.status, headers: r.headers });
    }
    if (url.pathname === '/health' && req.method === 'GET') return json(200, { ok: true });
    return json(404, { error: 'not_found' });
  } catch (e: any) { d.log?.({ error: String(e?.message ?? e).slice(0, 200) }); return json(500, { error: 'internal' }); }
}
