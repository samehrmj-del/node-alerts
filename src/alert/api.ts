/**
 * Mini-app backend API (A13) — runtime-agnostic request handler (no server here; NOT deployed).
 * Every journal read goes through verified Telegram initData: header `Authorization: tma <initData>`
 * (or `X-Telegram-Init-Data: <initData>`). The verified user id is the only key used for journal queries,
 * so user A can never read user B's rows. No query parameter can choose another user.
 * Journal output never contains a win rate (A11; guarded).
 */
import { verifyInitData } from './webapp-auth.js';
import { journalStats, tradeCalc, journalBannedHits } from './journal.js';
import type { JournalStore } from './journal-store.js';

export interface ApiReq { method: string; path: string; headers: Record<string, string | undefined> }
export interface ApiRes { status: number; body: unknown; headers: Record<string, string> }
export interface ApiDeps { botToken: string; journal: JournalStore; now: () => number; maxAgeSec?: number; allowOrigin?: string }

const json = (status: number, body: unknown, d: ApiDeps): ApiRes => ({ status, body, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
  ...(d.allowOrigin ? { 'access-control-allow-origin': d.allowOrigin, 'access-control-allow-headers': 'authorization, x-telegram-init-data', vary: 'origin' } : {}) } });
const hdr = (h: ApiReq['headers'], k: string) => { const f = Object.keys(h).find((x) => x.toLowerCase() === k); return f ? h[f] : undefined; };
export function initDataFrom(h: ApiReq['headers']): string | null {
  const a = hdr(h, 'authorization'); if (a && /^tma\s+/i.test(a)) return a.replace(/^tma\s+/i, '');
  return hdr(h, 'x-telegram-init-data') ?? null;
}

export async function handleApi(req: ApiReq, d: ApiDeps): Promise<ApiRes> {
  const path = req.path.split('?')[0];
  if (req.method === 'OPTIONS') return json(204, null, d);
  if (!path.startsWith('/api/')) return json(404, { error: 'not_found' }, d);
  if (req.method !== 'GET') return json(405, { error: 'method_not_allowed' }, d);
  const v = await verifyInitData(initDataFrom(req.headers), d.botToken, d.now(), d.maxAgeSec ?? 3600);
  if (!v.ok) return json(401, { error: 'unauthorized', reason: v.reason }, d);
  const uid = v.data.userId;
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
