// Step-4 report: docs/step4-report.html (Persian, RTL) + docs/step4-equity.png (Chromium screenshot of an SVG chart).
// Reads only the JSON outputs in data/step4/ (no recomputation). usage: tsx scripts/step4-report.ts
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
const cfg: any = loadConfig();
const D = path.join(ROOT, 'data', 'step4'), DOCS = path.join(ROOT, '..', 'docs');
const J = (f: string) => { const p = path.join(D, f); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null; };
const fa = (x: any) => String(x).replace(/[0-9]/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[+d]);
const n = (x: number, d = 2) => x === undefined || x === null || Number.isNaN(x) ? '—' : !Number.isFinite(x) ? '∞' : fa(x.toFixed(d));
const pct = (x: number) => Number.isFinite(x) ? fa((100 * x).toFixed(1)) + '٪' : '—';
const ymd = (t: number) => { const d = new Date(t); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`; };
const ok = (b: boolean) => b ? '<span class="ok">✔ قبول</span>' : '<span class="no">✘ رد</span>';

const runs = { bn: J('bt-binance-news.json'), bx: J('bt-binance-nonews.json'), ln: J('bt-live-news.json'), lx: J('bt-live-nonews.json'), pf: J('bt-binance-paxg-full-news.json'),
  d24x: J('bt-b24-detect-nonews.json'), d24n: J('bt-b24-detect-news.json'), l24x: J('bt-l24-detect-nonews.json'), l24n: J('bt-l24-detect-news.json') };
const diag = ['binance', 'live'].flatMap((set) => ['thr85', 'noB', 'thr85-noB'].map((v) => ({ set, v, r: J(`bt-diag-${set}-${v}.json`) }))).filter((x) => x.r);
const diagTable = diag.length ? `<table><tr><th>منبع</th><th>حالت</th><th>دارایی</th><th>سیگنال</th><th>معامله</th><th>امید R [CI]</th><th>PF [CI]</th><th>دراودان</th><th>TP1</th><th>حکم</th></tr>${diag.flatMap(({ set, v, r }) => Object.entries<any>(r.per).map(([k, x]) => `<tr><td>${set}</td><td>${{ thr85: 'آستانه ۸۵', noB: 'حذف ستاپ B', 'thr85-noB': 'آستانه ۸۵ + حذف B' }[v]}</td><td>${k}</td><td>${fa(x.summary.signals)}</td><td>${fa(x.summary.filled)}</td><td>${n(x.summary.expectancyR, 3)} [${n(x.summary.ci?.expectancy[0], 3)} ، ${n(x.summary.ci?.expectancy[1], 3)}]</td><td>${n(x.summary.pf)} [${n(x.summary.ci?.pf[0])} ، ${n(x.summary.ci?.pf[1])}]</td><td>${n(x.summary.maxDDR, 1)}</td><td>${pct(x.summary.tp1Rate)}</td><td>${x.acceptance.pass ? '<b class="ok">PASS</b>' : '<b class="no">FAIL</b>'}</td></tr>`)).join('')}</table>` : '<p>اجرا نشد.</p>';
const wf = { binance: J('wf-binance.json'), live: J('wf-live.json') };
const par = { binance: J('replay-parity-binance.json'), live: J('replay-parity-live.json') };
const duka = J('dukascopy-coverage-XAUUSD.json'), alt = J('alt-1m-check.json');
const news = JSON.parse(readFileSync(path.join(ROOT, 'data/news/usd-high-impact.json'), 'utf8'));

// ── rows: asset × source (news ON = full spec) ──
type Row = { asset: string; src: string; s: any; acc: any; f: any };
const rows: Row[] = [];
for (const r of [runs.bn, runs.ln]) if (r) for (const [k, v] of Object.entries<any>(r.per)) { const [asset, src] = k.split('@'); rows.push({ asset, src, s: v.summary, acc: v.acceptance, f: v.funnel }); }
rows.sort((a, b) => a.asset.localeCompare(b.asset) || a.src.localeCompare(b.src));
const resultTable = `<table><tr><th>دارایی</th><th>منبع</th><th>سیگنال</th><th>معامله پرشده</th><th>امید (R) بعد از هزینه</th><th>بازه اطمینان ۹۵٪ امید</th><th>PF بعد از هزینه</th><th>بازه اطمینان ۹۵٪ PF</th><th>بیشینه دراودان (R)</th><th>نرخ TP1 (ثانویه)</th><th>PF سه‌ام‌ها</th><th>معامله در روز</th><th>امید قبل از کارمزد (تشخیصی)</th><th>میانه ریسک ٪ قیمت</th></tr>
${rows.map((r) => `<tr><td>${r.asset}</td><td>${r.src}</td><td>${fa(r.s.signals)}</td><td>${fa(r.s.filled)}</td><td><b>${n(r.s.expectancyR, 3)}</b></td><td>[${n(r.s.ci?.expectancy[0], 3)} ، ${n(r.s.ci?.expectancy[1], 3)}]</td><td><b>${n(r.s.pf)}</b></td><td>[${n(r.s.ci?.pf[0])} ، ${n(r.s.ci?.pf[1])}]</td><td>${n(r.s.maxDDR, 1)}</td><td>${pct(r.s.tp1Rate)}</td><td>${r.s.thirdsPF.map((x: number) => n(x)).join(' / ')}</td><td>${n(r.s.tradesPerDay, 3)}</td><td>${n(r.s.grossExpectancyR, 3)}</td><td>${n(r.s.medianRiskPct, 3)}٪</td></tr>`).join('\n')}</table>`;
const accTable = `<table><tr><th>دارایی</th><th>منبع</th><th>≥۳۰۰ سیگنال</th><th>TP1 ≥ ۶۰٪</th><th>PF ≥ ۱٫۵</th><th>امید ≥ +۰٫۲۵R</th><th>دراودان ≤ ۱۰R</th><th>هر سه‌ام PF > ۱٫۲</th><th>حکم</th></tr>
${rows.map((r) => `<tr><td>${r.asset}</td><td>${r.src}</td>${['signals', 'tp1', 'pf', 'expectancy', 'drawdown', 'thirds'].map((c) => `<td>${ok(r.acc.checks[c])}</td>`).join('')}<td>${r.acc.pass ? '<b class="ok">PASS</b>' : '<b class="no">FAIL</b>'}</td></tr>`).join('\n')}</table>`;
const assets = [...new Set(rows.map((r) => r.asset))];
const verdict = assets.map((a) => { const rr = rows.filter((r) => r.asset === a); const pass = rr.length === 2 && rr.every((r) => r.acc.pass); return `<li><b>${a}</b>: ${rr.map((r) => `${r.src} ${r.acc.pass ? 'PASS' : 'FAIL'}`).join(' ، ')} → <b class="${pass ? 'ok' : 'no'}">${pass ? 'پذیرفته' : 'رد (انتشار ممنوع طبق §۱۳)'}</b></li>`; }).join('');

// ── signal counts ──
const cnt = (r: any) => r ? Object.values<any>(r.per).reduce((a, v) => a + (r.detect ? v.funnel.signals : v.summary.signals), 0) : NaN;
const per = (r: any) => r ? Object.entries<any>(r.per).map(([k, v]) => `${k}: ${fa(r.detect ? v.funnel.signals : v.summary.signals)}`).join(' ، ') : '—';
const countTable = `<table><tr><th>اجرا</th><th>بازه</th><th>بدون Veto اخبار</th><th>با Veto اخبار</th></tr>
<tr><td>فقط تشخیص (مثل مرحله ۳؛ بایننس)</td><td>۲۴ ماه (2024-12-10 تا 2026-12-09)</td><td>${fa(cnt(runs.d24x))} <small>(${per(runs.d24x)})</small></td><td>${fa(cnt(runs.d24n))} <small>(${per(runs.d24n)})</small></td></tr>
<tr><td>فقط تشخیص (منبع زنده OKX/KuCoin)</td><td>۲۴ ماه</td><td>${fa(cnt(runs.l24x))} <small>(${per(runs.l24x)})</small></td><td>${fa(cnt(runs.l24n))} <small>(${per(runs.l24n)})</small></td></tr>
<tr><td>بک‌تست کامل با مدیر وضعیت (بایننس)</td><td>2022-01-01 تا 2026-12-09</td><td>${fa(cnt(runs.bx))} <small>(${per(runs.bx)})</small></td><td>${fa(cnt(runs.bn))} <small>(${per(runs.bn)})</small></td></tr>
<tr><td>بک‌تست کامل با مدیر وضعیت (OKX / KuCoin)</td><td>2022-01-01 تا 2026-12-09</td><td>${fa(cnt(runs.lx))} <small>(${per(runs.lx)})</small></td><td>${fa(cnt(runs.ln))} <small>(${per(runs.ln)})</small></td></tr>
<tr><td>PAXG بایننس، کل تاریخچه</td><td>2020-10-01 تا 2026-12-09</td><td>—</td><td>${runs.pf ? fa(cnt(runs.pf)) : '—'}</td></tr></table>`;
const pfRow = runs.pf ? Object.values<any>(runs.pf.per)[0].summary : null;

// ── setups ──
const setupTable = (r: any, label: string) => r ? `<tr><td colspan="7"><b>${label}</b></td></tr>` + Object.entries<any>(r.bySetup).map(([k, s]) => `<tr><td>${k}</td><td>${fa(s.signals)}</td><td>${fa(s.filled)}</td><td>${n(s.expectancyR, 3)}</td><td>${n(s.pf)}</td><td>${pct(s.tp1Rate)}</td><td>${n(s.maxDDR, 1)}</td></tr>`).join('') : '';
const exitsTable = (r: any) => r ? Object.entries<any>(r.per).map(([k, v]) => `<tr><td>${k}</td><td>${Object.entries(v.summary.exits).map(([e, c]) => `${e}: ${fa(c)}`).join(' ، ')}</td><td>${fa(v.summary.slFirstTies)}</td><td>${fa(v.missing1mBars)}</td><td>${n(v.summary.feesR / Math.max(1, v.summary.filled), 3)}</td></tr>`).join('') : '';

// ── walk-forward ──
const wfBlock = (w: any, label: string) => {
  if (!w) return `<p>${label}: اجرا نشد.</p>`;
  const sumRow = (a: string) => { const o = w.oos[a], b = w.oosLockedV1[a]; return `<tr><td>${a}</td><td>${fa(o.filled)}</td><td>${n(o.expectancyR, 3)} [${n(o.ci?.expectancy[0], 3)} ، ${n(o.ci?.expectancy[1], 3)}]</td><td>${n(o.pf)}</td><td>${n(o.maxDDR, 1)}</td><td>${fa(b.filled)}</td><td>${n(b.expectancyR, 3)}</td><td>${n(b.pf)}</td></tr>`; };
  const st = (a: string) => w.stability[a].map((m: any, k: number) => `${['آستانه', 'بافر SL', 'TP1 R', 'انتهای پنجره ریتست'][k]}: ${Object.entries(m).map(([v, c]) => `${fa(v)}×${fa(c)}`).join(' ')}`).join(' | ');
  return `<h3>${label}</h3><p>تطبیق موتور سریع walk-forward با بک‌تست کامل (پارامتر قفل‌شده): ${w.equivalence?.identical ? `<span class="ok">یکسان (${fa(w.equivalence.trades_full)} معامله، ۰ اختلاف)</span>` : '<span class="no">اختلاف!</span>'} — ${fa(w.windows.length)} پنجره (۶ ماه آموزش / ۲ ماه آزمون، گام ۲ ماه).</p>
<table><tr><th>دارایی</th><th>WF خارج از نمونه: معامله</th><th>امید R [CI]</th><th>PF</th><th>دراودان</th><th>v1 قفل‌شده همان پنجره‌ها: معامله</th><th>امید R</th><th>PF</th></tr>${Object.keys(w.oos).map(sumRow).join('')}</table>
<p class="small">پایداری انتخاب‌ها (تعداد دفعات انتخاب هر مقدار): ${Object.keys(w.oos).map((a) => `<br><b>${a}</b>: ${st(a)}`).join('')}</p>`;
};

// ── parity ──
const parBlock = (p: any, label: string) => p ? `<tr><td>${label}</td><td>${ymd(p.from)} + ${fa(p.days)} روز</td><td>${fa(p.minuteTicks)}</td><td>${fa(p.backtestSignals)} / ${fa(p.liveSignals)}</td><td>${p.identical ? '<b class="ok">یکسان</b>' : `<b class="no">${fa(p.onlyBacktest.length + p.onlyLive.length + p.nDiffs)} اختلاف</b>`}</td><td>${fa(p.maxStateBytes)} بایت</td><td>${p.shortWindows.identical ? 'یکسان' : `<span class="no">ناهمسان (${fa(p.shortWindows.onlyBacktest + p.shortWindows.onlyLive + p.shortWindows.nDiffs)})</span>`}</td></tr>` : `<tr><td>${label}</td><td colspan="6">اجرا نشد</td></tr>`;

// ── equity chart (SVG) ──
const series: { label: string; color: string; pts: [number, number][] }[] = [];
const colors: Record<string, string> = { 'BTCUSDT@binance': '#f7931a', 'BTCUSDT@okx': '#7a4a00', 'PAXGUSDT@binance': '#d4af37', 'PAXGUSDT@kucoin': '#1f8a70' };
for (const r of [runs.bn, runs.ln]) if (r) for (const k of Object.keys(r.per)) {
  const [asset] = k.split('@'); const tr = r.trades.filter((t: any) => t.asset === asset && t.activatedTs && t.exit !== 'END').sort((a: any, b: any) => a.closedTs - b.closedTs);
  let eq = 0; const pts: [number, number][] = [[r.from, 0]]; for (const t of tr) { eq += t.rNet; pts.push([t.closedTs, eq]); }
  series.push({ label: k, color: colors[k] ?? '#555', pts });
}
const W = 1200, H = 560, P = { l: 80, r: 30, t: 50, b: 60 };
const allP = series.flatMap((s) => s.pts), x0 = Math.min(...allP.map((p) => p[0])), x1 = Math.max(...allP.map((p) => p[0]));
const y0 = Math.min(0, ...allP.map((p) => p[1])), y1 = Math.max(0, ...allP.map((p) => p[1]));
const X = (t: number) => P.l + (t - x0) / (x1 - x0) * (W - P.l - P.r), Y = (v: number) => P.t + (y1 - v) / (y1 - y0 || 1) * (H - P.t - P.b);
const yTicks: number[] = []; const stepY = Math.pow(10, Math.floor(Math.log10((y1 - y0) / 5 || 1))) * ([1, 2, 5].find((m) => (y1 - y0) / (Math.pow(10, Math.floor(Math.log10((y1 - y0) / 5 || 1))) * m) <= 6) ?? 10);
for (let v = Math.ceil(y0 / stepY) * stepY; v <= y1; v += stepY) yTicks.push(v);
const years: number[] = []; for (let y = new Date(x0).getUTCFullYear() + 1; Date.UTC(y, 0, 1) <= x1; y++) years.push(Date.UTC(y, 0, 1));
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Vazirmatn, Tahoma, sans-serif" font-size="13">
<rect width="${W}" height="${H}" fill="#fff"/>
<text x="${W / 2}" y="28" text-anchor="middle" font-size="17" font-weight="bold">Equity curve — cumulative R after costs (news veto on, config v1)</text>
${yTicks.map((v) => `<line x1="${P.l}" x2="${W - P.r}" y1="${Y(v)}" y2="${Y(v)}" stroke="${v === 0 ? '#000' : '#e3e3e3'}"/><text x="${P.l - 8}" y="${Y(v) + 4}" text-anchor="end">${v}R</text>`).join('')}
${years.map((t) => `<line x1="${X(t)}" x2="${X(t)}" y1="${P.t}" y2="${H - P.b}" stroke="#eee"/><text x="${X(t)}" y="${H - P.b + 20}" text-anchor="middle">${new Date(t).getUTCFullYear()}</text>`).join('')}
${series.map((s) => `<polyline fill="none" stroke="${s.color}" stroke-width="2" points="${s.pts.map((p) => `${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join(' ')}"/>`).join('')}
${series.map((s, k) => `<rect x="${P.l + 10 + k * 270}" y="${H - 28}" width="14" height="14" fill="${s.color}"/><text x="${P.l + 30 + k * 270}" y="${H - 16}">${s.label} (${s.pts[s.pts.length - 1][1].toFixed(1)}R, ${s.pts.length - 1} trades)</text>`).join('')}
</svg>`;

const dukaTxt = duka ? `کد loader آماده است (<code>DukascopyNodeSource</code> پشت رابط <code>DataSource</code>، کش فایل روزانه، فاصله ۲٫۵ ثانیه، دو دور backoff ۱ و ۳ دقیقه‌ای). اجرای این مرحله: <b>${duka.stopped ? 'متوقف شد' : 'کامل'}</b> — روزهای گرفته‌شده: ${fa(duka.fetched + duka.cachedHits)} (روز دارای داده ${fa(duka.daysWithData)}) از هدف ${duka.target_from} تا ${duka.to}. ${duka.stopped ? `علت: <code>${duka.stopped}</code>` : ''}` : 'اجرا نشد';
const altTxt = alt ? Object.entries<any>(alt).map(([k, v]) => `<tr><td>${k}</td><td>${v.from.slice(0, 10)}</td><td>${pct(v.coverage)}</td><td>${fa(v.compared)}</td><td>${pct(v.exactPct)}</td><td>${n(v.maxRelDiff * 1e4, 2)} bp</td><td>${fa(v.bars15_without_1m)}</td></tr>`).join('') : '';
const newsCount: Record<string, number> = {}; for (const e of news.events) newsCount[e.kind] = (newsCount[e.kind] ?? 0) + 1;

const html = `<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><title>گزارش مرحله ۴ — بک‌تست</title>
<style>body{font-family:Vazirmatn,Tahoma,sans-serif;max-width:1250px;margin:24px auto;padding:0 16px;line-height:1.75;color:#222}
table{border-collapse:collapse;width:100%;margin:10px 0 18px;font-size:13px}th,td{border:1px solid #ccc;padding:5px 7px;text-align:center}th{background:#f3f3f3}
.ok{color:#137333}.no{color:#b3261e}.small{font-size:12px;color:#555}code{direction:ltr;unicode-bidi:embed;background:#f6f6f6;padding:0 3px}
h2{border-bottom:2px solid #eee;padding-bottom:4px;margin-top:34px}.box{background:#fff8e1;border:1px solid #f0d58a;padding:10px 14px;border-radius:6px}
img{max-width:100%;border:1px solid #ddd}</style></head><body>
<h1>گزارش مرحله ۴ نقشه راه — بک‌تست، شبیه‌ساز معامله، walk-forward و برابری زنده/بک‌تست</h1>
<p class="small">ساخته‌شده ${ymd(Date.now())} — پیکربندی قفل‌شده <code>config-v1</code> (مخزن git در <code>code/</code>) — همه اعداد بعد از هزینه‌های §۱۳، مگر جایی که «تشخیصی» نوشته شده. این تحلیل پیشنهاد سرمایه‌گذاری نیست؛ مسئولیت معامله با کاربر است. هیچ سیگنالی بدون ریسک نیست.</p>
<div class="box"><b>حکم پذیرش (§۱۳، بدون تغییر):</b><ul>${verdict}</ul>
معیار اصلی تصمیم: <b>امید ریاضی بر حسب R و PF بعد از هزینه</b>. نرخ TP1 فقط ثانویه است و این‌جا گمراه‌کننده است: حدود ۷۰٪ معاملات به TP1 می‌رسند ولی امید منفی است (بعد از TP1 بخش بزرگی با BE/هزینه بسته می‌شود و ضررها کامل‌اند).</div>

<h2>۱. پیکربندی قفل‌شده v1 (تأیید مهرداد 2026-12-10 21:28)</h2>
<ul><li>نرمال‌سازی امتیاز بک‌تست به ۱۰۰ (<code>score_detail.normalize_missing_weights: true</code>) — رفع نقص، نه برای تعداد سیگنال.</li>
<li>Veto «TP2/ریسک» فقط روی TP2 ساخته‌شده (<code>veto_detail.rr_room_check: tp2_only</code>) — رفع نقص.</li>
<li>clamp عرض گره ۰٫۳–۱٫۲×ATR بعد از ادغام هم (<code>nodes.clamp_after_merge: true</code>) — تفسیر تأییدشده.</li>
<li>منبع زنده: BTC = OKX، PAXG = KuCoin (موقت تا VPS اروپا).</li>
<li>تگ git: <code>config-v1</code>؛ ثبت تصمیم‌ها: <code>code/DECISIONS.md</code>. قاعده ثابت: کم شدن سیگنال ← هرگز شل کردن فیلتر؛ «نمونه کافی نیست» + تاریخچه طولانی‌تر.</li></ul>

<h2>۲. تعداد سیگنال</h2>${countTable}
<p class="small">«فقط تشخیص» = همان شمارش مرحله ۳ (هر سیگنال ۸ کندل «در انتظار» فرض می‌شود). «بک‌تست کامل» = Veto «سیگنال فعال/در انتظار» از وضعیت واقعی معاملات و قطع‌کننده از نتیجه واقعی معاملات تغذیه می‌شود. مرحله ۳ با تنظیمات قدیم: ۷۹ سیگنال در ۲۴ ماه.</p>

<h2>۳. نتایج هر دارایی × منبع (Veto اخبار روشن؛ 2022-01-01 تا 2026-12-09)</h2>${resultTable}
<p class="small">بازه اطمینان: بوت‌استرپ صدک (۵۰۰۰ نمونه‌گیری مجدد معاملات). «امید قبل از کارمزد» فقط برای تشخیص است (اسلیپیج در آن هست). «میانه ریسک ٪ قیمت» = فاصله میانگین ورود تا SL نسبت به قیمت؛ کارمزد رفت‌وبرگشت ۰٫۲٪ + اسلیپیج ۰٫۰۴٪ تقسیم بر همین عدد ≈ هزینه هر معامله کامل بر حسب R.</p>
${pfRow ? `<p>PAXG بایننس روی کل تاریخچه (2020-10-01 تا 2026-12-09): ${fa(pfRow.signals)} سیگنال، ${fa(pfRow.filled)} معامله، امید ${n(pfRow.expectancyR, 3)}R [${n(pfRow.ci.expectancy[0], 3)} ، ${n(pfRow.ci.expectancy[1], 3)}]، PF ${n(pfRow.pf)} [${n(pfRow.ci.pf[0])} ، ${n(pfRow.ci.pf[1])}]، دراودان ${n(pfRow.maxDDR, 1)}R، TP1 ${pct(pfRow.tp1Rate)}.</p>` : ''}
<h3>پذیرش هر دارایی × منبع</h3>${accTable}

<h2>۴. منحنی سرمایه</h2><img src="step4-equity.png" alt="equity curve">
<h2>۵. تفکیک ستاپ و خروج‌ها</h2>
<table><tr><th>دارایی-ستاپ</th><th>سیگنال</th><th>معامله</th><th>امید R</th><th>PF</th><th>TP1</th><th>دراودان</th></tr>${setupTable(runs.bn, 'بایننس')}${setupTable(runs.ln, 'OKX / KuCoin')}</table>
<table><tr><th>سری</th><th>نوع خروج</th><th>تساوی SL-اول (۱m)</th><th>کندل ۱۵m بدون ۱m</th><th>میانگین کارمزد هر معامله (R)</th></tr>${exitsTable(runs.bn)}${exitsTable(runs.ln)}</table>

<h2>۶. مسیر §۱۳ بعد از رد: «آستانه بالاتر یا حذف B» (فقط تشخیصی، سخت‌گیرانه‌تر؛ config عوض نشد)</h2>
<p>spec می‌گوید اگر پذیرش رد شد: آستانه بالاتر یا حذف ستاپ B؛ باز هم نه ← انتشار ممنوع. این دو حالت (که فیلتر را سخت‌تر می‌کنند، نه شل‌تر) فقط برای تصمیم مهرداد اجرا شد:</p>${diagTable}
<h2>۶-ب. Walk-forward</h2>
<p>پنجره غلتان ۶ ماه آموزش / ۲ ماه آزمون (spec §۱۳). فقط ۴ پارامتر مجاز: آستانه امتیاز {۷۰،۷۵،۸۰،۸۵}، بافر SL {۰٫۳،۰٫۵،۰٫۷}، R مربوط به TP1 {۰٫۸،۱٫۰،۱٫۲}، پنجره ریتست {۳–۱۲، ۳–۱۶، ۳–۲۰} (۱۰۸ ترکیب). انتخاب فقط روی داده آموزش: بیشترین «امید میانگین ترکیب و همسایه‌هایش در شبکه» (ناحیه پایدار) با حداقل ۱۵ معامله؛ اعمال روی ۲ ماه بعد. <b>فقط گزارش</b> — چیزی در config نوشته نمی‌شود.</p>
${wfBlock(wf.binance, 'بایننس')}${wfBlock(wf.live, 'OKX / KuCoin')}

<h2>۷. برابری مسیر زنده و بک‌تست (replay parity)</h2>
<p>مسیر زنده (<code>liveTick</code>): هر دقیقه یک کندل ۱m، وضعیت کامل (موتور + معاملات باز + قطع‌کننده) به JSON تبدیل و دوباره خوانده می‌شود (مثل D1 در Worker)، و در هر بسته‌شدن ۱۵m فقط پنجره D1 (۳۰۰۰ کندل 15m، ۳۰۰۰ 1h، ۱۰۰۰ 4h) خوانده می‌شود. همان پنجره زمانی با مسیر بک‌تست اجرا و مقایسه شد (سیگنال، سطوح، نوع خروج، R، زمان بسته‌شدن).</p>
<table><tr><th>مجموعه</th><th>بازه</th><th>تیک دقیقه‌ای</th><th>سیگنال بک‌تست / زنده</th><th>نتیجه</th><th>بیشینه حجم وضعیت</th><th>کنترل: پنجره کوتاه ۶۰۰/۲۵۰/۱۰۰</th></tr>${parBlock(par.binance, 'بایننس')}${parBlock(par.live, 'OKX / KuCoin')}</table>
<p class="small">ستون کنترل نشان می‌دهد چرا پنجره‌ها باید بلند باشند: با پنجره کوتاه EMA200 ساعتی و هموارسازی ویلدر همگرا نمی‌شوند و سیگنال‌ها فرق می‌کنند. امتیاز تایید متقاطع (نوبیتکس) فقط در زنده وجود دارد و در این آزمون مثل بک‌تست صفر/نرمال شد.</p>

<h2>۸. داده و پوشش</h2>
<table><tr><th>سری ۱m</th><th>از</th><th>پوشش دقیقه‌ها</th><th>کندل ۱۵m مقایسه‌شده</th><th>OHLC دقیقاً برابر ۱۵m همان صرافی</th><th>بیشینه اختلاف</th><th>۱۵m بدون ۱m</th></tr>${altTxt}</table>
<ul><li>بایننس 15m برای بک‌تست از تجمیع فایل‌های ۱m آرشیو ساخته شد (BTC از 2021-12، PAXG از 2020-08). 1h/4h از تجمیع 15m.</li>
<li>OKX BTC: 15m از API (از 2021-11-10)، ۱m از فایل‌های ماهانه رایگان OKX (<code>static.okx.com/cdn/okex/traderecords/candlesticks/monthly</code>، ماه به وقت UTC+8 که به ماه UTC بازچینی شد) + API برای ۳ ماه آخر.</li>
<li>KuCoin PAXG: از تاریخ لیست شدن 2021-11-10 (قبل از آن داده نیست). <b>باگ پیدا و رفع شد:</b> <code>endAt</code> در API کوکوین انحصاری است و ابزار قبلی در هر صفحه ۱ کندل را جا می‌انداخت (مثلاً ۴۳۱۷۱ به‌جای ۴۳۲۰۰ در ماه)؛ اصلاح و کل تاریخچه KuCoin PAXG دوباره گرفته شد.</li>
<li>تقویم اخبار: <code>code/data/news/usd-high-impact.json</code> — ${Object.entries(newsCount).map(([k, v]) => `${k}: ${fa(v)}`).join('، ')}. منبع: آرشیو رسمی BLS (CPI، PPI، NFP؛ ۰۸:۳۰ ET) و تقویم FOMC فدرال رزرو (بیانیه/نرخ بهره ۱۴:۰۰ ET، کنفرانس رئیس فدرال ۱۴:۳۰ ET)، تبدیل ET→UTC با قواعد DST. پوشش: ${news.coverage.CPI}؛ ${news.coverage.NFP}. پوشش‌داده‌نشده: ${news.coverage.not_covered}.</li>
<li>Dukascopy XAUUSD: ${dukaTxt}</li></ul>

<h2>۹. تفسیرهایی که spec باز گذاشته (همه در <code>config.yaml</code> بخش <code>sim</code>)</h2>
<ul><li>اندازه هر پله: ریسک w_i R؛ همه نتایج بر حسب R (ریسک دلاری = ۱).</li>
<li>پر شدن ورود limit: در قیمت E، یا قیمت باز شدن کندل ۱m اگر از E رد شده باشد (مثلاً E1 بالاتر از قیمت هنگام سیگنال). SL با گپ: قیمت باز (بدتر). TP دقیقاً روی سطح.</li>
<li>پله‌های پرنشده با TP1 یا پایان اعتبار ۸ کندل لغو می‌شوند؛ E1 در ۸ کندل پر نشود ← EXPIRED؛ قبل از E1، لمس TP1 ← CANCELLED.</li>
<li>TP1 ۴۰٪ و SL به میانگین قیمت پرشده (BE)؛ TP2 ۳۵٪ و SL به TP1؛ ۲۵٪ آخر تا TP3 با تریلینگ min(کف ۵ کندل اخیر، EMA20) در بسته‌شدن ۱۵m.</li>
<li>TIME_STOP: ۱۲ کندل بعد از فعال شدن، بدون TP1 و بدون پیشرفت ۰٫۵R (از میانگین پرشده) ← خروج در بسته‌شدن.</li>
<li>داخل یک کندل ۱m: اگر SL جاری و یک TP هر دو لمس شوند ← SL اول (فقط همین حالت)؛ در بقیه ترتیب O→L→H→C (صعودی) یا O→H→L→C.</li>
<li>هزینه: کارمزد ۰٫۱٪ هر طرف (بایننس طبق spec؛ OKX/KuCoin هم ۰٫۱٪ محافظه‌کارانه)، اسلیپیج ۰٫۰۲٪ خلاف جهت روی هر پر شدن. اسپرد ۰٫۳۵$ فقط برای XAUUSD اسپات (این‌جا استفاده نشد).</li>
<li>Veto «سیگنال فعال/در انتظار»: معامله PENDING/ACTIVE روی همان دارایی، یا سیگنال هم‌جهت در ۸ کندل اخیر. قطع‌کننده سراسری روی هر دو دارایی؛ ضرر = R خالص &lt; ۰؛ رکورد ۳ ضرر با شروع روز جدید صفر می‌شود.</li></ul>
<p class="small">بک‌تست فقط در Node/سندباکس اجرا شد، هرگز روی Workers. هیچ سرویس پولی استفاده نشد.</p>
</body></html>`;
writeFileSync(path.join(DOCS, 'step4-report.html'), html);
writeFileSync(path.join(D, 'equity.svg'), svg);
// PNG: matplotlib (Chromium cannot start in this sandbox: missing libatk) — same data, see scripts/step4-equity.py
const { execFileSync } = await import('node:child_process');
execFileSync('python3', [path.join(ROOT, 'scripts', 'step4-equity.py')], { stdio: 'inherit' });
console.log('wrote docs/step4-report.html and docs/step4-equity.png', series.map((s) => `${s.label}:${s.pts.length - 1}`).join(' '));
