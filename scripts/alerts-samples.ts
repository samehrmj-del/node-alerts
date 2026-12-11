// `tsx scripts/alerts-samples.ts` — format the real events already in alerts.jsonl (incl. warm-up ones suppressed as stale)
// with the current Nobitex quote, to show what the messages look like. Writes ../docs/alert-samples.md. Sends nothing.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { newsFromJson } from '../src/core/news.js';
import { files, readJsonl } from '../src/node/alerts-runner.js';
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
writeFileSync(path.join(ROOT, '..', 'docs', 'alert-samples.md'), L.join('\n'));
console.log(L.join('\n'));
