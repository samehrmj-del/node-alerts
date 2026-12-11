/**
 * Telegram commands for the calculator and the personal journal (A7) — transport-agnostic: text in, text out.
 * /calc  سرمایه  درصدریسک  قیمت‌ورود  حدضرر  [کارمزد٪]
 * /trade نماد long|short ورود خروج حجم کارمزد حدضرر|- [دلیل …] [open=YYYY-MM-DDTHH:MM] [close=…]   (times = Tehran; stored UTC)
 * /journal [n]   /stats   /help
 * All numbers come from the user; the tool never suggests a price.
 */
import { riskCalc, tradeCalc, journalStats, type JournalTrade, type Side } from './journal.js';
import type { JournalStore } from './journal-store.js';
import { faNum } from './format.js';

export interface CmdCtx { userId: string; now: number; journal: JournalStore }
const TEHRAN_OFFSET_MS = 3.5 * 3_600_000;   // Iran has had no DST since 2022 → fixed UTC+03:30
const fa2en = (s: string) => s.replace(/[۰-۹]/g, (c) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c))).replace(/[٠-٩]/g, (c) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
  .replace(/٫/g, '.').replace(/[٬,]/g, '');
const num = (s: string | undefined) => { if (s === undefined) return NaN; const v = Number(fa2en(s).replace('%', '')); return v; };
export function parseTehranTime(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/.exec(fa2en(s));
  if (!m) return NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - TEHRAN_OFFSET_MS;
}
const tehStr = (ts: number) => { const d = new Date(ts + TEHRAN_OFFSET_MS), p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`; };
const money = (x: number) => `${x < 0 ? '−' : ''}${faNum(Math.abs(x), 2)} $`;
const rFmt = (x: number | null) => x === null ? '—' : `${x < 0 ? '−' : '+'}${faNum(Math.abs(x), 2)}R`;

export const HELP = [
  'فرمان‌ها (همه عددها از خودت؛ ابزار قیمتی پیشنهاد نمی‌دهد):',
  '/calc سرمایه درصدریسک قیمت‌ورود حدضرر [کارمزد٪]',
  '  مثال: /calc 1000 1 92000 91400 0.1',
  '/trade نماد long|short ورود خروج حجم کارمزد حدضرر [دلیل] [open=2026-12-10T13:30] [close=…]',
  '  مثال: /trade BTCUSDT long 92000 93100 0.01 1.85 91400 شکست گره',
  '  حدضرر نداشتی: به‌جایش - بگذار (R محاسبه نمی‌شود). زمان‌ها به وقت تهران.',
  '/journal [تعداد] — آخرین معامله‌ها',
  '/stats — امید (R و دلار)، جمع خالص، بیشترین افت؛ همه بعد از کارمزد',
].join('\n');

export async function handleCommand(text: string, c: CmdCtx): Promise<string> {
  const t = text.trim(), [head, ...rest] = t.split(/\s+/), cmd = head.toLowerCase().replace(/@.*$/, '');
  try {
    switch (cmd) {
      case '/start': case '/help': return HELP;
      case '/calc': return calcCmd(rest);
      case '/trade': return await tradeCmd(rest, c);
      case '/journal': return await journalCmd(rest, c);
      case '/stats': return await statsCmd(c);
      default: return 'فرمان ناشناخته. /help را ببین.';
    }
  } catch (e: any) { return `خطا: ${e?.message ?? e}\n\n${HELP}`; }
}

function calcCmd(a: string[]): string {
  const [capital, riskPct, entry, sl, feePct] = a.map(num);
  if ([capital, riskPct, entry, sl].some((x) => !Number.isFinite(x))) throw new Error('چهار عدد لازم است: سرمایه، درصد ریسک، قیمت ورود، حد ضرر');
  const o = riskCalc({ capital, riskPct, entry, sl, feePct: Number.isFinite(feePct) ? feePct : 0 });
  return [
    '🧮 ماشین‌حساب ریسک (عددهای خودت)',
    `سرمایه: ${money(capital)} | ریسک: ${faNum(riskPct, 2)}٪ = ${money(o.riskAmount)}`,
    `ورود: ${faNum(entry, 2)} | حد ضرر: ${faNum(sl, 2)} | فاصله: ${faNum(o.perUnitRisk, 2)} (${faNum(o.perUnitRisk / entry * 100, 2)}٪)`,
    `حجم: ${faNum(o.size, 6)} واحد | ارزش: ${money(o.notional)}${o.leverageNeeded > 1 ? ` (⚠️ بیش از سرمایه: ${faNum(o.leverageNeeded, 2)}×)` : ''}`,
    Number.isFinite(feePct) && feePct > 0 ? `کارمزد رفت‌وبرگشت در حد ضرر (${faNum(feePct, 3)}٪ هر طرف): ${money(o.feeAtStop)} — داخل همان مبلغ ریسک` : 'کارمزد وارد نشده (عدد پنجم، درصد هر طرف)',
  ].join('\n');
}

async function tradeCmd(a: string[], c: CmdCtx): Promise<string> {
  const kv: Record<string, string> = {}, pos: string[] = [];
  for (const x of a) { const m = /^(open|close)=(.+)$/i.exec(x); if (m) kv[m[1].toLowerCase()] = m[2]; else pos.push(x); }
  if (pos.length < 7) throw new Error('هفت مقدار لازم است: نماد جهت ورود خروج حجم کارمزد حدضرر');
  const symbol = pos[0].toUpperCase(), side = pos[1].toLowerCase() as Side;
  if (side !== 'long' && side !== 'short') throw new Error('جهت باید long یا short باشد');
  const [entry, exit, size, fees] = pos.slice(2, 6).map(num), sl = pos[6] === '-' ? null : num(pos[6]);
  if ([entry, exit, size, fees].some((x) => !Number.isFinite(x)) || !(entry > 0 && exit > 0 && size > 0 && fees >= 0)) throw new Error('عددهای ورود/خروج/حجم/کارمزد نامعتبرند');
  if (sl !== null && !(sl > 0)) throw new Error('حد ضرر نامعتبر است');
  if (sl !== null && (side === 'long' ? sl >= entry : sl <= entry)) throw new Error('حد ضرر باید در طرف ضرر قیمت ورود باشد');
  const closedAt = kv.close ? parseTehranTime(kv.close) : c.now, openedAt = kv.open ? parseTehranTime(kv.open) : closedAt;
  if (!Number.isFinite(openedAt) || !Number.isFinite(closedAt)) throw new Error('قالب زمان: 2026-12-10T13:30 (وقت تهران)');
  if (openedAt > closedAt) throw new Error('زمان باز شدن بعد از بسته شدن است');
  const tr: JournalTrade = { userId: c.userId, symbol, side, entry, exit, size, fees, sl, reason: pos.slice(7).join(' '), openedAt, closedAt };
  const id = await c.journal.add(tr), k = tradeCalc(tr);
  return [`📒 ثبت شد #${faNum(id)} — ${symbol} ${side === 'long' ? 'Long' : 'Short'}`,
    `خالص بعد از کارمزد: ${money(k.net)} (ناخالص ${money(k.gross)}، کارمزد ${money(fees)}) | R: ${rFmt(k.r)}`,
    `باز: ${tehStr(openedAt)} | بسته: ${tehStr(closedAt)} (تهران)`].join('\n');
}

async function journalCmd(a: string[], c: CmdCtx): Promise<string> {
  const n = Math.min(50, Math.max(1, Number.isFinite(num(a[0])) ? num(a[0]) : 10));
  const rows = await c.journal.list(c.userId, n);
  if (!rows.length) return 'ژورنال خالی است. با /trade ثبت کن.';
  return ['📒 آخرین معامله‌ها (خالص بعد از کارمزد):', ...rows.map((r) => { const k = tradeCalc(r);
    return `#${faNum(r.id!)} ${tehStr(r.closedAt)} ${r.symbol} ${r.side === 'long' ? 'L' : 'S'} ${faNum(r.entry, 2)}→${faNum(r.exit, 2)} | ${money(k.net)} | ${rFmt(k.r)}${r.reason ? ` | ${r.reason}` : ''}`; })].join('\n');
}

async function statsCmd(c: CmdCtx): Promise<string> {
  const s = journalStats(await c.journal.all(c.userId));
  if (!s.n) return 'هنوز معامله‌ای ثبت نشده.';
  return ['📊 آمار ژورنال شخصی (معامله‌های واقعی خودت، بعد از کارمزد)',
    `تعداد: ${faNum(s.n)} (با R: ${faNum(s.nWithR)}) | جمع خالص: ${money(s.totalNet)} | جمع کارمزد: ${money(s.totalFees)}`,
    `امید هر معامله: ${s.expectancyUsd === null ? '—' : money(s.expectancyUsd)} | ${rFmt(s.expectancyR)}`,
    `R تجمعی: ${rFmt(s.cumR)} | بیشترین افت: ${money(-s.maxDdUsd)} / ${faNum(s.maxDdR, 2)}R`,
    s.n < 30 ? '⚠️ کمتر از ۳۰ معامله: این عددها هنوز قابل اتکا نیستند.' : ''].filter(Boolean).join('\n');
}
