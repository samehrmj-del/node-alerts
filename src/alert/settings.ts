/**
 * Per-user alert settings (DECISIONS.md A22). PURE. Users can only switch things ON/OFF (and set quiet hours in Tehran time);
 * no threshold is user-adjustable — all thresholds stay locked in config.yaml › alerts.
 */
import type { AlertEvent, AlertType } from './engine.js';

export const SYMBOLS = ['BTCUSDT', 'PAXGUSDT'] as const;
export type Sym = typeof SYMBOLS[number];
/** Switchable event groups. A37: the POC/VA crossing switch was removed from every user interface — crossing events stay off
 *  (config alerts.value_area_events: false, locked) and are never delivered; POC/VAH/VAL still show as lines inside every message. */
export const EVENT_KEYS = ['node_reach', 'node_breakout', 'retest'] as const;
export type EventKey = typeof EVENT_KEYS[number];
export interface QuietHours { start: string; end: string }          // "HH:MM" Tehran (fixed UTC+03:30), [start, end) may wrap midnight
export interface UserSettings {
  symbols: Record<Sym, boolean>;
  events: Record<EventKey, boolean>;
  quiet: QuietHours | null;
  toman: boolean;
}
export const defaultSettings = (): UserSettings => ({
  symbols: { BTCUSDT: true, PAXGUSDT: true },
  events: { node_reach: true, node_breakout: true, retest: true },
  quiet: null, toman: true,
});
/** Which switch governs an event type. node_reach_live (VPS intrabar) follows node_reach. POC/VA crossing types: no switch, always off (A37). */
export const EVENT_GROUP: Record<AlertType, EventKey | null> = {
  node_reach: 'node_reach', node_reach_live: 'node_reach', node_breakout: 'node_breakout', retest: 'retest',
  va_poc_cross: null, va_exit: null, va_return: null,
};
export const SETTING_LABEL: Record<string, string> = {
  BTCUSDT: 'بیت‌کوین (BTC)', PAXGUSDT: 'طلا (PAXG)', node_reach: 'رسیدن به گره قوی', node_breakout: 'شکست گره', retest: 'برگشت به ناحیه شکسته',
  toman: 'خط تومانی نوبیتکس',
};
/** Switch names accepted from users (command or API). Anything else → rejected (no numeric/threshold keys exist). */
export const SWITCHES = [...SYMBOLS, ...EVENT_KEYS, 'toman'] as const;
export type Switch = typeof SWITCHES[number];
const ALIAS: Record<string, Switch> = { btc: 'BTCUSDT', btcusdt: 'BTCUSDT', paxg: 'PAXGUSDT', paxgusdt: 'PAXGUSDT', gold: 'PAXGUSDT', 'طلا': 'PAXGUSDT', 'بیت‌کوین': 'BTCUSDT',
  reach: 'node_reach', node_reach: 'node_reach', breakout: 'node_breakout', node_breakout: 'node_breakout', retest: 'retest', toman: 'toman', 'تومان': 'toman' };
export const parseSwitch = (s: string): Switch | null => ALIAS[s.trim().toLowerCase()] ?? ALIAS[s.trim()] ?? null;

export function getSwitch(s: UserSettings, k: Switch): boolean {
  if ((SYMBOLS as readonly string[]).includes(k)) return s.symbols[k as Sym];
  if ((EVENT_KEYS as readonly string[]).includes(k)) return s.events[k as EventKey];
  return s.toman;
}
export function setSwitch(s: UserSettings, k: Switch, on: boolean): UserSettings {
  const n: UserSettings = JSON.parse(JSON.stringify(s));
  if ((SYMBOLS as readonly string[]).includes(k)) n.symbols[k as Sym] = on;
  else if ((EVENT_KEYS as readonly string[]).includes(k)) n.events[k as EventKey] = on;
  else n.toman = on;
  return n;
}
const HM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const toMin = (hm: string) => { const m = HM.exec(hm)!; return +m[1] * 60 + +m[2]; };
/** "23:00-07:00" → quiet hours; "off" → null. Throws on anything else. */
export function parseQuiet(s: string): QuietHours | null {
  const t = s.trim().replace(/[۰-۹]/g, (c) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)));
  if (/^(off|خاموش|none|-)$/i.test(t)) return null;
  const m = /^(\d{2}:\d{2})\s*[-–تا ]+\s*(\d{2}:\d{2})$/.exec(t);
  if (!m || !HM.test(m[1]) || !HM.test(m[2]) || m[1] === m[2]) throw new Error('قالب ساعت سکوت: 23:00-07:00 (وقت تهران) یا off');
  return { start: m[1], end: m[2] };
}
const TEHRAN_OFFSET_MIN = 210;   // Iran: fixed UTC+03:30 (no DST since 2022)
/** Is `ts` (UTC ms) inside the quiet window, read on the Tehran clock? [start, end), wraps midnight. */
export function inQuietHours(q: QuietHours | null, ts: number): boolean {
  if (!q) return false;
  const m = ((Math.floor(ts / 60_000) + TEHRAN_OFFSET_MIN) % 1440 + 1440) % 1440, a = toMin(q.start), b = toMin(q.end);
  return a < b ? m >= a && m < b : m >= a || m < b;
}
/** Validate + normalise settings coming from storage or the API (unknown keys dropped, wrong types → default). */
export function normalizeSettings(x: any): UserSettings {
  const d = defaultSettings(), b = (v: any, dv: boolean) => typeof v === 'boolean' ? v : dv;
  for (const k of SYMBOLS) d.symbols[k] = b(x?.symbols?.[k], d.symbols[k]);
  for (const k of EVENT_KEYS) d.events[k] = b(x?.events?.[k], d.events[k]);
  d.toman = b(x?.toman, d.toman);
  try { d.quiet = x?.quiet && typeof x.quiet.start === 'string' ? parseQuiet(`${x.quiet.start}-${x.quiet.end}`) : null; } catch { d.quiet = null; }
  return d;
}
export type FilterReason = 'symbol_off' | 'event_off' | 'quiet_hours';
/** Should this user receive this event at time `at`? (status/acceptance/daily cap are checked by the caller) */
export function wantsEvent(s: UserSettings, ev: Pick<AlertEvent, 'asset' | 'type'>, at: number): { ok: true } | { ok: false; reason: FilterReason } {
  if (!(SYMBOLS as readonly string[]).includes(ev.asset) || !s.symbols[ev.asset as Sym]) return { ok: false, reason: 'symbol_off' };
  const g = EVENT_GROUP[ev.type];
  if (!g || !s.events[g]) return { ok: false, reason: 'event_off' };
  if (inQuietHours(s.quiet, at)) return { ok: false, reason: 'quiet_hours' };
  return { ok: true };
}
export function settingsText(s: UserSettings): string {
  const on = (v: boolean) => v ? '✅ روشن' : '⬜️ خاموش';
  return ['⚙️ تنظیمات هشدار (فقط روشن/خاموش؛ آستانه‌ها ثابت‌اند)',
    ...SYMBOLS.map((k) => `${SETTING_LABEL[k]}: ${on(s.symbols[k])}`),
    ...EVENT_KEYS.map((k) => `${SETTING_LABEL[k]}: ${on(s.events[k])}`),
    `${SETTING_LABEL.toman}: ${on(s.toman)}`,
    `ساعت سکوت (تهران): ${s.quiet ? `${s.quiet.start} تا ${s.quiet.end}` : 'ندارد'}`,
    'تغییر: /on نام یا /off نام — نام‌ها: btc، paxg، reach، breakout، retest، toman | ساعت سکوت: /quiet 23:00-07:00 یا /quiet off'].join('\n');
}
