// Compares our indicators with TradingView values (validation/tradingview-btcusdt-15m.json) → docs/step2-validation.md
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { openDb, getCandles } from '../src/node/db.js';
import { computeIndicators } from '../src/core/indicators.js';
const TOL = 0.001; // 0.1 %
const cfg: any = loadConfig(); const db = openDb(cfg.data.db_path);
const ref = JSON.parse(readFileSync(path.join(ROOT, 'validation/tradingview-btcusdt-15m.json'), 'utf8'));
const c = getCandles(db, 'BTCUSDT', '15m'); const I = computeIndicators(c, cfg.indicators);
const ours = (k: string, i: number): number => ({ Close: c[i].c, EMA20: I.ema[20][i], EMA50: I.ema[50][i], EMA200: I.ema[200][i], RSI14: I.rsi[i], ATR14: I.atr[i], ADX14: I.adx[i], VolSMA20: I.volSma[i], VWAP: I.vwap[i] } as any)[k];
const keys = ['Close', 'EMA20', 'EMA50', 'EMA200', 'RSI14', 'ATR14', 'ADX14', 'VolSMA20', 'VWAP'];
const rows: string[] = []; let pass = 0, total = 0, maxDiff = 0; const ohlc: string[] = [];
for (const b of ref.bars) {
  const ts = Date.parse(b.ts.replace('Z', ':00Z')); const i = c.findIndex((k) => k.ts === ts);
  if (i < 0) throw new Error(`bar ${b.ts} not in DB`);
  const k = c[i]; const ohlcOk = k.o === b.o && k.h === b.h && k.l === b.l && k.c === b.c;
  ohlc.push(`| ${b.ts} | ${b.o} / ${b.h} / ${b.l} / ${b.c} | ${k.o} / ${k.h} / ${k.l} / ${k.c} | ${ohlcOk ? '✅' : '❌'} |`);
  for (const key of keys) {
    const r = key === 'Close' ? b.c : b[key]; const o = ours(key, i); const d = Math.abs(o - r) / Math.abs(r);
    total++; if (d <= TOL) pass++; maxDiff = Math.max(maxDiff, d);
    rows.push(`| ${b.ts} | ${key} | ${o.toFixed(4)} | ${r.toFixed(4)} | ${(d * 100).toFixed(5)}% | ${d <= TOL ? '✅' : '❌'} |`);
  }
}
const md = `# اعتبارسنجی اندیکاتورهای مرحله ۲ — BTCUSDT 15m در برابر TradingView

- **مرجع: خود TradingView** (نه کتابخانه جایگزین). چارت \`BINANCE:BTCUSDT\` 15m با منطقه زمانی UTC، یک اسکریپت Pine v6 به نام HarkVal با توابع داخلی \`ta.ema\`، \`ta.rsi\`، \`ta.atr\`، \`ta.dmi(14,14)\`، \`ta.sma(volume,20)\`، \`ta.vwap(hlc3, timeframe.change("D"))\` و دقت ۴ رقم اعشار؛ مقادیر با مرورگر Hark در ${'2026-12-10'} حدود ۱۴:۰۵ تا ۱۴:۲۰ UTC خوانده شد. داده خام: \`code/validation/tradingview-btcusdt-15m.json\`.
- **آستانه قبولی:** اختلاف نسبی ≤ ۰.۱٪. ما: \`code/src/core/indicators.ts\` روی کل تاریخچه ۲۴ ماهه DB (${c.length} کندل 15m).
- **نتیجه: ${pass} از ${total} مقایسه قبول** (${ref.bars.length} کندل بسته × ${keys.length} مقدار)؛ بیشترین اختلاف ${(maxDiff * 100).toFixed(5)}٪.
- **انتخاب کندل‌ها:** در دور اول مرورگر به‌جای ۵ زمان درخواستی، کندل‌های ۱۲ ساعت و ۱۵ دقیقه بعدتر را خواند (نشانگر Go-to جابه‌جا بود)؛ چهار تا از آن‌ها کندل بسته بودند و با **تطبیق دقیق OHLC** با DB شناسایی و استفاده شدند (پنجمی کندل هنوز باز بود و کنار گذاشته شد). دور دوم سه کندل دیگر را مستقیماً با تطبیق OHLC خواند. پس ۷ کندل بسته، همه با OHLC یکسان با DB.
- **گرم‌شدن (warm-up):** EMA200 و اندیکاتورهای ویلدر (ATR/RSI/ADX) به نقطه شروع تاریخچه حساس‌اند. TradingView از ابتدای لیست‌شدن BTCUSDT (۲۰۱۷) حساب می‌کند و ما از ۲۴ ماه قبل؛ چون بیش از ۷۰ هزار کندل گرم‌شدن داریم اثر شروع به صفر میل کرده (۰.۹۸۶^۷۰۰۰۰ ≈ ۰). روی سری کوتاه (مثلاً اولین ~۱۰۰۰ کندل یا بعد از وقفه داده) اختلاف EMA200/ADX طبیعی است و نباید آنجا مقایسه کرد. ADX دو لایه RMA دارد (DI و سپس DX) و کندترین همگرایی را دارد.
- **قراردادها:** ATR، RSI، ADX = هموارسازی ویلدر (RMA، alpha=1/14، شروع با SMA) مثل TradingView. EMA = EMA استاندارد (alpha=2/(n+1)، شروع با SMA مثل \`ta.ema\`)؛ ویلدر برای EMA صدق نمی‌کند. VWAP = تجمعی Σ(hlc3·v)/Σv با ریست ۰۰:۰۰ UTC (= شروع جلسه روزانه بایننس در TradingView)؛ ویلدر برای VWAP هم صدق نمی‌کند.

## تطبیق OHLC (کندل‌ها همان کندل‌اند)
| کندل (زمان باز شدن، UTC) | TradingView O/H/L/C | DB ما O/H/L/C | یکسان |
|---|---|---|---|
${ohlc.join('\n')}

## جدول مقایسه
| timestamp (UTC، باز شدن) | اندیکاتور | ما | TradingView | اختلاف | قبول |
|---|---|---|---|---|---|
${rows.join('\n')}
`;
writeFileSync(path.join(ROOT, '..', 'docs', 'step2-validation.md'), md);
console.log(JSON.stringify({ pass, total, maxDiffPct: maxDiff * 100 }));
