// alert v0.2 changes (DECISIONS.md A9–A14): official 2027 news calendar, «گره مجاور» wording, /nodes, run metrics in the report,
// Telegram initData verification + per-user journal isolation, journal stats without win rate (bootstrap CI).
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { formatAlert, bannedHits, DISCLAIMER, adjacentLine } from '../src/alert/format.js';
import { adjacentOf, type AlertEvent, type ZoneInfo } from '../src/alert/engine.js';
import { handleCommand, formatNodes, type NodesSnapshot } from '../src/alert/commands.js';
import { journalStats, bootstrapMeanCI, journalBannedHits, type JournalTrade } from '../src/alert/journal.js';
import { MemoryJournal } from '../src/alert/journal-store.js';
import { SqliteJournal } from '../src/node/journal-db.js';
import { verifyInitData, signInitData, dataCheckString } from '../src/alert/webapp-auth.js';
import { handleApi } from '../src/alert/api.js';
import { buildMetrics, buildReport, buildRangeReport } from '../src/node/alerts-report.js';
import { nodesSnapshotFromCandles } from '../src/node/nodes-snapshot.js';
import { buildAppData } from '../src/node/alerts-app.js';
import { files } from '../src/node/alerts-runner.js';
import { openDb, getCandles } from '../src/node/db.js';
import { aggregate } from '../src/core/aggregate.js';
import { buildCtx } from '../src/core/context.js';
import { computeNodesAt } from '../src/core/nodes.js';
import { windowsEndingAt } from '../src/alert/engine.js';
import { loadConfig, ROOT } from '../src/node/config.js';

const cfg: any = loadConfig();
const Q = 15 * 60_000;
const Z = (low: number, high: number, strength = 72): ZoneInfo => ({ low, high, strength, touches: 3, origin1h: true, sources: ['hvn'], parts: { volume: 20, touches: 18.75, origin_1h: 20, fresh: 15 } });
const T0 = Date.UTC(2026, 11, 10, 11, 0);
const ev = (extra: Partial<AlertEvent> = {}): AlertEvent => ({ key: 'k', asset: 'BTCUSDT', type: 'node_reach', dir: 1, barTs: T0, asOf: T0 + Q, close: 92_700, atr: 210,
  zone: Z(92_480, 92_910), metrics: {}, profile: { poc: 91_850, vah: 92_900, val: 90_700 }, ctx: { trend1h: 1, trend4h: -1, adx1h: 24, atrRatio: 1 }, nextNode: Z(94_100, 94_450, 64), ...extra });

describe('A9 official news calendar 2027', () => {
  const off = JSON.parse(readFileSync(path.join(ROOT, 'data/news/official-schedules.json'), 'utf8'));
  const cal = JSON.parse(readFileSync(path.join(ROOT, 'data/news/usd-high-impact.json'), 'utf8'));
  it('every 2027 CPI/PPI/NFP/FOMC event comes from the official page with source URL and UTC retrieval time; none missing', () => {
    const n = (k: string) => off.events.filter((e: any) => e.kind === k && e.date_et.startsWith('2027')).length;
    expect([n('CPI'), n('PPI'), n('NFP'), n('FOMC')]).toEqual([12, 12, 12, 8]);
    expect(off.missing).toEqual([]);
    for (const e of off.events) {
      expect(e.source_url).toMatch(/^https:\/\/www\.(bls\.gov\/schedule\/news_release\/(cpi|ppi|empsit)\.htm|federalreserve\.gov\/monetarypolicy\/fomccalendars\.htm)$/);
      expect(e.retrieved_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    }
    const c27 = cal.events.filter((e: any) => e.date_et.startsWith('2027'));
    expect(c27.length).toBe(12 * 3 + 8 * 2);                                    // FOMC statement + press conference
    for (const e of c27) { expect(e.source_url).toBeTruthy(); expect(e.retrieved_at).toBeTruthy(); }
    const cpiJan = cal.events.find((e: any) => e.kind === 'CPI' && e.date_et === '2027-01-13');
    expect(cpiJan.ts).toBe(Date.UTC(2027, 0, 13, 13, 30));                        // 08:30 EST = 13:30 UTC
    expect(cal.events.find((e: any) => e.kind === 'NFP' && e.date_et === '2027-07-02').ts).toBe(Date.UTC(2027, 6, 2, 12, 30));   // EDT
  });
});

describe('A10 «گره مجاور» (neutral adjacent nodes)', () => {
  it('lists the nearest node above and below, never «گره بعدی»', () => {
    const e = ev({ adjacent: adjacentOf([Z(92_480, 92_910), Z(94_100, 94_450, 64), Z(91_000, 91_300, 55), Z(90_000, 90_200, 80)], 92_700, Z(92_480, 92_910)) });
    const m = formatAlert(e);
    expect(m).toContain('گره مجاور: بالا ۹۴٬۱۰۰ – ۹۴٬۴۵۰ $ (قدرت ۶۴) | پایین ۹۱٬۰۰۰ – ۹۱٬۳۰۰ $ (قدرت ۵۵)');
    expect(m).not.toContain('گره بعدی'); expect(bannedHits(m)).toEqual([]); expect(m.split('\n').at(-1)).toBe(DISCLAIMER);
    expect(adjacentLine(ev({ adjacent: { above: null, below: null } }))).toBeNull();
  });
  it('events logged before A10 (nextNode only) are placed by position', () => {
    expect(adjacentLine(ev())).toBe('گره مجاور: بالا ۹۴٬۱۰۰ – ۹۴٬۴۵۰ $ (قدرت ۶۴) | پایین —');
    expect(adjacentLine(ev({ nextNode: Z(90_000, 90_200, 80) }))).toBe('گره مجاور: بالا — | پایین ۹۰٬۰۰۰ – ۹۰٬۲۰۰ $ (قدرت ۸۰)');
  });
  it('guard rejects directional wording', () => {
    expect(bannedHits('گره بعدی بالا: ۹۴٬۱۰۰').length).toBeGreaterThan(0);
    expect(bannedHits('در جهت حرکت').length).toBeGreaterThan(0);
  });
});

describe('A12 /nodes', () => {
  const snap: NodesSnapshot = { asset: 'BTCUSDT', barTs: T0, asOf: T0 + Q, close: 92_000, atr: 200, profile: { poc: 91_500, vah: 93_000, val: 90_000 },
    nodes: [Z(92_300, 92_500, 70), Z(95_000, 95_300, 45), Z(99_000, 99_400, 60), Z(101_000, 101_200, 50), Z(91_000, 91_200, 66), Z(80_000, 80_500, 41), Z(91_900, 92_100, 58)] };
  it('nearest nodes above/below regardless of distance (> 4×ATR included), POC/VAH/VAL, disclaimer last, no banned text', async () => {
    const t = await handleCommand('/nodes btc', { userId: '1', now: 0, journal: new MemoryJournal(), nodes: () => snap });
    expect(t).toContain('۹۵٬۰۰۰ – ۹۵٬۳۰۰');                                      // 15×ATR away
    expect(t).toContain('۸۰٬۰۰۰ – ۸۰٬۵۰۰');                                      // 57×ATR away
    expect(t).not.toContain('۱۰۱٬۰۰۰');                                          // only 3 per side
    expect(t).toContain('قیمت داخل گره: ۹۱٬۹۰۰ – ۹۲٬۱۰۰');
    expect(t).toContain('POC: ۹۱٬۵۰۰ | VAH: ۹۳٬۰۰۰ | VAL: ۹۰٬۰۰۰');
    expect(t.split('\n').at(-1)).toBe(DISCLAIMER); expect(bannedHits(t)).toEqual([]);
    const both = await handleCommand('/nodes', { userId: '1', now: 0, journal: new MemoryJournal(), nodes: (a) => a === 'BTCUSDT' ? snap : null });
    expect(both.split(DISCLAIMER).length).toBe(3);
    expect(await handleCommand('/nodes DOGE', { userId: '1', now: 0, journal: new MemoryJournal(), nodes: () => snap })).toContain('خطا');
  });
  it('real data: snapshot = all nodes ≥ min_strength, a superset of the alert engine nodes (≤ 4×ATR); alert thresholds unchanged', () => {
    expect([cfg.alerts.strong_node_min, cfg.alerts.breakout_node_min, cfg.nodes.max_distance_atr, cfg.nodes.min_strength, cfg.alerts.cooldown_bars, cfg.alerts.daily_cap, cfg.alerts.max_alert_age_min])
      .toEqual([60, 40, 4, 40, 8, 10, 30]);
    const db = openDb(cfg.data.db_path), c15 = getCandles(db, 'BTCUSDT', '15m', Date.UTC(2025, 10, 1), Date.UTC(2026, 0, 16)); db.close();
    const s = nodesSnapshotFromCandles('BTCUSDT', c15, cfg)!;
    const wm = c15.at(-1)!.ts + Q, c1h = aggregate(c15, '15m', '1h', wm), c4h = aggregate(c1h, '1h', '4h', wm);
    const w = windowsEndingAt(c15, c15.length - 1, c1h, c4h, cfg.alerts.windows), ctx = buildCtx('BTCUSDT', w.c15, w.c1h, w.c4h, cfg.indicators, cfg.veto_detail.atr_regime_len);
    const kept = computeNodesAt(w.c15, w.c15.length - 1, ctx.atr15, w.c1h, cfg.nodes, cfg.node_detail).nodes;
    for (const k of kept) expect(s.nodes.some((z) => Math.abs(z.low - k.low) < 1e-6 && Math.abs(z.high - k.high) < 1e-6)).toBe(true);
    expect(s.nodes.length).toBeGreaterThanOrEqual(kept.length);
    expect(s.nodes.every((z) => z.strength >= 40)).toBe(true);
    const t = formatNodes(s); expect(bannedHits(t)).toEqual([]); expect(t.split('\n').at(-1)).toBe(DISCLAIMER);
  });
});

describe('A14 run metrics', () => {
  it('coverage, latency median/worst, duplicates, failed sends, runs total/failed, outages', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'met-')), F = files(d), S = Date.UTC(2026, 11, 11, 0, 0);
    mkdirSync(path.dirname(F.store('BTCUSDT')), { recursive: true });
    const bars = (skip: number[]) => Array.from({ length: 16 }, (_, k) => k).filter((k) => !skip.includes(k)).map((k) => ({ ts: S + k * Q, o: 1, h: 1, l: 1, c: 1, v: 1 }));
    writeFileSync(F.store('BTCUSDT'), JSON.stringify(bars([])));
    writeFileSync(F.store('PAXGUSDT'), JSON.stringify(bars([5, 6])));
    writeFileSync(F.state, JSON.stringify({ v: 1, assets: { BTCUSDT: { lastTs: S + 15 * Q }, PAXGUSDT: { lastTs: S + 15 * Q } }, liveSent: [], retry: [] }));
    const R: any[] = [];
    for (let k = 1; k <= 16; k++) {
      const at = S + k * Q + 120_000;
      R.push({ kind: 'run_start', runId: at, at });
      if (k !== 7) R.push({ kind: 'run_finish', runId: at, at: at + 1000, errors: k === 9 ? 1 : 0, newBars: { BTCUSDT: 1, PAXGUSDT: 1 } });
    }
    R.push({ kind: 'run_skipped_locked', runId: S + 3 * Q, at: S + 3 * Q });
    writeFileSync(F.runs, R.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const A = [
      { kind: 'event', key: 'a', runId: S + 2 * Q + 120_000, status: 'dry_run', latencyMs: 121_000, asOf: S + 2 * Q },
      { kind: 'event', key: 'b', runId: S + 3 * Q + 120_000, status: 'dry_run', latencyMs: 125_000, asOf: S + 3 * Q },
      { kind: 'event', key: 'b', runId: S + 4 * Q + 120_000, status: 'dry_run', latencyMs: 400_000, asOf: S + 3 * Q },
      { kind: 'event', key: 'c', runId: S + 5 * Q + 120_000, status: 'send_failed', latencyMs: null, asOf: S + 5 * Q },
      { kind: 'event_retry', key: 'c', runId: S + 6 * Q + 120_000, status: 'dry_run', latencyMs: 1_020_000, asOf: S + 5 * Q },
      { kind: 'event', key: 'd', runId: S + 6 * Q + 120_000, status: 'suppressed_stale', latencyMs: null, asOf: S + 1 * Q },
    ];
    writeFileSync(F.alerts, A.map((r) => JSON.stringify(r)).join('\n') + '\n');
    writeFileSync(F.errors, [{ at: S + 9 * Q, runId: S + 9 * Q + 120_000, kind: 'source_outage', source: 'binance', asset: 'PAXGUSDT', error: 'HTTP 503' },
      { at: S + 9 * Q, runId: S + 9 * Q + 120_000, kind: 'nobitex_unavailable', source: 'nobitex' }, { runId: S + 10 * Q, at: S + 10 * Q, kind: 'source_gap', source: 'binance', asset: 'PAXGUSDT' }]
      .map((r) => JSON.stringify(r)).join('\n') + '\n');
    const m = buildMetrics(d, S, S + 17 * Q, { now: S + 20 * Q });
    expect(m.runs).toEqual({ total: 16, finished: 15, failed: 1, inProgress: 0, withErrors: 1, skippedLocked: 1 });
    const btc = m.coverage.find((c) => c.asset === 'BTCUSDT')!, px = m.coverage.find((c) => c.asset === 'PAXGUSDT')!;
    expect([btc.processed, btc.expected, btc.pct]).toEqual([16, 16, 1]);
    expect([px.processed, px.expected]).toEqual([14, 16]); expect(px.pct).toBeCloseTo(0.875, 10);
    expect(px.missing).toEqual([{ fromOpen: S + 5 * Q, toOpen: S + 6 * Q, bars: 2 }]); expect(px.sourceGaps).toBe(1);
    expect(m.latency).toEqual({ n: 4, medianMs: (125_000 + 400_000) / 2, worstMs: 1_020_000, worstKey: 'c' });
    expect(m.duplicates).toEqual({ emittedKeysGt1: 1, extraEmissions: 1, deliveredKeysGt1: 1 });
    expect(m.failedSends).toBe(1); expect(m.retriesDelivered).toBe(1);
    expect(m.outages).toEqual({ total: 1, bySource: { 'binance:PAXGUSDT': 1 }, nobitexUnavailable: 1, sourceGapErrors: 1 });
    expect(buildMetrics(d, S, S + 17 * Q, { now: S + 7 * Q + 200_000 }).runs.inProgress).toBe(1);   // a fresh run without finish is not "failed"
    const md = buildRangeReport(d, S, S + 17 * Q, { now: S + 20 * Q });
    expect(md).toContain('87.50٪ (14/16)'); expect(md).toContain('16 / 15 / 1 / 0'); expect(md.trim().split('\n').at(-1)).toBe(DISCLAIMER);
    expect(buildReport(d, '2026-12-11')).toContain('## معیارهای اجرای آزمایشی');
  });
});

describe('A13 Telegram initData verification + per-user journal isolation', () => {
  const TOKEN = '123456:TEST-token-not-real', now = Date.UTC(2026, 11, 11, 1, 0), auth = String(Math.floor(now / 1000) - 60);
  const fields = (id: number, a = auth) => ({ auth_date: a, query_id: 'AAH', user: JSON.stringify({ id, first_name: 'X', username: 'u' + id }) });
  it('valid signature (cross-checked with node:crypto) accepted; tampered, wrong token, expired, future, missing rejected', async () => {
    const init = await signInitData(fields(111), TOKEN), p = new URLSearchParams(init);
    const secret = createHmac('sha256', 'WebAppData').update(TOKEN).digest();
    expect(p.get('hash')).toBe(createHmac('sha256', secret).update(dataCheckString(p)).digest('hex'));
    const ok = await verifyInitData(init, TOKEN, now);
    expect(ok.ok && ok.data.userId).toBe('111');
    const tampered = init.replace(encodeURIComponent('"id":111'), encodeURIComponent('"id":222'));
    expect(tampered).not.toBe(init);
    expect(await verifyInitData(tampered, TOKEN, now)).toEqual({ ok: false, reason: 'bad_hash' });
    expect(await verifyInitData(init, '999:other', now)).toEqual({ ok: false, reason: 'bad_hash' });
    expect(await verifyInitData(init, TOKEN, now + 2 * 3_600_000)).toEqual({ ok: false, reason: 'expired' });
    expect(await verifyInitData(await signInitData(fields(111, String(Math.floor(now / 1000) + 600)), TOKEN), TOKEN, now)).toEqual({ ok: false, reason: 'future' });
    expect(await verifyInitData('', TOKEN, now)).toEqual({ ok: false, reason: 'missing' });
    expect(await verifyInitData('auth_date=1&user=%7B%7D', TOKEN, now)).toEqual({ ok: false, reason: 'no_hash' });
    expect(await verifyInitData(await signInitData({ auth_date: auth }, TOKEN), TOKEN, now)).toEqual({ ok: false, reason: 'no_user' });
  });
  it('API: user A only ever sees A rows; B only B; unauthenticated → 401; no parameter can pick another user', async () => {
    const j = new SqliteJournal(':memory:');
    const t = (u: string, o: Partial<JournalTrade>): JournalTrade => ({ userId: u, symbol: 'BTCUSDT', side: 'long', entry: 100, exit: 110, size: 1, fees: 0.2, sl: 95, reason: 'r-' + u, openedAt: 1, closedAt: 2, ...o });
    j.add(t('111', {})); j.add(t('111', { exit: 97, closedAt: 3 })); j.add(t('222', { exit: 130, size: 5, closedAt: 4 }));
    const deps = { botToken: TOKEN, journal: j, now: () => now };
    const A = await signInitData(fields(111), TOKEN), B = await signInitData(fields(222), TOKEN);
    const ra = await handleApi({ method: 'GET', path: '/api/journal?user=222', headers: { Authorization: 'tma ' + A } }, deps) as any;
    expect(ra.status).toBe(200); expect(ra.body.userId).toBe('111'); expect(ra.body.n).toBe(2);
    expect(ra.body.recent.every((r: any) => r.reason === 'r-111')).toBe(true);
    const rb = await handleApi({ method: 'GET', path: '/api/journal', headers: { 'x-telegram-init-data': B } }, deps) as any;
    expect(rb.body.userId).toBe('222'); expect(rb.body.n).toBe(1); expect(JSON.stringify(rb.body)).not.toContain('r-111');
    for (const h of [{}, { Authorization: 'tma ' + A.replace(/hash=[0-9a-f]+/, 'hash=' + '0'.repeat(64)) }, { Authorization: 'Bearer ' + A }])
      expect((await handleApi({ method: 'GET', path: '/api/journal', headers: h }, deps)).status).toBe(401);
    expect((await handleApi({ method: 'POST', path: '/api/journal', headers: { Authorization: 'tma ' + A } }, deps)).status).toBe(405);
    expect(JSON.stringify(ra.body)).not.toMatch(/win/i);
    j.close();
  });
  it('mini app: static data has no journal; the page loads the journal only from the API with initData and never shows a win rate', () => {
    const d = buildAppData({ dir: mkdtempSync(path.join(tmpdir(), 'app-')), cfg, state: { v: 1, assets: {}, liveSent: [], retry: [] }, out: '/tmp/x' });
    expect('journal' in d).toBe(false);
    const html = readFileSync(path.join(ROOT, 'web/alerts-app/index.html'), 'utf8');
    expect(html).not.toContain('D.journal');
    expect(html).toContain("'/api/journal'"); expect(html).toContain("Authorization: 'tma ' + INIT");
    expect(journalBannedHits(html)).toEqual([]);
  });
});

describe('A11 journal stats: no win rate; expectancy with 95% bootstrap CI', () => {
  const mk = (rs: number[]) => rs.map((r, k): JournalTrade => ({ userId: 'u', symbol: 'BTCUSDT', side: 'long', entry: 100, exit: 100 + r * 10 + 0.1, size: 1, fees: 0.1, sl: 90, reason: '', openedAt: k, closedAt: k + 1 }));
  it('bootstrap CI is deterministic, brackets the mean, null for n < 2', () => {
    const xs = [1.9, -0.9, -1.04, 2.5, -1, 0.3, -1, 1.2];
    const a = bootstrapMeanCI(xs)!, b = bootstrapMeanCI(xs)!, m = xs.reduce((p, q) => p + q, 0) / xs.length;
    expect(a).toEqual(b); expect(a.lo).toBeLessThan(m); expect(a.hi).toBeGreaterThan(m); expect(a.n).toBe(8);
    expect(bootstrapMeanCI([1])).toBeNull();
    const s = journalStats(mk(xs));
    expect(s.expectancyR!).toBeCloseTo(m, 9); expect(s.ciR!.lo).toBeLessThan(s.expectancyR!); expect(s.perTrade.map((t) => +t.r!.toFixed(6))).toEqual(xs);
  });
  it('/stats shows per-trade R, expectancy R and $ with CI and n, cumulative R, max DD after costs, the <30 caveat — and no win rate', async () => {
    const j = new MemoryJournal(); for (const t of mk([1.9, -0.9, -1.04, 2.5, -1])) j.add(t);
    const s = await handleCommand('/stats', { userId: 'u', now: 0, journal: j });
    for (const k of ['R هر معامله', 'امید (R):', 'امید ($):', 'بازه ۹۵٪', 'n=۵', 'R تجمعی', 'بیشترین افت بعد از هزینه', 'کمتر از ۳۰ معامله']) expect(s).toContain(k);
    expect(journalBannedHits(s)).toEqual([]);
    expect(s).toContain('+۱٫۹۰R، −۰٫۹۰R، −۱٫۰۴R، +۲٫۵۰R، −۱٫۰۰R');
    for (const bad of ['win rate 60%', 'Winrate', 'نرخ موفقیت', 'وین‌ریت', 'درصد برد ۵۵٪', 'معاملات برنده: ۳', 'برد/باخت', 'hit rate']) expect(journalBannedHits(bad).length, bad).toBeGreaterThan(0);
    const one = new MemoryJournal(); one.add(mk([1])[0]);
    expect(await handleCommand('/stats', { userId: 'u', now: 0, journal: one })).toContain('n<۲');
  });
  it('a user reason containing such words is not blocked in /journal (only our own text is guarded)', async () => {
    const j = new MemoryJournal(); j.add({ ...mk([1])[0], reason: 'two wins in a row' });
    expect(await handleCommand('/journal', { userId: 'u', now: 0, journal: j })).toContain('two wins in a row');
  });
});
