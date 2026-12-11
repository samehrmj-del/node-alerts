// Alert tool units: message format (banned text, disclaimer, Tehran time), journal math with fees, risk calculator,
// command handler (memory + SQLite stores), senders, intra-candle check, import guard (no scoring/signal code in the alert path).
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { formatAlert, bannedHits, DISCLAIMER, nextHighImpact } from '../src/alert/format.js';
import { intrabarEvents, initialAssetState, type AlertEvent, type ZoneInfo } from '../src/alert/engine.js';
import { tradeCalc, journalStats, riskCalc, type JournalTrade } from '../src/alert/journal.js';
import { MemoryJournal } from '../src/alert/journal-store.js';
import { SqliteJournal } from '../src/node/journal-db.js';
import { handleCommand, parseTehranTime } from '../src/alert/commands.js';
import { DryRunSender, TelegramSender, makeSender } from '../src/alert/sender.js';
import { premiumPct } from '../src/alert/nobitex.js';
import { loadConfig, ROOT } from '../src/node/config.js';

const cfg: any = loadConfig();
const Z = (low: number, high: number, strength = 72): ZoneInfo => ({ low, high, strength, touches: 3, origin1h: true, sources: ['hvn', 'swing'], parts: { volume: 20, touches: 18.75, origin_1h: 20, fresh: 15 } });
const T0 = Date.UTC(2026, 11, 10, 11, 0);    // 14:30 Tehran
const base = (type: AlertEvent['type'], dir: 1 | -1 | 0, extra: Partial<AlertEvent> = {}): AlertEvent => ({ key: 'k', asset: 'BTCUSDT', type, dir, barTs: T0, asOf: T0 + 900_000, close: 92_950,
  atr: 210, zone: Z(92_480, 92_910), metrics: {}, profile: { poc: 91_850, vah: 92_900, val: 90_700 }, ctx: { trend1h: 1, trend4h: -1, adx1h: 24.2, atrRatio: 1.05 }, nextNode: Z(94_100, 94_450, 64), ...extra });

describe('alert message format', () => {
  const all: AlertEvent[] = [
    base('node_reach', 1), base('node_reach', -1), base('node_breakout', 1, { metrics: { closeBeyondAtr: 0.31, volRatio: 1.6, bodyPct: 0.72 } }), base('node_breakout', -1),
    base('retest', 1, { metrics: { barsSinceBreakout: 5, breakoutTs: T0 - 5 * 900_000 } }), base('va_poc_cross', 1, { zone: undefined, level: { name: 'POC', price: 91_850 } }),
    base('va_exit', -1, { zone: undefined, level: { name: 'VAL', price: 90_700 } }), base('va_return', 1, { zone: undefined, level: { name: 'VAH', price: 92_900 } }),
    base('node_reach_live', 1, { asOf: T0 + 1_000_000 }), { ...base('node_reach', 1), asset: 'PAXGUSDT', close: 4123.4, zone: Z(4120.1, 4126.8), nextNode: null },
  ];
  const news = [{ ts: T0 + 26 * 3_600_000, currency: 'USD', impact: 'High', title: 'CPI m/m' }];
  it('never contains entry / SL / TP / win-rate / profit words; disclaimer is the exact last line', () => {
    for (const e of all) for (const toman of [null, { usdtIrt: 101_234, btcIrt: 9.6e9, premiumPct: 0.8, flagPct: 0.5 }]) {
      const m = formatAlert(e, { toman, nextNews: nextHighImpact(news, e.asOf, cfg.veto_detail.news_impact_keywords) });
      expect(bannedHits(m), m).toEqual([]);
      expect(m.split('\n').at(-1)).toBe(DISCLAIMER);
      expect(m.split('\n').filter((l) => l === DISCLAIMER).length).toBe(1);
    }
  });
  it('the guard catches forbidden text (self-test of the scanner)', () => {
    for (const bad of ['SL: 91000', 'TP1 93000', 'Entry 92000', 'نرخ موفقیت ۶۲٪', 'حد ضرر', 'ورود ① ۹۲٬۰۰۰', 'win rate 60%', 'سود ۲R', 'خرید بیت‌کوین', 'Stop loss'])
      expect(bannedHits(bad).length, bad).toBeGreaterThan(0);
  });
  it('Tehran time, Persian digits, toman/premium line and next-news horizon', () => {
    const m = formatAlert(all[2], { toman: { usdtIrt: 100_000, btcIrt: null, premiumPct: 0.8, flagPct: 0.5 }, nextNews: nextHighImpact(news, all[2].asOf, cfg.veto_detail.news_impact_keywords) });
    expect(m).toContain('کندل ۱۴:۳۰–۱۴:۴۵ تهران');
    expect(m).toContain('شکست گره رو به بالا');
    expect(m).toContain('۹٬۲۹۵٬۰۰۰٬۰۰۰ تومان');
    expect(m).toContain('⚠️ اختلاف/حباب');
    expect(m).toContain('CPI m/m');
    expect(nextHighImpact(news, T0 - 5 * 86_400_000, cfg.veto_detail.news_impact_keywords)).toBeNull();   // > 72 h away → not shown
    expect(premiumPct(1.01e9, 100_000, 10_000)).toBeCloseTo(1, 6);
  });
});

describe('journal math (after fees) and risk calculator', () => {
  const t = (o: Partial<JournalTrade>): JournalTrade => ({ userId: 'u', symbol: 'BTCUSDT', side: 'long', entry: 100, exit: 110, size: 2, fees: 1, sl: 95, reason: '', openedAt: 0, closedAt: 1, ...o });
  const trades = [t({ closedAt: 1 }), t({ side: 'short', entry: 100, exit: 104, size: 1, fees: 0.5, sl: 105, closedAt: 2 }), t({ entry: 200, exit: 190, size: 1, fees: 0.4, sl: 190, closedAt: 3 })];
  it('per-trade net and R include fees', () => {
    const [a, b, c] = trades.map(tradeCalc);
    expect(a).toMatchObject({ gross: 20, net: 19, riskUsd: 10 }); expect(a.r).toBeCloseTo(1.9, 12);
    expect(b.gross).toBeCloseTo(-4, 12); expect(b.net).toBeCloseTo(-4.5, 12); expect(b.r).toBeCloseTo(-0.9, 12);
    expect(c.net).toBeCloseTo(-10.4, 12); expect(c.r).toBeCloseTo(-1.04, 12);
    expect(tradeCalc(t({ sl: null })).r).toBeNull();
  });
  it('expectancy, cumulative and max drawdown after costs', () => {
    const s = journalStats([trades[2], trades[0], trades[1]]);            // order-independent (sorted by close time)
    expect(s.n).toBe(3); expect(s.totalNet).toBeCloseTo(4.1, 10); expect(s.totalFees).toBeCloseTo(1.9, 10);
    expect(s.expectancyUsd).toBeCloseTo(4.1 / 3, 10); expect(s.expectancyR).toBeCloseTo(-0.04 / 3, 10);
    expect(s.maxDdUsd).toBeCloseTo(14.9, 10); expect(s.maxDdR).toBeCloseTo(1.94, 10); expect(s.cumR).toBeCloseTo(-0.04, 10);
    expect(s.equity.map((e) => +e.cumNet.toFixed(6))).toEqual([19, 14.5, 4.1]);
  });
  it('risk calculator: size from the user numbers, fees inside the risk amount', () => {
    const o = riskCalc({ capital: 1000, riskPct: 1, entry: 100, sl: 95, feePct: 0.1 });
    expect(o.riskAmount).toBe(10); expect(o.size).toBeCloseTo(10 / 5.195, 10);
    expect(o.size * 5 + o.feeAtStop).toBeCloseTo(10, 10);
    expect(riskCalc({ capital: 1000, riskPct: 1, entry: 100, sl: 105 }).size).toBeCloseTo(2, 12);
    expect(() => riskCalc({ capital: 1000, riskPct: 1, entry: 100, sl: 100 })).toThrow();
  });
});

describe('telegram command handler (transport-agnostic)', () => {
  for (const [name, mk] of [['memory', () => new MemoryJournal()], ['sqlite', () => new SqliteJournal(':memory:')]] as const) {
    it(`/calc /trade /journal /stats with ${name} store`, async () => {
      const j = mk(), c = { userId: '42', now: Date.UTC(2026, 11, 10, 12), journal: j };
      const calc = await handleCommand('/calc ۱۰۰۰ 1 100 95 0.1', c);
      expect(calc).toContain('۱۰٫۰۰ $'); expect(calc).toContain('حجم: ۱٫۹۲۴۹۲۸');
      expect(await handleCommand('/trade BTCUSDT long 100 110 2 1 95 شکست گره open=2026-12-10T10:00 close=2026-12-10T12:30', c)).toContain('+۱٫۹۰R');
      await handleCommand('/trade BTCUSDT short 100 104 1 0.5 105', c);
      await handleCommand('/trade PAXGUSDT long 200 190 1 0.4 190', { ...c, now: c.now + 1000 });
      const all = await j.all('42');
      expect(all.length).toBe(3);
      expect(all.find((x) => x.reason === 'شکست گره')!.openedAt).toBe(parseTehranTime('2026-12-10T10:00'));
      expect(parseTehranTime('2026-12-10T10:00')).toBe(Date.UTC(2026, 11, 10, 6, 30));
      const st = await handleCommand('/stats', c);
      expect(st).toContain('جمع خالص: ۴٫۱۰ $'); expect(st).toContain('بیشترین افت بعد از هزینه: −۱۴٫۹۰ $ / ۱٫۹۴R');
      expect((await handleCommand('/journal 2', c)).split('\n').length).toBe(3);
      expect(await handleCommand('/stats', { ...c, userId: 'other' })).toContain('هنوز');
      expect(await handleCommand('/trade BTCUSDT long 100 110 2 1 105', c)).toContain('خطا');      // stop on the wrong side
      expect(await handleCommand('/trade BTCUSDT up 100 110 2 1 95', c)).toContain('خطا');
      expect(await handleCommand('/foo', c)).toContain('ناشناخته');
      expect(await handleCommand('/help', c)).toContain('/calc');
    });
  }
});

describe('senders and intra-candle check', () => {
  it('dry-run writes the message; Telegram sender posts JSON and never needs the vault', async () => {
    const d = mkdtempSync(path.join(tmpdir(), 'snd-'));
    expect((await new DryRunSender(d, () => 5).send('سلام', { key: 'a' })).ok).toBe(true);
    expect(readFileSync(path.join(d, 'telegram-dryrun.jsonl'), 'utf8')).toContain('"text":"سلام"');
    let body: any = null, url = '';
    const s = new TelegramSender('TKN', '99', (async (u: string, i: any) => { url = u; body = JSON.parse(i.body); return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 7 } }) }; }) as any);
    expect(await s.send('x')).toEqual({ ok: true, messageId: 7 });
    expect(url).toBe('https://api.telegram.org/botTKN/sendMessage'); expect(body).toMatchObject({ chat_id: '99', text: 'x' });
    expect(makeSender({}, d).mode).toBe('dry_run');
    expect(() => makeSender({ ALERTS_MODE: 'telegram' }, d)).toThrow();
    expect(makeSender({ ALERTS_MODE: 'telegram', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1' }, d).mode).toBe('telegram');
  });
  it('intrabar: latest price entering a strong node saved at the last close → one event keyed to the current 15m bar', () => {
    const st = initialAssetState(), asOf = Date.UTC(2026, 11, 10, 12, 0);
    st.lastNodes = { barTs: asOf - 900_000, asOf, close: 92_000, atr: 200, profile: null, ctx: { trend1h: 1, trend4h: 1, adx1h: 20, atrRatio: 1 },
      nodes: [Z(92_480, 92_910, 72), Z(92_950, 93_100, 45), Z(91_900, 92_100, 80)] };
    const ev = intrabarEvents('BTCUSDT', 92_500, asOf + 4 * 60_000, st, cfg);
    expect(ev.length).toBe(1); expect(ev[0]).toMatchObject({ type: 'node_reach_live', dir: 1, barTs: asOf });
    expect(intrabarEvents('BTCUSDT', 92_000, asOf + 60_000, st, cfg)).toEqual([]);           // close already inside 91 900–92 100
    expect(intrabarEvents('BTCUSDT', 93_000, asOf + 60_000, st, cfg)).toEqual([]);           // weak node (45)
    expect(intrabarEvents('BTCUSDT', 92_500, asOf + 16 * 60_000, st, cfg)).toEqual([]);      // nodes are stale (next bar closed)
    expect(bannedHits(formatAlert(ev[0]))).toEqual([]);
  });
});

describe('import guard', () => {
  it('alert path never imports scoring, signal building, trade sim/manager or the old live engine', () => {
    const dirs = [path.join(ROOT, 'src/alert')], extra = ['src/node/alerts-runner.ts', 'src/node/alerts-io.ts', 'src/node/alerts-app.ts', 'src/node/alerts-report.ts', 'src/node/nodes-snapshot.ts', 'scripts/alerts.ts', 'scripts/alerts-api.ts', 'scripts/journal-cli.ts'];
    const fl = [...dirs.flatMap((d) => readdirSync(d).map((f) => path.join(d, f))), ...extra.map((f) => path.join(ROOT, f))];
    for (const f of fl) {
      const src = readFileSync(f, 'utf8');
      expect(src, f).not.toMatch(/from '\.\.\/core\/(score|score-weights|signal-build|sim|manager|live|metrics|engine)\.js'|from '\.\/(paper|gate|backtest)\.js'/);
      expect(src, f).not.toMatch(/from '\.\.\/\.\.\/src\/core\/(score|signal-build|sim|manager|live)\.js'/);
    }
  });
});
