/** Daily report for the private test (A8): alerts by type/status, errors, source outages, latency from candle close, run gaps. NODE-ONLY. */
import { files, readJsonl } from './alerts-runner.js';
const TEH = 3.5 * 3_600_000;
export const tehranDayRange = (day: string) => { const [y, m, d] = day.split('-').map(Number); const s = Date.UTC(y, m - 1, d) - TEH; return [s, s + 86_400_000] as const; };
export const tehranDay = (ts: number) => { const d = new Date(ts + TEH), p = (n: number) => String(n).padStart(2, '0'); return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`; };
const tehHm = (ts: number) => { const d = new Date(ts + TEH), p = (n: number) => String(n).padStart(2, '0'); return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`; };
const pct = (a: number[], q: number) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1) + 0.5))]; };
const sec = (ms: number) => !Number.isFinite(ms) ? '—' : Math.abs(ms) < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(1) + ' s';
const mx = (a: number[]) => a.length ? Math.max(...a) : NaN;

export function buildReport(dir: string, day: string, expectedEveryMin = 15): string {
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
  L.push('', `**تأخیر از بسته‌شدن کندل تا ارسال/نوشتن** (${lat.length} هشدار): کمینه ${sec(lat.length ? Math.min(...lat) : NaN)}، میانه ${sec(pct(lat, 0.5))}، p95 ${sec(pct(lat, 0.95))}، بیشینه ${sec(lat.length ? Math.max(...lat) : NaN)}.`, '');
  L.push('## خطاها و قطعی منبع', '| نوع | منبع | تعداد | نمونه |', '|---|---|---|---|');
  const ek = [...new Set(errs.map((r) => `${r.kind}|${r.source ?? ''}`))];
  for (const k of ek) { const [kd, src] = k.split('|'), x = errs.filter((r) => r.kind === kd && (r.source ?? '') === src);
    L.push(`| ${kd} | ${src || '—'} | ${x.length} | ${String(x[0].error ?? x[0].asset ?? '').slice(0, 80).replace(/\|/g, '/')} |`); }
  if (!ek.length) L.push('| — | — | ۰ | — |');
  L.push('', '## پیام‌های ارسالی', ...delivered.slice(-20).map((r) => `- ${tehHm(r.sentAt)} | ${r.asset} | ${r.type} | تأخیر ${sec(r.latencyMs)}`), '',
    'هشدار اطلاعاتی است، توصیه معامله نیست');
  return L.join('\n') + '\n';
}
