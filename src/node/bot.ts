/**
 * Multi-user Telegram bot handler (DECISIONS.md A21–A24) — NODE-ONLY. Called by the receive router ONLY for 'admin' or 'user'
 * (see src/alert/receive.ts). Replies are queued in the persistent send queue (kind 'reply', key reply:<update_id> ⇒ a re-delivered
 * update is not answered twice); the single exception is the /delete confirmation, sent directly so no row about the user remains.
 * Users can switch things on/off only; thresholds are locked (A22). Nothing that stores data (alerts, journal) works before the
 * explicit «accept» press, which stores the time + policy version (A24).
 */
import type { AppStore } from '../alert/store.js';
import type { Role, TgUpdate } from '../alert/receive.js';
import { updateText } from '../alert/receive.js';
import { handleCommand, HELP, type NodesProvider } from '../alert/commands.js';
import { PRIVACY_FA, POLICY_VERSION, ACCEPT_BUTTON, ACCEPT_CALLBACK, startText } from '../alert/privacy.js';
import { TokenBuckets } from '../alert/ratelimit.js';
import { parseSwitch, setSwitch, getSwitch, parseQuiet, settingsText, SWITCHES, SETTING_LABEL, type Switch } from '../alert/settings.js';

export type Buttons = ({ text: string; callback_data: string } | { text: string; web_app: { url: string } })[][];
/** A45: inline «open the mini app» button (web_app buttons work in private chats only, which is all this bot answers) */
export const appButton = (url?: string): Buttons => /^https:\/\/[^\s]+$/.test(url ?? '') ? [[{ text: '🗺 باز کردن مینی‌اپ', web_app: { url: url! } }]] : [];
export interface BotDeps {
  db: AppStore; now: () => number; ownerUserId: string; nodes?: NodesProvider;
  /** A42: bot username (without @) for invite links; absent ⇒ a placeholder is shown */
  botUsername?: string;
  /** direct send that leaves no row behind (used only for the /delete confirmation) */
  sendDirect: (chatId: string, text: string) => Promise<void> | void;
  /** A28: max accepted non-owner users (env BETA_CAP, default 20) */
  betaCap?: number;
  /** A45: mini-app URL (https://…/app/) for /app and the menu's web_app button */
  appUrl?: string;
  /** A28: per-user command rate limit (default 20 per minute); one «slow down» reply per minute, then silent */
  cmdLimiter?: TokenBuckets;
}
const warned = new WeakMap<TokenBuckets, Map<string, number>>();
export const BETA_FULL_FA = 'ظرفیت آزمایش بسته فعلاً پر است؛ به محض باز شدن جا خبر می‌دهیم. ممنون از صبرت 🙏';
export const SLOW_FA = '⏳ پیام‌ها زیاد است؛ یک دقیقه صبر کن و دوباره بفرست.';
export const privacyPlain = () => PRIVACY_FA.replace(/^# /m, '🔒 ').replace(/\*\*/g, '');
export const ADMIN_HELP = ['فرمان‌های مدیر (آمار کلی؛ بدون دسترسی به ژورنال یا تنظیمات کاربران):',
  '/invite — ساخت کد دعوت یک‌بارمصرف (لینک: t.me/<bot>?start=کد)', '/invite شناسه‌عددی — افزودن کاربر به فهرست مجاز',
  '/revoke کد|شناسه — باطل‌کردن کد یا حذف از فهرست مجاز', '/invites — فهرست دعوت‌ها', '/health — آمار کلی ۲۴ ساعت اخیر',
  '/halt — توقف سراسری ارسال هشدار به کاربران (محاسبه و لاگ ادامه دارد) | /resume — ادامه',
  '/broadcast متن (یا /admin broadcast متن) — پیام به همه کاربران فعالِ پذیرفته (در dry_run فقط به خودت)', '/admin pause = /halt'].join('\n');
const USER_HELP = [HELP, '/app — باز کردن مینی‌اپ (نمودار، گره‌ها، هشدارها)', '/settings — تنظیمات هشدار (روشن/خاموش)', '/on نام | /off نام | /quiet 23:00-07:00 | /quiet off',
  '/privacy — حریم خصوصی', '/stop — توقف هشدارها (داده‌ها می‌ماند)', '/delete — حذف کامل همه داده‌های تو', '/contact پیام — پیام به مدیر ربات'].join('\n');
/** A42: main menu under /start and /help (each button runs the same command as typing it) */
export const MENU_BUTTONS: Buttons = [
  [{ text: '⚙️ تنظیمات هشدار', callback_data: 'm:settings' }, { text: '📍 گره‌های نزدیک', callback_data: 'm:nodes' }],
  [{ text: '❓ راهنما', callback_data: 'm:help' }, { text: '🔒 حریم خصوصی', callback_data: 'm:privacy' }]];
const MENU_CMDS = new Set(['settings', 'nodes', 'help', 'privacy']);
const menu = (appUrl?: string): Buttons => [...appButton(appUrl), ...MENU_BUTTONS];
const settingsButtons = (s: Parameters<typeof getSwitch>[0]): Buttons => {
  const rows: Buttons = [], all = SWITCHES as readonly Switch[];
  for (let i = 0; i < all.length; i += 2) rows.push(all.slice(i, i + 2).map((k) => ({ text: `${getSwitch(s, k) ? '✅' : '⬜️'} ${SETTING_LABEL[k]}`, callback_data: `tog:${k}` })));
  return rows;
};

export async function handleBotUpdate(role: Role, uid: string, u: TgUpdate, d: BotDeps): Promise<void> {
  const now = d.now(), key = `reply:${u.update_id}`;
  const reply = async (text: string, buttons?: Buttons) => { await d.db.enqueue({ alertKey: key, userId: uid, kind: 'reply', text, buttons, eventAt: now, now }); };
  const sub = async () => d.db.subscriber(uid);
  const accepted = async () => { const s = await sub(); return !!s?.acceptedAt && s.policyVersion === POLICY_VERSION; };
  if (d.cmdLimiter) {                                                     // A28 per-user command rate limit
    const wait = d.cmdLimiter.take(uid, now);
    if (wait > 0) { let w = warned.get(d.cmdLimiter); if (!w) warned.set(d.cmdLimiter, w = new Map());
      const lw = w.get(uid); if (lw === undefined || now - lw >= 60_000) { w.set(uid, now); await reply(SLOW_FA); } return; }
  }

  // ── buttons ────────────────────────────────────────────────────
  const data = u.callback_query?.data;
  if (data !== undefined) {
    if (data === ACCEPT_CALLBACK) {
      const prev = await sub();
      if (role !== 'admin' && !prev?.acceptedAt && (await d.db.acceptedCount(d.ownerUserId)) >= (d.betaCap ?? 20)) return reply(BETA_FULL_FA);   // A28 cap
      await d.db.accept(uid, POLICY_VERSION, now); const s = (await sub())!;
      return reply(`✅ پذیرش ثبت شد (${POLICY_VERSION}). هشدارها برایت روشن است.\n\n${settingsText(s.settings)}`, settingsButtons(s.settings)); }
    if (data.startsWith('tog:')) {
      const k = parseSwitch(data.slice(4)), s = await sub();
      if (!k || !s || !(await accepted())) return reply('اول /start و دکمه پذیرش.');
      const n = setSwitch(s.settings, k, !getSwitch(s.settings, k)); await d.db.setSettings(uid, n, now);
      return reply(settingsText(n), settingsButtons(n));
    }
    if (data.startsWith('del:')) return confirmDelete(data.slice(4));
    if (data === 'delno') { await d.db.takePending(uid, 'delete', '', now); return reply('حذف لغو شد.'); }
    if (!(data.startsWith('m:') && MENU_CMDS.has(data.slice(2)))) return;
  }

  const text = data !== undefined ? `/${data.slice(2)}` : updateText(u), [head, ...rest] = text.split(/\s+/), cmd = (head ?? '').toLowerCase().replace(/@.*$/, '');
  switch (cmd) {
    case '/start': {
      const s = await d.db.ensureSubscriber(uid, now);
      if (!(await accepted())) return reply(startText({ accepted: false, active: false }), [[{ text: ACCEPT_BUTTON, callback_data: ACCEPT_CALLBACK }]]);
      const wasActive = s.status === 'active';
      if (!wasActive) await d.db.setStatus(uid, 'active', now);
      return reply(startText({ accepted: true, active: wasActive }), menu(d.appUrl));
    }
    case '/privacy': return reply(privacyPlain());
    case '/app': { const b = appButton(d.appUrl); return reply(b.length ? '🗺 مینی‌اپ: نمودار ۱۵ دقیقه، گره‌ها، داشبورد بازار، هشدارها و تنظیمات.' : 'مینی‌اپ هنوز پیکربندی نشده.', b.length ? b : undefined); }
    case '/help': return reply(role === 'admin' ? `${USER_HELP}\n\n${ADMIN_HELP}` : USER_HELP, (await accepted()) ? menu(d.appUrl) : undefined);
    case '/settings': { const s = await sub(); if (!s || !(await accepted())) return reply('اول /start و دکمه پذیرش.'); return reply(settingsText(s.settings), settingsButtons(s.settings)); }
    case '/on': case '/off': {
      const s = await sub(); if (!s || !(await accepted())) return reply('اول /start و دکمه پذیرش.');
      const k = parseSwitch(rest.join(' '));
      if (!k) return reply('نام نامعتبر. فقط روشن/خاموش این‌ها: btc، paxg، reach، breakout، retest، toman (آستانه‌ها قابل تغییر نیستند).');
      const n = setSwitch(s.settings, k, cmd === '/on'); await d.db.setSettings(uid, n, now); return reply(settingsText(n));
    }
    case '/quiet': {
      const s = await sub(); if (!s || !(await accepted())) return reply('اول /start و دکمه پذیرش.');
      try { const q = parseQuiet(rest.join(' ')); const n = { ...s.settings, quiet: q }; await d.db.setSettings(uid, n, now); return reply(settingsText(n)); }
      catch (e: any) { return reply(String(e?.message ?? e)); }
    }
    case '/stop': {
      if (await sub()) await d.db.setStatus(uid, 'stopped', now);
      return reply('⏸ هشدارها متوقف شد. تنظیمات و ژورنالت حذف نشد؛ برای ادامه /start و برای حذف کامل /delete.');
    }
    case '/delete': {
      if (rest[0]) return confirmDelete(rest[0]);
      const nonce = await d.db.setPending(uid, 'delete', now);
      return reply('⚠️ با تأیید، همه داده‌های تو برای همیشه پاک می‌شود: تنظیمات، ژورنال، صف و گزارش ارسال، ثبت‌نام. برگشت‌پذیر نیست.\n'
        + `برای تأیید دکمه زیر را بزن یا بفرست: /delete ${nonce} (تا ۵ دقیقه)`, [[{ text: '🗑 بله، همه را پاک کن', callback_data: `del:${nonce}` }, { text: 'لغو', callback_data: 'delno' }]]);
    }
    case '/contact': {
      const msg = rest.join(' ').trim(); if (!msg) return reply('بعد از /contact پیامت را بنویس.');
      if (uid !== d.ownerUserId) await d.db.enqueue({ alertKey: `contact:${uid}:${u.update_id}`, userId: d.ownerUserId, kind: 'contact', text: `📩 پیام کاربر ${uid}:\n${msg.slice(0, 1500)}`, eventAt: now, now });
      return reply('پیامت برای مدیر ربات فرستاده شد.');
    }
    case '/admin': case '/broadcast': {
      if (role !== 'admin') return reply('فرمان ناشناخته. /help را ببین.');
      const sub0 = cmd === '/admin' ? (rest[0] ?? '').toLowerCase() : 'broadcast', args = cmd === '/admin' ? rest.slice(1) : rest;
      if (sub0 === 'pause') return reply(await adminCommand('/halt', [], d, now));
      if (sub0 === 'resume') return reply(await adminCommand('/resume', [], d, now));
      if (sub0 !== 'broadcast') return reply('/admin broadcast متن | /admin pause | /admin resume');
      const msg = args.join(' ').trim(); if (!msg) return reply('بعد از /broadcast متن پیام را بنویس.');
      const subs = (await d.db.activeSubscribers()).filter((x) => x.acceptedAt && x.policyVersion === POLICY_VERSION);
      let n = 0; for (const x of subs) if (await d.db.enqueue({ alertKey: `broadcast:${u.update_id}:${x.userId}`, userId: x.userId, kind: 'notice', text: `📢 ${msg.slice(0, 3500)}`, eventAt: now, now })) n++;
      return reply(`📢 پیام برای ${n} کاربر فعال در صف ارسال قرار گرفت.`);
    }
    case '/invite': case '/revoke': case '/invites': case '/health': case '/halt': case '/resume':
      if (role !== 'admin') return reply('فرمان ناشناخته. /help را ببین.');
      return reply(await adminCommand(cmd, rest, d, now));
  }
  if (['/trade', '/journal', '/stats'].includes(cmd) && !(await accepted())) return reply('ژورنال بعد از پذیرش فعال می‌شود: /start');
  return reply(await handleCommand(text, { userId: uid, now, journal: d.db.journal, nodes: d.nodes }));

  async function confirmDelete(nonce: string) {
    if (!(await d.db.takePending(uid, 'delete', nonce, now))) return reply('کد تأیید نامعتبر یا منقضی است. دوباره /delete بفرست.');
    await d.db.deleteUser(uid);
    await d.sendDirect(uid, '🗑 همه داده‌های تو پاک شد. برای استفاده دوباره به دعوت تازه نیاز است.');
  }
}

/** Admin commands: invite list management + aggregate health only. No command reads another user's journal or settings. */
export async function adminCommand(cmd: string, a: string[], d: BotDeps, now: number): Promise<string> {
  if (cmd === '/halt') { await d.db.setFlag('halt', JSON.stringify({ at: now }), now); return '⛔️ ارسال هشدار به همه کاربران متوقف شد (رانر همچنان محاسبه و لاگ می‌کند). ادامه: /resume'; }
  if (cmd === '/resume') { const was = await d.db.halted(); await d.db.setFlag('halt', null, now); return was ? '▶️ ارسال هشدار به کاربران از سر گرفته شد (هشدارهای قدیمی‌تر از ۳۰ دقیقه فرستاده نمی‌شوند).' : 'ارسال متوقف نبود.'; }
  if (cmd === '/invite') {
    if (a[0]) { if (!/^\d{1,20}$/.test(a[0])) return 'شناسه عددی نامعتبر'; await d.db.allow(a[0], now, 'admin'); return `✅ کاربر ${a[0]} به فهرست مجاز افزوده شد.`; }
    const c = await d.db.createCode(now), bot = /^[A-Za-z0-9_]{5,32}$/.test(d.botUsername ?? '') ? d.botUsername : '<bot>'; return `🎟 کد دعوت یک‌بارمصرف: ${c}\nلینک: https://t.me/${bot}?start=${c}`;
  }
  if (cmd === '/revoke') { if (!a[0]) return '/revoke کد|شناسه'; const r = await d.db.revoke(a[0], now); return r === 'code' ? '✅ کد باطل شد.' : r === 'user' ? '✅ از فهرست مجاز حذف شد (هشدارهایش متوقف شد).' : 'پیدا نشد.'; }
  if (cmd === '/invites') {
    const l = await d.db.listInvites();
    return [`👥 فهرست مجاز: ${l.users.length}`, ...l.users.map((x) => `- ${x.userId} (${x.source})`),
      `🎟 کدها: ${l.codes.length}`, ...l.codes.map((c: any) => `- ${c.code}: ${c.revokedAt ? 'باطل' : c.used ? 'استفاده‌شده' : 'باز'}`)].join('\n');
  }
  const s = await d.db.stats(now - 86_400_000, now), med = s.alertLatencyMs.length ? s.alertLatencyMs[Math.floor((s.alertLatencyMs.length - 1) / 2)] : null;
  return ['📈 سلامت (۲۴ ساعت، فقط آمار کلی)', `مشترکان: ${JSON.stringify(s.subscribers)}`, `صف: ${JSON.stringify(s.queue)} | در انتظار: ${s.backlog}`,
    `نتیجه ارسال‌ها: ${JSON.stringify(s.outcomes)}`, `تأخیر هشدار (میانه): ${med === null ? '—' : Math.round(med / 1000) + ' s'} (n=${s.alertLatencyMs.length})`,
    `دعوت‌ها: ${JSON.stringify(s.invites)}`].join('\n');
}
