/**
 * Runner → Worker payload (DECISIONS.md A33). RUNTIME-AGNOSTIC. The runner (GitHub Actions, US) computes MARKET events only: the
 * payload carries no user id, chat id, setting, token or subscriber — `assertNoUserData` enforces it on both sides (tested).
 * Idempotency: the Worker stores each run once (run id) and each event once (event key); a re-POST changes nothing.
 */
import type { AlertEvent } from './engine.js';
import type { NodesSnapshot } from './commands.js';

export interface IngestRun {
  runId: number; ghRunId: string | null; ghRunAttempt: number | null;
  startedAt: number; finishedAt: number;
  /** runner tick (fetch + engine + formatting) */ durationMs: number;
  /** job time from the first workflow step to the POST (JOB_STARTED_MS); billed minutes use max(durationMs, jobElapsedMs) */ jobElapsedMs: number | null;
  status: 'ok' | 'skipped_locked' | 'failed';
  newBars: Record<string, number>; lastBar: Record<string, string | null>;
  /** last processed 15m candle open per asset (stale-data guard on the Worker) */ lastTs: Record<string, number | null>;
  events: number; errors: number; warnings: number; nobitex: string;
}
export interface IngestEvent { key: string; asOf: number; status: string; message: string | null; ev: AlertEvent }
/** A43: last ≤ CANDLES_MAX closed 15m candles per asset for the mini-app chart: [openTsMs, o, h, l, c] (market data only). */
export type CandleRow = [number, number, number, number, number];
export const CANDLES_MAX = 288;
/** A45: display-only market context for the mini-app dashboard (trend, ADX, volatility regime, Nobitex rate/premium, upcoming news). */
export interface IngestContext {
  assets: Record<string, Record<string, unknown> | null>;
  nobitex: { usdtIrt: number; btcIrt: number | null; premiumPct: number | null; unitOk: boolean; at: number } | null;
  news: { ts: number; title: string; confirmed: boolean }[];
}
export interface IngestPayload { v: 1; run: IngestRun; events: IngestEvent[]; nodes?: Record<string, NodesSnapshot | null>; candles?: Record<string, CandleRow[]>; context?: IngestContext }

/** Keys that would mean user data leaked into the runner side. */
const USER_KEY = /^(chat|chat_?id|user|user_?id|uid|users|subscriber|subscribers|settings|token|bot_?token|owner|owner_?chat_?id|from|username|first_name|phone)$/i;
const BOT_TOKEN = /\d{6,12}:[A-Za-z0-9_-]{30,}/;
export function userDataHits(x: unknown, path = '$', out: string[] = []): string[] {
  if (Array.isArray(x)) x.forEach((v, i) => userDataHits(v, `${path}[${i}]`, out));
  else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) { if (USER_KEY.test(k)) out.push(`${path}.${k}`); userDataHits(v, `${path}.${k}`, out); }
  else if (typeof x === 'string' && BOT_TOKEN.test(x)) out.push(`${path} (token-like)`);
  return out;
}
export function assertNoUserData(p: unknown): void {
  const h = userDataHits(p);
  if (h.length) throw new Error(`ingest payload carries user data / secrets: ${h.slice(0, 5).join(', ')}`);
}
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
/** Shape check on the Worker side (after the HMAC check). Returns an error string or null. */
export function validatePayload(p: any): string | null {
  if (!p || p.v !== 1 || !p.run || !Array.isArray(p.events)) return 'shape';
  const r = p.run;
  if (!isNum(r.runId) || !isNum(r.startedAt) || !isNum(r.finishedAt) || !isNum(r.durationMs) || typeof r.status !== 'string' || !r.lastTs || typeof r.lastTs !== 'object') return 'run';
  for (const e of p.events) if (typeof e?.key !== 'string' || !e.key || e.key.length > 200 || !isNum(e.asOf) || !e.ev || e.ev.key !== e.key || (e.message !== null && typeof e.message !== 'string')) return 'event';
  if (p.events.length > 500) return 'too_many_events';
  if (p.candles !== undefined) {
    if (!p.candles || typeof p.candles !== 'object' || Array.isArray(p.candles)) return 'candles';
    for (const rows of Object.values(p.candles)) if (!Array.isArray(rows) || rows.length > CANDLES_MAX || rows.some((k: any) => !Array.isArray(k) || k.length !== 5 || !k.every(isNum))) return 'candles';
  }
  if (p.context !== undefined) {
    const c = p.context;
    if (!c || typeof c !== 'object' || !c.assets || typeof c.assets !== 'object' || !Array.isArray(c.news) || c.news.length > 10) return 'context';
    if (c.news.some((n: any) => !isNum(n?.ts) || typeof n?.title !== 'string' || n.title.length > 120)) return 'context';
    if (c.nobitex !== null && (typeof c.nobitex !== 'object' || !isNum(c.nobitex.usdtIrt))) return 'context';
    if (JSON.stringify(c).length > 20_000) return 'context';
  }
  if (userDataHits(p).length) return 'user_data';
  return null;
}

// ── A34 Actions minutes ────────────────────────────────────────────
/** GitHub bills each job rounded UP to the whole minute. */
export const billedMinutes = (ms: number) => Math.max(1, Math.ceil(Math.max(0, ms) / 60_000));
export const runBilledMs = (r: Pick<IngestRun, 'durationMs' | 'jobElapsedMs'>) => Math.max(r.durationMs, r.jobElapsedMs ?? 0);
export const PRIVATE_QUOTA_MIN = 2000;
/** beta-criteria-v3 §8 */ export const BETA_V3_MONTHLY_MAX_MIN = 1700;
export interface MinutesRunRow { runId: number | string; finishedAt: number; durationMs: number; jobElapsedMs?: number | null }
export interface MinutesReport { month: string; runs: number; billedMinutes: number; daysInMonth: number; daysElapsed: number; projectedMinutes: number;
  quota: number; projectedPctOfQuota: number; maxRunMs: number; meanRunMs: number | null; overBetaLimit: boolean }
const monthRange = (month: string) => { const m = /^(\d{4})-(\d{2})$/.exec(month); if (!m) throw new Error('month must be YYYY-MM'); const s = Date.UTC(+m[1], +m[2] - 1, 1), e = Date.UTC(+m[1], +m[2], 1); return [s, e] as const; };
export const monthOf = (ts: number) => new Date(ts).toISOString().slice(0, 7);
/** Monthly (UTC calendar month = GitHub billing month) sum of billed minutes and a linear projection to the whole month. */
export function minutesReport(rows: MinutesRunRow[], month: string, now: number, quota = PRIVATE_QUOTA_MIN): MinutesReport {
  const [s, e] = monthRange(month), seen = new Set<string>(), rs = rows.filter((r) => r.finishedAt >= s && r.finishedAt < e && !seen.has(String(r.runId)) && seen.add(String(r.runId)));
  const billed = rs.reduce((a, r) => a + billedMinutes(Math.max(r.durationMs, r.jobElapsedMs ?? 0)), 0);
  const days = (e - s) / 86_400_000, elapsed = Math.min(days, Math.max(0, (Math.min(now, e) - s) / 86_400_000));
  const projected = elapsed > 0 ? Math.round(billed / elapsed * days) : billed;
  const ms = rs.map((r) => Math.max(r.durationMs, r.jobElapsedMs ?? 0));
  return { month, runs: rs.length, billedMinutes: billed, daysInMonth: days, daysElapsed: +elapsed.toFixed(2), projectedMinutes: now >= e ? billed : projected,
    quota, projectedPctOfQuota: +(((now >= e ? billed : projected) / quota) * 100).toFixed(1), maxRunMs: ms.length ? Math.max(...ms) : 0,
    meanRunMs: ms.length ? Math.round(ms.reduce((a, b) => a + b, 0) / ms.length) : null, overBetaLimit: billed >= BETA_V3_MONTHLY_MAX_MIN || (now < e ? projected : billed) >= BETA_V3_MONTHLY_MAX_MIN };
}
export function minutesMd(r: MinutesReport): string {
  return [`## مصرف دقیقه GitHub Actions — ${r.month} (UTC)`, '',
    `- اجراها: ${r.runs} | دقیقه صورت‌حساب (⌈مدت/۶۰ ثانیه⌉ برای هر اجرا): **${r.billedMinutes}**`,
    `- روزهای گذشته از ماه: ${r.daysElapsed} از ${r.daysInMonth} | برآورد کل ماه: **${r.projectedMinutes}** (${r.projectedPctOfQuota}٪ از سهمیه ${r.quota} دقیقه)`,
    `- بیشترین مدت اجرا: ${(r.maxRunMs / 1000).toFixed(1)} s | میانگین: ${r.meanRunMs === null ? '—' : (r.meanRunMs / 1000).toFixed(1) + ' s'}`,
    `- معیار بتا v3 (< ${BETA_V3_MONTHLY_MAX_MIN} دقیقه در ماه، واقعی و برآورد): ${r.overBetaLimit ? '❌ رد' : '✅ برقرار'}`].join('\n');
}
