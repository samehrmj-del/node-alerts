// `npm run check:connectivity` — FIRST step after buying the VPS. Tests, from THIS machine's IP:
// Binance data-api.binance.vision + api.binance.com (klines), api.telegram.org (and getMe if TELEGRAM_BOT_TOKEN is set), Nobitex.
// Prints a clear verdict. Never prints the token.
const T = 10000;
type R = { name: string; ok: boolean; detail: string; required: boolean };
async function probe(name: string, url: string, required: boolean, check: (status: number, body: any) => boolean, headers: Record<string, string> = {}): Promise<R> {
  const t0 = Date.now();
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(T), headers, redirect: 'manual' });
    let body: any = null; try { body = await res.json(); } catch { /* not json */ }
    const ok = check(res.status, body);
    return { name, ok, required, detail: `HTTP ${res.status}, ${Date.now() - t0} ms${!ok && body ? ' ' + JSON.stringify(body).slice(0, 120) : ''}` };
  } catch (e: any) { return { name, ok: false, required, detail: `${e?.cause?.code ?? e?.name ?? 'error'}: ${String(e?.message ?? e).slice(0, 120)}` }; }
}
const kl = (b: string) => `${b}/api/v3/klines?symbol=BTCUSDT&interval=15m&limit=2`;
const isKl = (s: number, b: any) => s === 200 && Array.isArray(b) && b.length > 0;
let ip = 'unknown'; try { ip = (await (await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(T) })).json()).ip; } catch { /* ignore */ }
const tok = process.env.TELEGRAM_BOT_TOKEN;
const rs: R[] = await Promise.all([
  probe('Binance data-api.binance.vision (منبع اصلی)', kl('https://data-api.binance.vision'), true, isKl),
  probe('Binance api.binance.com', kl('https://api.binance.com'), false, isKl),
  probe('Binance PAXGUSDT', 'https://data-api.binance.vision/api/v3/klines?symbol=PAXGUSDT&interval=15m&limit=2', true, isKl),
  tok ? probe('Telegram getMe (با توکن env)', `https://api.telegram.org/bot${tok}/getMe`, true, (s, b) => s === 200 && b?.ok === true)
      : probe('Telegram api.telegram.org (بدون توکن)', 'https://api.telegram.org/', true, (s) => s > 0 && s < 500),
  probe('Nobitex (فقط نمایش تومانی)', 'https://apiv2.nobitex.ir/market/stats?srcCurrency=usdt&dstCurrency=rls', false, (s, b) => s === 200 && b?.status === 'ok'),
]);
console.log(`IP عمومی این سرور: ${ip}\n`);
for (const r of rs) console.log(`${r.ok ? '✅' : r.required ? '❌' : '⚠️ '} ${r.name}: ${r.detail}`.replace(tok ?? '\u0000', '***'));
const bin = rs[0].ok || rs[1].ok, bad = rs.filter((r) => r.required && !r.ok && !(r.name.includes('data-api') && rs[1].ok));
console.log('\nحکم:', bad.length === 0 && bin
  ? 'قبول ✅ — این سرور برای ابزار هشدار مناسب است.' + (rs[1].ok ? '' : ' (api.binance.com بسته است؛ data-api.binance.vision کافی است.)') + (rs[4].ok ? '' : ' نوبیتکس در دسترس نیست: هشدارها بدون خط تومانی ارسال می‌شوند.')
  : 'رد ❌ — ' + bad.map((r) => r.name).join('، ') + ' در دسترس نیست. سرور/منطقه دیگری لازم است یا مشکل شبکه را بررسی کن.');
process.exit(bad.length === 0 && bin ? 0 : 1);
