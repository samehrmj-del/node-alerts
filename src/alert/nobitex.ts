/**
 * Nobitex = Toman display + premium only (A2). Short timeout, NO retries; every failure returns { ok: false } —
 * callers never throw on it, so alerts are never blocked by Nobitex (tests/alerts-runner.test.ts).
 */
export interface NobitexQuote { ok: true; usdtIrt: number; btcIrt: number | null; at: number }
export interface NobitexFail { ok: false; error: string; at: number }
export type FetchLike = (url: string, init?: { signal?: AbortSignal; method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

export async function fetchNobitex(baseUrl: string, timeoutMs: number, f: FetchLike = fetch as any, now = Date.now()): Promise<NobitexQuote | NobitexFail> {
  try {
    const res = await f(`${baseUrl}/market/stats?srcCurrency=usdt,btc&dstCurrency=rls`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, at: now };
    const j = await res.json(), u = j?.stats?.['usdt-rls'], b = j?.stats?.['btc-rls'];
    const mid = (s: any) => { const bb = Number(s?.bestBuy), bs = Number(s?.bestSell), l = Number(s?.latest);
      return bb > 0 && bs > 0 ? (bb + bs) / 2 : l > 0 ? l : NaN; };
    const usdtRial = mid(u);
    if (!(usdtRial > 0)) return { ok: false, error: 'usdt-rls missing', at: now };
    const btcRial = mid(b);
    return { ok: true, usdtIrt: usdtRial / 10, btcIrt: btcRial > 0 ? btcRial / 10 : null, at: now };   // rial → toman
  } catch (e: any) {
    return { ok: false, error: String(e?.name === 'TimeoutError' ? 'timeout' : e?.message ?? e), at: now };
  }
}
/** BTC premium on Nobitex vs global: BTCIRT / (BTCUSDT × USDTIRT) − 1, in %. */
export const premiumPct = (btcIrt: number | null, btcUsdt: number, usdtIrt: number) =>
  btcIrt && btcUsdt > 0 && usdtIrt > 0 ? (btcIrt / (btcUsdt * usdtIrt) - 1) * 100 : null;
