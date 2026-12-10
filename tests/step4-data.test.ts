import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { newsFromJson } from '../src/core/news.js';
import { newsBlocked } from '../src/core/veto.js';
import { kucoinRange } from '../src/core/sources/kucoin.js';
import { openDb, getCandles } from '../src/node/db.js';
import { load15 } from '../src/node/bt-data.js';
const cfg: any = loadConfig();
const NJ = JSON.parse(readFileSync(path.join(ROOT, 'data/news/usd-high-impact.json'), 'utf8'));

describe('news calendar (spec §7)', () => {
  it('has CPI, PPI, NFP, FOMC and Fed-chair press conferences for the whole backtest period', () => {
    const kinds = new Set(NJ.events.map((e: any) => e.kind)); for (const k of ['CPI', 'PPI', 'NFP', 'FOMC', 'FED_CHAIR']) expect(kinds.has(k)).toBe(true);
    for (const y of [2021, 2022, 2023, 2024, 2025, 2026]) {
      const ev = NJ.events.filter((e: any) => new Date(e.ts).getUTCFullYear() === y);
      expect(ev.filter((e: any) => e.kind === 'NFP').length).toBeGreaterThanOrEqual(11);
      expect(ev.filter((e: any) => e.kind === 'FOMC').length).toBe(8);
    }
  });
  it('ET → UTC respects DST: CPI 08:30 ET = 12:30 UTC in summer, 13:30 UTC in winter; FOMC 14:00 ET', () => {
    const f = (d: string, k: string) => NJ.events.find((e: any) => e.date_et === d && e.kind === k).ts;
    expect(f('2024-03-12', 'CPI')).toBe(Date.UTC(2024, 2, 12, 12, 30));     // EDT (after 2024-03-10)
    expect(f('2024-02-13', 'CPI')).toBe(Date.UTC(2024, 1, 13, 13, 30));     // EST
    expect(f('2024-11-07', 'FOMC')).toBe(Date.UTC(2024, 10, 7, 19, 0));     // EST
    expect(f('2025-12-10', 'FED_CHAIR')).toBe(Date.UTC(2025, 11, 10, 19, 30));
  });
  it('is wired into the veto: every event title matches the high-impact keywords; window −30/+15 min', () => {
    const ev = newsFromJson(NJ);
    for (const e of ev) expect(newsBlocked(e.ts, [e], cfg)).toBe(true);
    const e = ev.find((x) => x.title.startsWith('NFP'))!;
    expect(newsBlocked(e.ts - 30 * 60_000, [e], cfg)).toBe(true); expect(newsBlocked(e.ts - 31 * 60_000, [e], cfg)).toBe(false);
    expect(newsBlocked(e.ts + 15 * 60_000, [e], cfg)).toBe(true); expect(newsBlocked(e.ts + 16 * 60_000, [e], cfg)).toBe(false);
  });
});

describe('data for the backtest', () => {
  it('Binance 15m built from the 1m archive equals the DB 15m (API) on the overlap', () => {
    const a = load15('binance', 'BTCUSDT', cfg), db = openDb(cfg.data.db_path);
    const from = Date.UTC(2025, 5, 1), to = Date.UTC(2025, 5, 15), ref = getCandles(db, 'BTCUSDT', '15m', from, to); db.close();
    const m = new Map(a.map((k) => [k.ts, k])); expect(ref.length).toBe(14 * 96 + 1);
    for (const k of ref) { const x = m.get(k.ts)!; expect([x.o, x.h, x.l, x.c]).toEqual([k.o, k.h, k.l, k.c]); expect(x.v).toBeCloseTo(k.v, 6); }
  });
  it('KuCoin pagination: endAt is exclusive, so each request asks for end + 1 bar (no bar lost between pages)', async () => {
    const step = 60_000, bars = new Map<number, any>(); for (let t = 0; t < 4000; t++) bars.set(t * step, t);
    const fetchMock = vi.fn(async (url: string) => { const u = new URL(url); const s = +u.searchParams.get('startAt')! * 1000, e = +u.searchParams.get('endAt')! * 1000;
      const rows = [...bars.keys()].filter((t) => t >= s && t < e).sort((a, b) => b - a).slice(0, 1500).map((t) => [String(t / 1000), '1', '1', '1', '1', '1', '1']);
      return { ok: true, status: 200, json: async () => ({ code: '200000', data: rows }) } as any; });
    vi.stubGlobal('fetch', fetchMock);
    const out = await kucoinRange({ base_url: 'https://x', max_bars: 1500, min_interval_ms: 0 }, { timeout_ms: 1000, max_retries: 0, backoff_base_ms: 1, backoff_max_ms: 1, min_interval_ms: 0 }, 'PAXGUSDT', '1m', 0, 3999 * step, 1e15);
    vi.unstubAllGlobals();
    expect(out.length).toBe(4000);
  });
});
