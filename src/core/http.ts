export interface HttpCfg { timeout_ms: number; max_retries: number; backoff_base_ms: number; backoff_max_ms: number; min_interval_ms: number }
import { log } from './log.js';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }
const NO_RETRY = new Set([400, 401, 403, 404, 451]);
/** GET with timeout + exponential backoff (spec §15). Returns null on 404 when allow404. */
export async function httpGet(url: string, cfg: HttpCfg, opts: { headers?: Record<string, string>; binary?: boolean; allow404?: boolean } = {}): Promise<any> {
  let attempt = 0;
  for (;;) {
    try {
      const res = await fetch(url, { headers: opts.headers, signal: AbortSignal.timeout(cfg.timeout_ms) });
      if (res.status === 404 && opts.allow404) return null;
      if (!res.ok) throw new HttpError(res.status, `HTTP ${res.status} ${url}`);
      return opts.binary ? new Uint8Array(await res.arrayBuffer()) : await res.json();
    } catch (e: any) {
      attempt++;
      const fatal = e instanceof HttpError && NO_RETRY.has(e.status);
      if (fatal || attempt > cfg.max_retries) throw e;
      const wait = Math.min(cfg.backoff_max_ms, cfg.backoff_base_ms * 2 ** (attempt - 1));
      log('warn', 'http retry', { url, attempt, wait, err: String(e.message ?? e) });
      await sleep(wait);
    }
  }
}
export { sleep };
