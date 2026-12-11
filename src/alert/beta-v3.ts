/**
 * beta-criteria-v3 metrics (docs/beta-exit-criteria-v3.md, DECISIONS.md A32). PURE. Used by `alerts:report` (local logs) and the
 * Worker's admin metrics (D1). Latency split by candle-close slot: «aligned» = the 15m candle closes at :00/:30 UTC (the run's own slot),
 * «non-aligned» = closes at :15/:45. Each group's median is reported only with n ≥ 30 in that group (else «نمونه کافی نیست»). n-independent
 * criteria (duplicates, gaps, minutes, failures, banned text) are reported separately, from day one.
 */
import { billedMinutes } from './ingest-payload.js';

export const V3 = { minN: 30, alignedMedianMs: 3 * 60_000, nonAlignedMedianMs: 18 * 60_000, gapMaxMs: 90 * 60_000, gapSoftMs: 45 * 60_000, gapSoftMaxPct: 3,
  monthlyMaxMin: 1700, failMaxPct: 1 } as const;
export const INSUFFICIENT_FA = 'نمونه کافی نیست';
/** asOf = candle close (UTC ms). */
export const isAligned = (asOf: number) => Math.round(asOf / 60_000) % 30 === 0;
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b), n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };
export interface LatencyGroup { n: number; medianMs: number | null; limitMs: number; verdict: 'pass' | 'fail' | 'insufficient' }
export function latencyGroups(sent: { asOf: number; latencyMs: number }[]): { total: number; aligned: LatencyGroup; nonAligned: LatencyGroup } {
  const g = (xs: number[], limit: number): LatencyGroup => { const n = xs.length; if (n < V3.minN) return { n, medianMs: null, limitMs: limit, verdict: 'insufficient' };
    const m = median(xs)!; return { n, medianMs: m, limitMs: limit, verdict: m < limit ? 'pass' : 'fail' }; };
  const a = sent.filter((x) => isAligned(x.asOf)).map((x) => x.latencyMs), b = sent.filter((x) => !isAligned(x.asOf)).map((x) => x.latencyMs);
  return { total: sent.length, aligned: g(a, V3.alignedMedianMs), nonAligned: g(b, V3.nonAlignedMedianMs) };
}
export interface GapReport { asset: string; runs: number; maxGapMs: number; over90: number; soft45to90: number; softPct: number; verdict: 'pass' | 'fail' }
/** Gaps between consecutive completed runs that processed the asset (finishedAt of runs with lastTs set), plus the edges of the period. */
export function gapReport(asset: string, runFinishes: number[], from: number, to: number): GapReport {
  const t = [...runFinishes].filter((x) => x >= from && x <= to).sort((a, b) => a - b), pts = [from, ...t, to];
  let max = 0, over = 0, soft = 0;
  for (let i = 1; i < pts.length; i++) { const g = pts[i] - pts[i - 1]; max = Math.max(max, g); if (g > V3.gapMaxMs) over++; else if (g > V3.gapSoftMs) soft++; }
  const pct = t.length ? soft / t.length * 100 : (soft ? 100 : 0);
  return { asset, runs: t.length, maxGapMs: max, over90: over, soft45to90: soft, softPct: +pct.toFixed(2), verdict: over === 0 && pct <= V3.gapSoftMaxPct && t.length > 0 ? 'pass' : 'fail' };
}
export interface V3Input {
  from: number; to: number;
  sent: { asOf: number; latencyMs: number }[];
  runs: { finishedAt: number; durationMs: number; jobElapsedMs?: number | null; processed: string[] }[];
  assets: string[];
  duplicates: number; bannedText: number; sendOk: number; sendFailedExcl403: number;
  /** per UTC month: billed minutes + projection (from minutesReport) */ months?: { month: string; billedMinutes: number; projectedMinutes: number }[];
}
export function betaV3Md(x: V3Input): string[] {
  const L = latencyGroups(x.sent), gaps = x.assets.map((a) => gapReport(a, x.runs.filter((r) => r.processed.includes(a)).map((r) => r.finishedAt), x.from, x.to));
  const ok = (b: boolean) => b ? '✅ برقرار' : '❌ رد', min = (ms: number) => `${(ms / 60_000).toFixed(1)} دقیقه`;
  const fails = x.sendOk + x.sendFailedExcl403 ? x.sendFailedExcl403 / (x.sendOk + x.sendFailedExcl403) * 100 : 0;
  const billed = x.runs.reduce((a, r) => a + billedMinutes(Math.max(r.durationMs, r.jobElapsedMs ?? 0)), 0);
  const lat = (name: string, g: LatencyGroup) => `- ${name}: n=${g.n} — ${g.verdict === 'insufficient' ? `${INSUFFICIENT_FA} (n=${g.n}، حداقل ${V3.minN})؛ بتا ادامه می‌یابد` : `میانه ${min(g.medianMs!)} (حد < ${min(g.limitMs)}) ${ok(g.verdict === 'pass')}`}`;
  return ['', '## معیارهای بتا v3', '', '### مستقل از n (داوری از روز اول)',
    `- هشدار تکراری: ${x.duplicates} ${ok(x.duplicates === 0)}`,
    `- پیام با واژه ممنوع: ${x.bannedText} ${ok(x.bannedText === 0)}`,
    `- ارسال ناموفق (بدون 403): ${x.sendFailedExcl403} از ${x.sendOk + x.sendFailedExcl403} = ${fails.toFixed(2)}٪ ${ok(fails < V3.failMaxPct)}`,
    ...gaps.map((g) => `- شکاف ${g.asset}: اجراها ${g.runs}، بیشترین ${min(g.maxGapMs)}، > ۹۰ دقیقه: ${g.over90}، ۴۵–۹۰ دقیقه: ${g.soft45to90} (${g.softPct}٪ اجراها، حد ≤ ۳٪) ${ok(g.verdict === 'pass')}`),
    `- دقیقه‌های Actions در این بازه: ${billed} (${x.runs.length} اجرا)`,
    ...(x.months ?? []).map((m) => `- ماه ${m.month}: واقعی ${m.billedMinutes}، برآورد کل ماه ${m.projectedMinutes} (حد < ${V3.monthlyMaxMin}) ${ok(m.billedMinutes < V3.monthlyMaxMin && m.projectedMinutes < V3.monthlyMaxMin)}`),
    '- نشت بین کاربران و /delete: با تست خودکار و بازبینی دستی (در این گزارش اندازه‌گیری نمی‌شود).',
    '', '### تأخیر (وابسته به n؛ بسته‌شدن کندل → ارسال)',
    `- کل هشدارهای ارسال‌شده: ${L.total}${L.total < V3.minN ? ` — ${INSUFFICIENT_FA} برای داوری تأخیر` : ''}`,
    lat('هم‌تراز (:00/:30 UTC)', L.aligned), lat('غیرهم‌تراز (:15/:45 UTC)', L.nonAligned)];
}
