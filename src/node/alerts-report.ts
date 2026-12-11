/** Daily report for the private test (A8): alerts by type/status, errors, source outages, latency from candle close, run gaps. NODE-ONLY.
 *  A14: `buildMetrics` / `buildRangeReport` — test-run metrics for any period (the 2-day temporary run, or a day). */
import { existsSync, readFileSync } from 'node:fs';
import { files, readJsonl } from './alerts-runner.js';
import { v02Split, type ReleaseMark } from './release-marks.js';
import { betaV3Md, type V3Input } from '../alert/beta-v3.js';
import { minutesReport, monthOf } from '../alert/ingest-payload.js';
import { bannedHits } from '../alert/format.js';
/** A18: latency median/worst are reported only from this many delivered alerts; below it «نمونه کافی نیست» (n). */
export const MIN_LATENCY_N = 30;
const latencyText = (lat: number[], full = false) => lat.length < MIN_LATENCY_N ? `نمونه کافی نیست (n=${lat.length}، حداقل ${MIN_LATENCY_N})`
  : full ? `n=${lat.length}: کمینه ${sec(Math.min(...lat))}، میانه ${sec(median(lat)!)}، p95 ${sec(pct(lat, 0.95))}، بدترین ${sec(Math.max(...lat))}`
  : `n=${lat.length}: میانه ${sec(median(lat)!)}، بدترین ${sec(Math.max(...lat))}`;
const TEH = 3.5 * 3_600_000;
export const tehranDayRange = (day: string) => { const [y, m, d] = day.split('-').map(Number); const s = Date.UTC(y, m - 1, d) - TEH; return [s, s + 86_400_000] as const; };
export const tehranDay = (ts: number) => { const d = new Date(ts + TEH), p = (n: number) => String(n).padStart(2, '0'); return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`; };
const tehHm = (ts: number) => { const d = new Date(ts + TEH), p = (n: number) => String(n).padStart(2, '0'); return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`; };
const pct = (a: number[], q: number) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1) + 0.5))]; };
const sec = (ms: number) => !Number.isFinite(ms) ? '—' : Math.abs(ms) < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(1) + ' s';
const mx = (a: number[]) => a.length ? Math.max(...a) : NaN;

export function buildReport(dir: string, day: string, expectedEveryMin = 15, opt: { split?: ReleaseMark; intrabarEnv?: string } = {}): string {
  const F = files(dir), [s, e] = tehranDayRange(day), inDay = (t: number) => t >= s && t < e;
  const ev = readJsonl(F.alerts).filter((r) => (r.kind === 'event' || r.kind === 'event_retry') && inDay(r.sentAt ?? r.asOf));
  const allRuns = readJsonl(F.runs), errs = readJsonl(F.errors).filter((r) => inDay(r.at)), runs = allRuns.filter((r) => inDay(r.at));
  const prevStart = allRuns.filter((r) => r.kind === 'run_start' && r.at < s).map((r) => r.at).sort((a, b) => b - a)[0];   // gap that crosses midnight
  const starts = runs.filter((r) => r.kind === 'run_start'), fin = runs.filter((r) => r.kind === 'run_finish'), locked = runs.filter((r) => r.kind === 'run_skipped_locked');
  const delivered = ev.filter((r) => r.status === 'sent' || r.status === 'dry_run');
  const L: string[] = [`# گزارش روزانه ابزار هشدار — ${day} (روز تهران)`, '',
    `بازه: ${new Date(s).toISOString()} تا ${new Date(e).toISOString()} (UTC). حالت ارسال: ${[...new Set(fin.map((r) => r.mode))].join('، ') || '—'}.`, '',
    '## اجراها', `- شروع: ${starts.length} | پایان موفق: ${fin.length} | ردشده به‌خاطر قفل: ${locked.length} | بدون پایان (کرش؟): ${starts.length - fin.length - 0}`];
  const st = [...(prevStart !== undefined ? [prevStart] : []), ...starts.map((r) => r.at)].sort((a, b) => a - b), gaps: string[] = [];
  for (let k = 1; k < st.length; k++) if (st[k] - st[k - 1] > (expectedEveryMin * 1.5) * 60_000) gaps.push(`${tehHm(st[k - 1])}→${tehHm(st[k])}`);
  L.push(`- فاصله‌های بیش از ${expectedEveryMin * 1.5} دقیقه بین اجراها (اجرای جاافتاده، با پر کردن خودکار): ${gaps.length ? gaps.join('، ') : 'ندارد'}`);
  const dur = fin.map((r) => r.durationMs), lag = starts.map((r) => r.startLagMs).filter((x) => Number.isFinite(x));
  L.push(`- مدت اجرا: میانه ${sec(pct(dur, 0.5))}، بیشینه ${sec(mx(dur))} | تأخیر شروع اجرا از بسته‌شدن کندل: میانه ${sec(pct(lag, 0.5))}، بیشینه ${sec(lag.length ? Math.max(...lag) : NaN)}`, '');
  L.push('## هشدارها', '| نوع | دارایی | ارسال/dry-run | قدیمی (ارسال نشد) | سقف روزانه | درون‌کندلی | ناموفق |', '|---|---|---|---|---|---|---|');
  const keys = [...new Set(ev.map((r) => `${r.type}|${r.asset}`))].sort();
  for (const k of keys) { const [t, a] = k.split('|'), x = ev.filter((r) => r.type === t && r.asset === a), c = (s: string) => x.filter((r) => r.status === s).length;
    L.push(`| ${t} | ${a} | ${c('sent') + c('dry_run')} | ${c('suppressed_stale')} | ${c('suppressed_cap')} | ${c('suppressed_by_intrabar')} | ${c('send_failed') + c('blocked_banned_text')} |`); }
  if (!keys.length) L.push('| — | — | ۰ | ۰ | ۰ | ۰ | ۰ |');
  const lat = delivered.map((r) => r.latencyMs).filter((x) => Number.isFinite(x));
  L.push('', `**تأخیر از بسته‌شدن کندل تا ارسال/نوشتن**: ${latencyText(lat, true)}.`, '');
  L.push('## خطاها و قطعی منبع', '| نوع | منبع | تعداد | نمونه |', '|---|---|---|---|');
  const ek = [...new Set(errs.map((r) => `${r.kind}|${r.source ?? ''}`))];
  for (const k of ek) { const [kd, src] = k.split('|'), x = errs.filter((r) => r.kind === kd && (r.source ?? '') === src);
    L.push(`| ${kd} | ${src || '—'} | ${x.length} | ${String(x[0].error ?? x[0].asset ?? '').slice(0, 80).replace(/\|/g, '/')} |`); }
  if (!ek.length) L.push('| — | — | ۰ | — |');
  L.push('', ...metricsMd(buildMetrics(dir, s, e, { split: opt.split }), opt.intrabarEnv));
  L.push(...localV3Md(dir, s, e));
  L.push('', '## پیام‌های ارسالی', ...delivered.slice(-20).map((r) => `- ${tehHm(r.sentAt)} | ${r.asset} | ${r.type} | تأخیر ${sec(r.latencyMs)}`), '',
    'هشدار اطلاعاتی است، توصیه معامله نیست');
  return L.join('\n') + '\n';
}

// ── A14: run metrics for any period ───────────────────────────────────────────────────────────────────────────────
const Q15 = 15 * 60_000;
export interface SymbolCoverage { asset: string; expected: number; processed: number; pct: number | null; missing: { fromOpen: number; toOpen: number; bars: number }[]; sourceGaps: number; storeStart: number | null }
export interface RunMetrics {
  from: number; to: number;
  runs: { total: number; finished: number; failed: number; inProgress: number; withErrors: number; skippedLocked: number };
  coverage: SymbolCoverage[];
  latency: { n: number; medianMs: number | null; worstMs: number | null; worstKey: string | null };
  duplicates: { emittedKeysGt1: number; extraEmissions: number; deliveredKeysGt1: number };
  failedSends: number; retriesDelivered: number;
  outages: { total: number; bySource: Record<string, number>; nobitexUnavailable: number; sourceGapErrors: number };
  /** A17: before/after the exact alert-v0.2 tag instant, attributed by run start (runId; asOf for records without one). */
  split: { mark: ReleaseMark; pre: SplitSide; post: SplitSide };
  /** A18: intrabar mode logged on run_start (true/false; 'unlogged' for runs before the field existed). */
  intrabarRuns: { on: number; off: number; unlogged: number };
}
export interface SplitSide { runs: number; events: number; delivered: number; latencyMs: number[] }
const median = (a: number[]) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
/** Metrics over [from, to) (UTC ms). Runs/events/errors are attributed by run time (runId); candle coverage covers every 15m bar
 *  that opened at/after `from` and closed by min(to, last finished run). `now` marks a run without finish < lockStaleMin old as in progress. */
export function buildMetrics(dir: string, from: number, to: number, opt: { assets?: string[]; now?: number; lockStaleMin?: number; split?: ReleaseMark } = {}): RunMetrics {
  const F = files(dir), now = opt.now ?? Date.now(), stale = (opt.lockStaleMin ?? 10) * 60_000, inR = (t: number) => t >= from && t < to;
  const runs = readJsonl(F.runs), starts = runs.filter((r) => r.kind === 'run_start' && inR(r.at)), fins = runs.filter((r) => r.kind === 'run_finish');
  const finById = new Map(fins.map((r) => [r.runId, r]));
  let failed = 0, inProgress = 0;
  for (const r of starts) if (!finById.has(r.runId)) { if (now - r.at < stale) inProgress++; else failed++; }
  const finIn = starts.map((r) => finById.get(r.runId)).filter(Boolean) as any[];
  const lastFin = finIn.length ? Math.max(...finIn.map((r) => r.at)) : null;
  const errs = readJsonl(F.errors).filter((r) => inR(r.runId ?? r.at));
  const state = existsSync(F.state) ? JSON.parse(readFileSync(F.state, 'utf8')) : { assets: {} };
  const assets = opt.assets ?? [...new Set([...Object.keys(state.assets ?? {}), ...finIn.flatMap((r) => Object.keys(r.newBars ?? {}))])].sort();
  const coverage: SymbolCoverage[] = assets.map((asset) => {
    const store: { ts: number }[] = existsSync(F.store(asset)) ? JSON.parse(readFileSync(F.store(asset), 'utf8')) : [];
    const have = new Set(store.map((k) => k.ts)), lastTs: number | null = state.assets?.[asset]?.lastTs ?? null;
    const end = lastFin === null ? from : Math.min(to, lastFin), first = Math.ceil(from / Q15) * Q15, missing: SymbolCoverage['missing'] = [];
    let expected = 0, processed = 0, run: SymbolCoverage['missing'][number] | null = null;
    for (let t = first; t + Q15 <= end; t += Q15) {
      expected++;
      if (have.has(t) && lastTs !== null && t <= lastTs) { processed++; run = null; continue; }
      if (run && run.toOpen === t - Q15) { run.toOpen = t; run.bars++; } else { run = { fromOpen: t, toOpen: t, bars: 1 }; missing.push(run); }
    }
    return { asset, expected, processed, pct: expected ? processed / expected : null, missing, storeStart: store.length ? store[0].ts : null,
      sourceGaps: errs.filter((r) => r.kind === 'source_gap' && r.asset === asset).length };
  });
  const ev = readJsonl(F.alerts).filter((r) => (r.kind === 'event' || r.kind === 'event_retry') && inR(r.runId ?? r.asOf));
  const delivered = ev.filter((r) => r.status === 'sent' || r.status === 'dry_run'), lat = delivered.filter((r) => Number.isFinite(r.latencyMs));
  const worst = lat.length ? lat.reduce((a, b) => (b.latencyMs > a.latencyMs ? b : a)) : null;
  const cnt = (rs: any[]) => { const m = new Map<string, number>(); for (const r of rs) m.set(r.key, (m.get(r.key) ?? 0) + 1); return m; };
  const em = cnt(ev.filter((r) => r.kind === 'event')), dl = cnt(delivered);
  const outs = errs.filter((r) => r.kind === 'source_outage'), bySource: Record<string, number> = {};
  for (const r of outs) { const k = `${r.source ?? '?'}${r.asset ? ':' + r.asset : ''}`; bySource[k] = (bySource[k] ?? 0) + 1; }
  const mark = opt.split ?? v02Split(), at = (r: any) => r.runId ?? r.asOf, side = (pre: boolean): SplitSide => {
    const f = (r: any) => (at(r) < mark.utcMs) === pre, d = delivered.filter(f);
    return { runs: starts.filter((r) => (r.at < mark.utcMs) === pre).length, events: ev.filter((r) => r.kind === 'event').filter(f).length,
      delivered: d.length, latencyMs: d.map((r) => r.latencyMs).filter((x) => Number.isFinite(x)) };
  };
  const ib = { on: starts.filter((r) => r.intrabar === true).length, off: starts.filter((r) => r.intrabar === false).length, unlogged: starts.filter((r) => typeof r.intrabar !== 'boolean').length };
  return { from, to, split: { mark, pre: side(true), post: side(false) }, intrabarRuns: ib,
    runs: { total: starts.length, finished: finIn.length, failed, inProgress, withErrors: finIn.filter((r) => r.errors > 0).length,
      skippedLocked: runs.filter((r) => r.kind === 'run_skipped_locked' && inR(r.at)).length },
    coverage,
    latency: { n: lat.length, medianMs: median(lat.map((r) => r.latencyMs)), worstMs: worst?.latencyMs ?? null, worstKey: worst?.key ?? null },
    duplicates: { emittedKeysGt1: [...em.values()].filter((v) => v > 1).length, extraEmissions: [...em.values()].reduce((a, v) => a + Math.max(0, v - 1), 0),
      deliveredKeysGt1: [...dl.values()].filter((v) => v > 1).length },
    failedSends: ev.filter((r) => r.status === 'send_failed').length, retriesDelivered: delivered.filter((r) => r.kind === 'event_retry').length,
    outages: { total: outs.length, bySource, nobitexUnavailable: errs.filter((r) => r.kind === 'nobitex_unavailable').length, sourceGapErrors: errs.filter((r) => r.kind === 'source_gap').length } };
}
const fmtTeh = (ts: number) => `${tehranDay(ts)} ${tehHm(ts)}`;
const isoS = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
export function metricsMd(m: RunMetrics, intrabarEnv?: string): string[] {
  const L = ['## معیارهای اجرای آزمایشی', `بازه: ${fmtTeh(m.from)} تا ${fmtTeh(m.to)} تهران.`, '',
    '| معیار | مقدار |', '|---|---|',
    `| اجراها (کل / پایان موفق / ناموفق / در حال اجرا) | ${m.runs.total} / ${m.runs.finished} / ${m.runs.failed} / ${m.runs.inProgress} |`,
    `| اجراهای دارای خطا (ثبت‌شده در errors) / ردشده به‌خاطر قفل | ${m.runs.withErrors} / ${m.runs.skippedLocked} |`];
  for (const c of m.coverage) L.push(`| کندل ۱۵ دقیقه پردازش‌شده بدون شکاف — ${c.asset} | ${c.pct === null ? '—' : (c.pct * 100).toFixed(2) + '٪'} (${c.processed}/${c.expected})${c.missing.length ? '؛ جاافتاده: ' + c.missing.slice(0, 5).map((x) => `${fmtTeh(x.fromOpen)}${x.bars > 1 ? '→' + tehHm(x.toOpen) : ''} (${x.bars})`).join('، ') : ''}${c.sourceGaps ? `؛ شکاف منبع: ${c.sourceGaps}` : ''} |`);
  L.push(`| تأخیر بسته‌شدن کندل → ارسال/نوشتن dry-run | ${m.latency.n < MIN_LATENCY_N ? `نمونه کافی نیست (n=${m.latency.n}، حداقل ${MIN_LATENCY_N})` : `n=${m.latency.n}: میانه ${sec(m.latency.medianMs ?? NaN)}، بدترین ${sec(m.latency.worstMs ?? NaN)}`} |`,
    `| هشدار تکراری (کلید رویداد بیش از یک بار) | ثبت: ${m.duplicates.emittedKeysGt1} کلید (${m.duplicates.extraEmissions} اضافه) / ارسال: ${m.duplicates.deliveredKeysGt1} |`,
    `| ارسال ناموفق | ${m.failedSends}${m.retriesDelivered ? ` (بعداً با تلاش دوباره رسید: ${m.retriesDelivered})` : ''} |`,
    `| قطعی منبع (source_outage) | ${m.outages.total}${m.outages.total ? ' — ' + Object.entries(m.outages.bySource).map(([k, v]) => `${k}: ${v}`).join('، ') : ''} |`,
    `| نوبیتکس در دسترس نبود (فقط نمایش، هشدار را متوقف نمی‌کند) | ${m.outages.nobitexUnavailable} |`,
    `| حالت درون‌کندلی (ALERTS_INTRABAR) در اجراها | خاموش: ${m.intrabarRuns.off} / روشن: ${m.intrabarRuns.on} / ثبت‌نشده (پیش از v0.3؛ پیکربندی آن زمان: خاموش): ${m.intrabarRuns.unlogged}${intrabarEnv !== undefined ? ` — محیط گزارش: ALERTS_INTRABAR=${intrabarEnv}` : ''} |`);
  const sp = m.split, row = (lbl: string, x: SplitSide) => `| ${lbl} | ${x.runs} | ${x.events} | ${x.delivered} | ${latencyText(x.latencyMs)} |`;
  L.push('', `### تفکیک قبل/بعد از ${sp.mark.tag}`,
    `مرز دقیق: ${isoS(sp.mark.utcMs)} (UTC) = ${fmtTeh(sp.mark.utcMs)} تهران — ${sp.mark.source === 'tagger_date' ? 'تاریخ tagger برچسب annotated' : 'تاریخ commit برچسب سبک'}؛ commit ${sp.mark.commit.slice(0, 7)}. انتساب با زمان شروع اجرا (runId).`, '',
    '| بخش | اجراها | رویداد ثبت‌شده | ارسال/dry-run | تأخیر |', '|---|---|---|---|---|', row(`قبل از ${sp.mark.tag}`, sp.pre), row(`بعد از ${sp.mark.tag}`, sp.post));
  return L;
}
/** Period report (A14): `npm run alerts:report -- --range <from> <to>` or `--all`. from/to: YYYY-MM-DD (Tehran day start) or ISO time. */
export function buildRangeReport(dir: string, from: number, to: number, opt: { now?: number; split?: ReleaseMark; intrabarEnv?: string } = {}): string {
  return [`# گزارش دوره ابزار هشدار — ${fmtTeh(from)} تا ${fmtTeh(to)} تهران`, '', `(UTC: ${new Date(from).toISOString()} تا ${new Date(to).toISOString()})`, '',
    ...metricsMd(buildMetrics(dir, from, to, opt), opt.intrabarEnv), ...localV3Md(dir, from, to, opt.now), '', 'هشدار اطلاعاتی است، توصیه معامله نیست'].join('\n') + '\n';
}
export function firstRunAt(dir: string): number | null { const r = readJsonl(files(dir).runs).find((x) => x.kind === 'run_start'); return r ? r.at : null; }
export const parseWhen = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) ? tehranDayRange(s)[0] : Date.parse(s);

/** A22: multi-user send-queue metrics, AGGREGATED over all users (no user ids, no content). `s` = AppDb.stats(from, to). */
export function queueStatsMd(s: { subscribers: Record<string, number>; queue: Record<string, number>; outcomes: Record<string, number>; backlog: number; alertLatencyMs: number[];
  invites: { allowlisted: number; codesOpen: number; codesUsed: number } }): string[] {
  const kv = (o: Record<string, number>) => Object.keys(o).length ? Object.entries(o).sort().map(([k, v]) => `${k}: ${v}`).join('، ') : '—';
  return ['', '## صف ارسال چندکاربره (تجمیعی، بدون شناسه کاربر)',
    `- مشترکان به تفکیک وضعیت: ${kv(s.subscribers)}`, `- ردیف‌های صف ساخته‌شده در بازه: ${kv(s.queue)} | در انتظار اکنون: ${s.backlog}`,
    `- نتیجه تلاش‌های ارسال: ${kv(s.outcomes)}`, `- تأخیر بسته‌شدن کندل → ارسال هر کاربر: ${latencyText(s.alertLatencyMs)}`,
    `- دعوت‌ها: فهرست مجاز ${s.invites.allowlisted}، کد باز ${s.invites.codesOpen}، کد استفاده‌شده ${s.invites.codesUsed}`];
}

// ── A32: beta-criteria-v3 metrics from the local runner log (the Worker's D1 numbers come from GET /admin/beta-v3, see scripts/alerts-report.ts) ──
export function localV3Input(dir: string, from: number, to: number, now = Date.now()): V3Input {
  const F = files(dir), inR = (t: number) => t >= from && t < to, assets = ['BTCUSDT', 'PAXGUSDT'];
  const ev = readJsonl(F.alerts).filter((r) => r.kind === 'event' || r.kind === 'event_retry');
  const delivered = ev.filter((r) => ['sent', 'dry_run'].includes(r.status) && inR(r.sentAt ?? r.asOf));
  const byKey = new Map<string, number>(); for (const r of delivered) byKey.set(r.key, (byKey.get(r.key) ?? 0) + 1);
  const runs = readJsonl(F.runs), ticks = new Map(runs.filter((r) => r.kind === 'gha_tick').map((r) => [r.runId, r]));
  const fin = runs.filter((r) => r.kind === 'run_finish' && inR(r.at)).map((r) => { const t: any = ticks.get(r.runId);
    return { finishedAt: r.at, durationMs: t?.durationMs ?? r.durationMs ?? 0, jobElapsedMs: t?.jobElapsedMs ?? null, processed: Object.keys(r.newBars ?? {}).filter((a) => assets.includes(a)) }; });
  const ghaRows = [...ticks.values()].filter((r: any) => inR(r.at)).map((r: any) => ({ runId: r.runId, finishedAt: r.at, durationMs: r.durationMs, jobElapsedMs: r.jobElapsedMs ?? null }));
  const months = [...new Set(ghaRows.map((r) => monthOf(r.finishedAt)))].sort().map((m) => { const x = minutesReport(ghaRows, m, now); return { month: m, billedMinutes: x.billedMinutes, projectedMinutes: x.projectedMinutes }; });
  return { from, to, assets, runs: fin, months,
    sent: delivered.filter((r) => Number.isFinite(r.latencyMs)).map((r) => ({ asOf: r.asOf, latencyMs: r.latencyMs })),
    duplicates: [...byKey.values()].filter((n) => n > 1).length,
    bannedText: delivered.filter((r) => r.message && bannedHits(r.message).length).length,
    sendOk: delivered.length, sendFailedExcl403: ev.filter((r) => r.status === 'send_failed' && inR(r.asOf)).length };
}
export const localV3Md = (dir: string, from: number, to: number, now?: number) =>
  [...betaV3Md(localV3Input(dir, from, to, now)), '(منبع: لاگ محلی رانر؛ در معماری C عددهای کاربران از Worker/D1 با `npm run alerts:report -- --worker …`)'];
