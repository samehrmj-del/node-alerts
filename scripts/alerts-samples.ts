// `tsx scripts/alerts-samples.ts` — format the real events already in alerts.jsonl (incl. warm-up ones suppressed as stale)
// with the current Nobitex quote, to show what the messages look like. Writes ../docs/alert-samples.md. Sends nothing.
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { newsFromJson } from '../src/core/news.js';
import { files, readJsonl, runAlerts } from '../src/node/alerts-runner.js';
import { DryRunSender } from '../src/alert/sender.js';
import { formatAlert, nextHighImpact, bannedHits } from '../src/alert/format.js';
import { fetchNobitex, premiumPct } from '../src/alert/nobitex.js';
const cfg: any = loadConfig(), A = cfg.alerts, dir = path.join(ROOT, 'data', 'alerts');
const news = newsFromJson(JSON.parse(readFileSync(path.join(ROOT, 'data/news/usd-high-impact.json'), 'utf8')));
const q = await fetchNobitex(A.nobitex.base_url, A.nobitex.timeout_ms);
const st = JSON.parse(readFileSync(files(dir).state, 'utf8')), btc = st.assets.BTCUSDT?.lastNodes?.close ?? 0;
const evs = readJsonl(files(dir).alerts).filter((r) => r.kind === 'event').map((r) => ({ r, ev: r.event }));
const L = ['# نمونه پیام‌های هشدار (واقعی، از اجرای dry-run)', '', `تولید: ${new Date().toISOString()} UTC. نوبیتکس: ${q.ok ? 'پاسخ داد' : 'در دسترس نبود (' + q.error + ')'}.`, '',
  'این‌ها رویدادهای واقعی کندل‌های بسته‌شده اخیر BTCUSDT/PAXGUSDT بایننس هستند. در اجرای اول (گرم‌کردن) چون قدیمی‌تر از ۳۰ دقیقه بودند **ارسال نشدند** (`suppressed_stale`)؛ اینجا فقط برای نمایش قالب دوباره قالب‌بندی شده‌اند.', ''];
for (const { r, ev } of evs) {
  const toman = q.ok ? { usdtIrt: q.usdtIrt, btcIrt: q.btcIrt, premiumPct: premiumPct(q.btcIrt, ev.asset === 'BTCUSDT' ? ev.close : btc, q.usdtIrt), flagPct: A.nobitex.premium_flag_pct } : null;
  const m = formatAlert(ev, { toman, nextNews: nextHighImpact(news, ev.asOf, cfg.veto_detail.news_impact_keywords), disclaimer: A.disclaimer });
  if (bannedHits(m).length) throw new Error('banned text in sample: ' + bannedHits(m));
  L.push(`### ${ev.asset} — ${ev.type} — وضعیت در لاگ: ${r.status}`, '```', m, '```', '');
}
// A10: replay the same stored closed candles with the CURRENT engine in a temp dir (nothing sent, live logs untouched) → «گره مجاور» with both sides.
const tmp = mkdtempSync(path.join(tmpdir(), 'samples-')), store = (a: string) => JSON.parse(readFileSync(files(dir).store(a), 'utf8')) as any[];
const lastClose = Math.max(...A.assets.map((a: string) => store(a).at(-1).ts)) + 15 * 60_000;
await runAlerts({ dir: tmp, cfg, news, now: lastClose + 60_000, sender: new DryRunSender(files(tmp).outbox), warmBars: 40,
  fetchers: { c15: async (a, f, t) => store(a).filter((k) => k.ts >= f && k.ts <= t), nobitex: async () => q } });
L.push('## همان کندل‌ها با موتور فعلی (بازپخش در پوشه موقت، A10)', '', 'رویدادهای بالا پیش از A10 ثبت شده‌اند و فقط `nextNode` (یک طرف) دارند. اینجا همان کندل‌های بسته‌شده با کد فعلی دوباره پردازش شده‌اند تا «گره مجاور» هر دو طرف را نشان دهد. لاگ‌های زنده دست نخوردند.', '');
for (const r of readJsonl(files(tmp).alerts).filter((x) => x.kind === 'event')) {
  const ev = r.event, toman = q.ok ? { usdtIrt: q.usdtIrt, btcIrt: q.btcIrt, premiumPct: premiumPct(q.btcIrt, ev.asset === 'BTCUSDT' ? ev.close : btc, q.usdtIrt), flagPct: A.nobitex.premium_flag_pct } : null;
  const m = formatAlert(ev, { toman, nextNews: nextHighImpact(news, ev.asOf, cfg.veto_detail.news_impact_keywords), disclaimer: A.disclaimer });
  if (bannedHits(m).length) throw new Error('banned text in sample: ' + bannedHits(m));
  L.push(`### ${ev.asset} — ${ev.type} (بازپخش)`, '```', m, '```', '');
}
writeFileSync(path.join(ROOT, '..', 'docs', 'alert-samples.md'), L.join('\n'));
console.log(L.join('\n'));
