/**
 * Persian alert message (spec-alert-v0.1 §5). INFORMATION ONLY — no entry / stop / target / win-rate / profit text ever
 * (tests/alerts-format.test.ts scans every output for BANNED_PATTERNS). Last line is always the disclaimer.
 * Display time = Asia/Tehran; stored times stay UTC ms.
 */
import type { AlertEvent, ZoneInfo } from './engine.js';
import type { NewsEvent } from '../core/veto.js';
import { TEHRAN_OFFSET_MS, UNCONFIRMED_FA } from '../core/news-time.js';

export const DISCLAIMER = 'هشدار اطلاعاتی است، توصیه معامله نیست';
/** Words that must never appear in an alert (A0). Word-boundaries for Latin; plain substrings for Persian. */
export const BANNED_PATTERNS: RegExp[] = [
  /\b(SL|TP\d?|entry|entries|stop[- ]?loss|stop|take[- ]?profit|target|win ?rate|winrate|profit|pnl|long|short|buy|sell)\b/i,
  /ورود/, /حد ?ضرر/, /حد ?سود/, /تارگت/, /هدف قیمتی/, /نرخ موفقیت/, /وین ?ریت/, /سود/, /زیان/, /خرید/, /فروش/, /لانگ/, /شورت/, /پوزیشن/, /توصیه به/, /گره بعدی/, /در جهت حرکت/,
];

export const ASSET_LABEL: Record<string, string> = { BTCUSDT: '🔷 بیت‌کوین (BTC/USDT)', PAXGUSDT: '🟡 طلا (PAXG/USDT)' };
const DECIMALS: Record<string, number> = { BTCUSDT: 0, PAXGUSDT: 1 };
const nf = (d: number) => new Intl.NumberFormat('fa-IR', { maximumFractionDigits: d, minimumFractionDigits: d });
export const faNum = (x: number, d = 0) => nf(d).format(x);
export const faPrice = (asset: string, x: number) => faNum(x, DECIMALS[asset] ?? 2);
const faInt = (s: string | number) => String(s).replace(/\d/g, (c) => '۰۱۲۳۴۵۶۷۸۹'[+c]);

// A15: Tehran display = FIXED UTC+03:30 (Asia/Tehran has had no DST since 2022) — shift the instant and format it as UTC,
// so the display never depends on the host's tzdata.
const hm = new Intl.DateTimeFormat('fa-IR', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const day = new Intl.DateTimeFormat('fa-IR', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' });
export const tehHm = (ts: number) => hm.format(new Date(ts + TEHRAN_OFFSET_MS));
export const tehDay = (ts: number) => day.format(new Date(ts + TEHRAN_OFFSET_MS));
/** News line text; an event whose date/time the official source does not confirm (A16: tentative FOMC date, 14:30 ET press
 *  conference by practice) carries «(تأییدنشده)». */
export const newsLabel = (n: NewsEvent) => `${n.title}، ${tehDay(n.ts)} ${tehHm(n.ts)}${n.confirmed === false ? ` (${UNCONFIRMED_FA})` : ''}`;

const TITLE: Record<AlertEvent['type'], (e: AlertEvent) => string> = {
  node_reach: (e) => `رسیدن قیمت به گره قوی ${e.dir > 0 ? '(از پایین ↗)' : '(از بالا ↘)'}`,
  node_breakout: (e) => `شکست گره ${e.dir > 0 ? 'رو به بالا ↑' : 'رو به پایین ↓'}`,
  retest: (e) => `برگشت به ناحیه شکسته (ریتست) ${e.dir > 0 ? '— شکست قبلی رو به بالا' : '— شکست قبلی رو به پایین'}`,
  va_poc_cross: (e) => `عبور از POC ${e.dir > 0 ? 'رو به بالا ↑' : 'رو به پایین ↓'}`,
  va_exit: (e) => `خروج از ناحیه ارزش (${e.level?.name}) ${e.dir > 0 ? '↑' : '↓'}`,
  va_return: (e) => `بازگشت به ناحیه ارزش (${e.level?.name})`,
  node_reach_live: (e) => `قیمت لحظه‌ای به گره قوی رسید (درون‌کندلی) ${e.dir > 0 ? '↗' : '↘'}`,
};
const trendFa = (t: number) => t > 0 ? 'صعودی' : t < 0 ? 'نزولی' : 'خنثی';
const volFa = (r: number | null) => r === null ? 'نامعلوم' : r < 0.8 ? 'کم' : r > 1.5 ? 'بالا' : 'عادی';
const zoneLine = (a: string, z: ZoneInfo) =>
  `${faPrice(a, z.low)} – ${faPrice(a, z.high)} $ (قدرت ${faNum(z.strength)} — حجم ${faNum(z.parts.volume)}، لمس ${faNum(z.parts.touches)}${z.touches ? ` (${faInt(z.touches)} بار)` : ''}، منشأ 1h ${faNum(z.parts.origin_1h)}، تازگی ${faNum(z.parts.fresh)})`;

const zShort = (a: string, z: { low: number; high: number; strength: number }) => `${faPrice(a, z.low)} – ${faPrice(a, z.high)} $ (قدرت ${faNum(z.strength)})`;
/** «گره مجاور» (A10): nearest kept node above and below the price — positional and neutral, no direction of travel.
 *  Events logged before A10 carry only `nextNode`; it is placed above/below by its position relative to the price. */
export function adjacentLine(e: AlertEvent): string | null {
  const a = e.asset;
  let above = e.adjacent?.above ?? null, below = e.adjacent?.below ?? null;
  if (!e.adjacent && e.nextNode) { if (e.nextNode.low > e.close) above = e.nextNode; else if (e.nextNode.high < e.close) below = e.nextNode; }
  if (!above && !below) return null;
  return `گره مجاور: بالا ${above ? zShort(a, above) : '—'} | پایین ${below ? zShort(a, below) : '—'}`;
}
export interface TomanInfo { usdtIrt: number; btcIrt?: number | null; premiumPct?: number | null; flagPct: number }
export interface FormatExtra { toman?: TomanInfo | null; nextNews?: NewsEvent | null; disclaimer?: string }

export function formatAlert(e: AlertEvent, x: FormatExtra = {}): string {
  const a = e.asset, L: string[] = [];
  L.push(`${ASSET_LABEL[a] ?? a} | ${TITLE[e.type](e)}`);
  if (e.zone) L.push(`ناحیه: ${zoneLine(a, e.zone)}`);
  if (e.level) L.push(`سطح: ${e.level.name} = ${faPrice(a, e.level.price)} $`);
  const m = e.metrics, det: string[] = [];
  if (m.closeBeyondAtr !== undefined) det.push(`${faNum(m.closeBeyondAtr, 2)}×ATR بیرون لبه`);
  if (m.volRatio !== undefined) det.push(`حجم ${faNum(m.volRatio, 1)}× میانگین`);
  if (m.bodyPct !== undefined) det.push(`بدنه ${faNum(m.bodyPct * 100)}٪`);
  if (m.barsSinceBreakout !== undefined) det.push(`${faInt(m.barsSinceBreakout)} کندل پس از شکست`);
  const priceLbl = e.type === 'node_reach_live' ? 'آخرین قیمت' : 'بسته‌شدن ۱۵ دقیقه';
  L.push(`${priceLbl}: ${faPrice(a, e.close)} $${det.length ? ` (${det.join('، ')})` : ''}`);
  if (e.profile) L.push(`POC: ${faPrice(a, e.profile.poc)} | VAH: ${faPrice(a, e.profile.vah)} | VAL: ${faPrice(a, e.profile.val)}`);
  const c = e.ctx;
  L.push(`زمینه${e.type === 'node_reach_live' ? ' (آخرین بسته‌شدن)' : ''}: روند 1h ${trendFa(c.trend1h)}، 4h ${trendFa(c.trend4h)} | ADX 1h: ${c.adx1h === null ? '—' : faNum(c.adx1h)} | نوسان: ${volFa(c.atrRatio)}${c.atrRatio === null ? '' : ` (${faNum(c.atrRatio, 2)}× میانگین)`}`);
  const adj = adjacentLine(e);
  if (adj) L.push(adj);
  const when = e.type === 'node_reach_live' ? `${tehHm(e.asOf)} تهران` : `کندل ${tehHm(e.barTs)}–${tehHm(e.asOf)} تهران`;
  const news = x.nextNews ? ` | خبر پراثر بعدی: ${newsLabel(x.nextNews)}` : '';
  L.push(`⏰ ${when} (${tehDay(e.asOf)})${news}`);
  const t = x.toman;
  if (t && t.usdtIrt > 0) {
    const parts = [`معادل تومانی: ${faNum(e.close * t.usdtIrt)} تومان`, `تتر نوبیتکس: ${faNum(t.usdtIrt)}`];
    if (a === 'BTCUSDT' && t.premiumPct !== undefined && t.premiumPct !== null)
      parts.push(`حباب BTC نوبیتکس: ${t.premiumPct >= 0 ? '+' : '−'}${faNum(Math.abs(t.premiumPct), 2)}٪${Math.abs(t.premiumPct) > t.flagPct ? ' ⚠️ اختلاف/حباب' : ''}`);
    L.push(`💱 ${parts.join(' | ')}`);
  }
  L.push(x.disclaimer ?? DISCLAIMER);
  return L.join('\n');
}
export function bannedHits(text: string): string[] {
  return BANNED_PATTERNS.filter((p) => p.test(text)).map((p) => String(p));
}
/** Next high-impact event within `horizonMs` (default 72 h) — a far-away event is not shown. Calendar coverage: official
 *  BLS/Fed schedules through 2027-12 (A9, data/news/official-schedules.json). */
export function nextHighImpact(news: NewsEvent[], after: number, kw: string[], horizonMs = 72 * 3_600_000): NewsEvent | null {
  return news.find((n) => n.ts > after && n.ts - after <= horizonMs && n.impact.toLowerCase() === 'high' && kw.some((k) => n.title.toLowerCase().includes(k.toLowerCase()))) ?? null;
}
