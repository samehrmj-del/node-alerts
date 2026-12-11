/**
 * Mini-app backend API (A13) — runtime-agnostic request handler (no server here; NOT deployed).
 * Every journal read goes through verified Telegram initData: header `Authorization: tma <initData>`
 * (or `X-Telegram-Init-Data: <initData>`). The verified user id is the only key used for journal queries,
 * so user A can never read user B's rows. No query parameter can choose another user.
 * Journal output never contains a win rate (A11; guarded).
 * A21–A24 (multi-user, closed beta): with `app` set, every request is gated like the bot — owner = admin, invited (BETA_OPEN=1) = user,
 * anyone else 403 beta_closed. Users read/change ONLY their own settings (on/off switches + quiet hours; thresholds locked) and accept
 * the privacy policy. Admin endpoints return invite-list management and AGGREGATE health only — no endpoint takes a user id to read
 * another user's journal or settings.
 */
import { verifyInitData } from './webapp-auth.js';
import { journalStats, tradeCalc, journalBannedHits } from './journal.js';
import type { JournalStore } from './journal-store.js';
import { isOwner, type AccessCfg } from './receive.js';
import { PRIVACY_FA, POLICY_VERSION, BETA_CLOSED_FA } from './privacy.js';
import { parseSwitch, setSwitch, parseQuiet, type UserSettings } from './settings.js';
import type { TokenBuckets } from './ratelimit.js';

export interface ApiReq { method: string; path: string; headers: Record<string, string | undefined>; body?: string }
export interface ApiRes { status: number; body: unknown; headers: Record<string, string> }
type P<T> = T | Promise<T>;
/** What the API needs from the multi-user store (AppDb implements it). */
export interface AppApi {
  access: AccessCfg;
  isAllowlisted(uid: string): P<boolean>;
  subscriber(uid: string): P<{ status: string; settings: UserSettings; acceptedAt: number | null; policyVersion: string | null } | null>;
  ensureSubscriber(uid: string, now: number): unknown; accept(uid: string, policyVersion: string, now: number): unknown;
  setSettings(uid: string, s: UserSettings, now: number): unknown;
  listInvites(): P<unknown>; createCode(now: number): P<string>; allow(uid: string, now: number, source?: 'admin' | 'code'): unknown;
  revoke(x: string, now: number): P<'code' | 'user' | null>; stats(from: number, to: number): P<unknown>;
  acceptedCount(excludeUserId?: string): P<number>;
}
export interface ApiDeps { botToken: string; journal: JournalStore; now: () => number; maxAgeSec?: number; allowOrigin?: string; app?: AppApi;
  /** A28: per-user token bucket (e.g. 60 requests / minute) → 429 + retry-after */
  rateLimit?: TokenBuckets;
  /** A43: mini-app market view (candles, nodes, POC/VAH/VAL, 7-day alert texts) — market data only, same beta gate as every route */
  market?: () => Promise<unknown> }

const json = (status: number, body: unknown, d: ApiDeps): ApiRes => ({ status, body, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
  ...(d.allowOrigin ? { 'access-control-allow-origin': d.allowOrigin, 'access-control-allow-headers': 'authorization, x-telegram-init-data, content-type', 'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS', vary: 'origin' } : {}) } });
const hdr = (h: ApiReq['headers'], k: string) => { const f = Object.keys(h).find((x) => x.toLowerCase() === k); return f ? h[f] : undefined; };
export function initDataFrom(h: ApiReq['headers']): string | null {
  const a = hdr(h, 'authorization'); if (a && /^tma\s+/i.test(a)) return a.replace(/^tma\s+/i, '');
  return hdr(h, 'x-telegram-init-data') ?? null;
}

export async function handleApi(req: ApiReq, d: ApiDeps): Promise<ApiRes> {
  const path = req.path.split('?')[0];
  if (req.method === 'OPTIONS') return json(204, null, d);
  if (!path.startsWith('/api/')) return json(404, { error: 'not_found' }, d);
  if (req.method !== 'GET' && !(d.app && (req.method === 'POST' || req.method === 'DELETE'))) return json(405, { error: 'method_not_allowed' }, d);
  const v = await verifyInitData(initDataFrom(req.headers), d.botToken, d.now(), d.maxAgeSec ?? 3600);
  if (!v.ok) return json(401, { error: 'unauthorized', reason: v.reason }, d);
  const uid = v.data.userId;
  if (d.rateLimit) { const w = d.rateLimit.take(uid, d.now()); if (w > 0) { const r = json(429, { error: 'rate_limited', retryAfterSec: Math.ceil(w / 1000) }, d); r.headers['retry-after'] = String(Math.ceil(w / 1000)); return r; } }
  if (d.app) { const r = await appRoutes(req, path, uid, d.app, d); if (r) return r; }
  if (req.method !== 'GET') return json(405, { error: 'method_not_allowed' }, d);
  if (path === '/api/me') return json(200, { userId: uid }, d);
  if (path === '/api/journal') {
    const rows = await d.journal.all(uid), s = journalStats(rows);
    const body = { userId: uid, n: s.n, nWithR: s.nWithR, totalNet: s.totalNet, totalFees: s.totalFees, expectancyUsd: s.expectancyUsd, expectancyR: s.expectancyR,
      ciUsd: s.ciUsd, ciR: s.ciR, cumR: s.cumR, maxDdUsd: s.maxDdUsd, maxDdR: s.maxDdR,
      perTrade: s.perTrade.map((t) => [t.closedAt, t.symbol, t.net, t.r]), equity: s.equity.map((e) => [e.closedAt, e.cumNet, e.cumR]),
      recent: [...rows].sort((a, b) => b.closedAt - a.closedAt || (b.id ?? 0) - (a.id ?? 0)).slice(0, 20)
        .map((t) => { const k = tradeCalc(t); return { id: t.id, symbol: t.symbol, side: t.side, entry: t.entry, exit: t.exit, size: t.size, fees: t.fees, net: k.net, r: k.r, reason: t.reason, openedAt: t.openedAt, closedAt: t.closedAt }; }) };
    if (journalBannedHits(JSON.stringify({ ...body, recent: body.recent.map(({ reason: _r, ...x }) => x) })).length) return json(500, { error: 'guard' }, d);
    return json(200, body, d);
  }
  return json(404, { error: 'not_found' }, d);
}

/** Multi-user routes (A21–A24). Returns null to fall through to the journal routes (already gated here). */
async function appRoutes(req: ApiReq, path: string, uid: string, app: AppApi, d: ApiDeps): Promise<ApiRes | null> {
  const now = d.now(), admin = isOwner(app.access, uid);
  if (!admin && !(app.access.betaOpen && await app.isAllowlisted(uid))) return json(403, { error: 'beta_closed', message: BETA_CLOSED_FA }, d);
  let body: any = {};
  if (req.method === 'POST') { try { body = req.body ? JSON.parse(req.body) : {}; } catch { return json(400, { error: 'bad_json' }, d); } }
  const sub = async () => app.subscriber(uid);
  const accepted = async () => { const s = await sub(); return !!s?.acceptedAt && s.policyVersion === POLICY_VERSION; };
  if (path === '/api/market' && req.method === 'GET') return d.market ? json(200, await d.market(), d) : json(404, { error: 'not_found' }, d);
  if (path === '/api/privacy' && req.method === 'GET') return json(200, { version: POLICY_VERSION, text: PRIVACY_FA }, d);
  if (path === '/api/me' && req.method === 'GET') {
    const s = await sub();
    return json(200, { userId: uid, role: admin ? 'admin' : 'user', accepted: await accepted(), policyVersion: POLICY_VERSION, status: s?.status ?? null, settings: s?.settings ?? null }, d);
  }
  if (path === '/api/accept' && req.method === 'POST') {
    if (body.policyVersion !== POLICY_VERSION || body.accept !== true) return json(400, { error: 'policy_version_mismatch', policyVersion: POLICY_VERSION }, d);
    const prev = await sub();
    if (!admin && !prev?.acceptedAt && (await app.acceptedCount(app.access.ownerUserId)) >= app.access.betaCap) return json(403, { error: 'beta_full' }, d);   // A28
    await app.ensureSubscriber(uid, now); await app.accept(uid, POLICY_VERSION, now); return json(200, { ok: true, acceptedAt: now, policyVersion: POLICY_VERSION }, d);
  }
  if (path === '/api/settings') {
    const s = await sub(); if (!s || !(await accepted())) return json(403, { error: 'not_accepted' }, d);
    if (req.method === 'GET') return json(200, { settings: s.settings }, d);
    if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' }, d);
    const keys = Object.keys(body);
    if (keys.some((k) => !['switch', 'on', 'quiet'].includes(k))) return json(400, { error: 'locked', message: 'فقط روشن/خاموش و ساعت سکوت؛ آستانه‌ها قابل تغییر نیستند' }, d);
    let n = s.settings;
    if ('switch' in body) { const k = typeof body.switch === 'string' ? parseSwitch(body.switch) : null; if (!k || typeof body.on !== 'boolean') return json(400, { error: 'bad_switch' }, d); n = setSwitch(n, k, body.on); }
    if ('quiet' in body) { try { n = { ...n, quiet: parseQuiet(String(body.quiet)) }; } catch { return json(400, { error: 'bad_quiet' }, d); } }
    await app.setSettings(uid, n, now); return json(200, { settings: n }, d);
  }
  if (path.startsWith('/api/admin/')) {
    if (!admin) return json(403, { error: 'forbidden' }, d);
    if (path === '/api/admin/health' && req.method === 'GET') return json(200, { stats: await app.stats(now - 86_400_000, now) }, d);
    if (path === '/api/admin/invites' && req.method === 'GET') return json(200, await app.listInvites(), d);
    if (path === '/api/admin/invites' && req.method === 'POST') {
      if (body.userId !== undefined) { if (!/^\d{1,20}$/.test(String(body.userId))) return json(400, { error: 'bad_user_id' }, d); await app.allow(String(body.userId), now, 'admin'); return json(200, { allowed: String(body.userId) }, d); }
      return json(200, { code: await app.createCode(now) }, d);
    }
    const m = /^\/api\/admin\/invites\/([A-Za-z0-9_-]{1,64})$/.exec(path);
    if (m && req.method === 'DELETE') { const r = await app.revoke(m[1], now); return json(r ? 200 : 404, { revoked: r }, d); }
    return json(404, { error: 'not_found' }, d);
  }
  if (path === '/api/journal' && req.method === 'GET' && !(await accepted())) return json(403, { error: 'not_accepted' }, d);
  return null;
}
