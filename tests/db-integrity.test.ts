// Integration checks on the real backfilled DB (skips if not built yet).
import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { ROOT, loadConfig } from '../src/node/config.js';
import { openDb } from '../src/node/db.js';
import { tfMs, MS } from '../src/core/time.js';
const cfg = loadConfig(); const dbFile = path.join(ROOT, cfg.data.db_path);
describe.skipIf(!existsSync(dbFile))('stored data integrity', () => {
  const db = openDb(cfg.data.db_path); const now = Date.now();
  it('no stored candle is still open', () => {
    for (const tf of ['15m', '1h', '4h'] as const) {
      const r = db.prepare('SELECT COUNT(*) n FROM candles WHERE tf=? AND ts + ? > ?').get(tf, tfMs(tf), now) as any;
      expect(r.n, tf).toBe(0);
    }
  });
  it('OHLC sanity: l <= min(o,c) and h >= max(o,c), prices > 0', () => {
    const r = db.prepare('SELECT COUNT(*) n FROM candles WHERE l > MIN(o,c) OR h < MAX(o,c) OR l <= 0').get() as any;
    expect(r.n).toBe(0);
  });
  it('timestamps are on their tf grid (Nobitex HH:30 offset allowed)', () => {
    const off = cfg.data.nobitex.bar_offset_minutes * MS.minute;
    for (const tf of ['15m', '1h', '4h'] as const) {
      const r = db.prepare('SELECT COUNT(*) n FROM candles WHERE tf=? AND (ts % ?) NOT IN (0, ?)').get(tf, tfMs(tf), off) as any;
      expect(r.n, tf).toBe(0);
    }
  });
  it('BTCUSDT 1h equals aggregation of its 15m (spot check last 48h)', () => {
    const h = db.prepare("SELECT ts,o,h,l,c,v FROM candles WHERE asset='BTCUSDT' AND tf='1h' ORDER BY ts DESC LIMIT 48").all() as any[];
    for (const x of h) {
      const k = db.prepare("SELECT MIN(l) l, MAX(h) h, SUM(v) v, COUNT(*) n FROM candles WHERE asset='BTCUSDT' AND tf='15m' AND ts>=? AND ts<?").get(x.ts, x.ts + MS.hour) as any;
      expect(k.n).toBe(4); expect(k.h).toBe(x.h); expect(k.l).toBe(x.l); expect(k.v).toBeCloseTo(x.v, 6);
    }
  });
  it('Nobitex prices are in TOMAN (BTCIRT / USDTIRT ≈ BTCUSDT within 3%)', () => {
    const q = (a: string) => (db.prepare("SELECT c FROM candles WHERE asset=? AND tf='15m' ORDER BY ts DESC LIMIT 1").get(a) as any)?.c;
    const implied = q('BTCIRT') / q('USDTIRT'), usd = q('BTCUSDT');
    expect(Math.abs(implied / usd - 1)).toBeLessThan(0.03);
  });
});
