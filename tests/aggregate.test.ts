import { describe, it, expect } from 'vitest';
import { aggregate } from '../src/core/aggregate.js';
import { MS } from '../src/core/time.js';
import type { Candle } from '../src/core/types.js';
const Q = 15 * MS.minute;
const mk = (i: number, base = 0): Candle => ({ ts: base + i * Q, o: 100 + i, h: 110 + i, l: 90 + i, c: 105 + i, v: 1 + i });
describe('aggregate', () => {
  it('builds 1h OHLCV from four 15m candles', () => {
    const r = aggregate([0, 1, 2, 3].map((i) => mk(i)), '15m', '1h', MS.hour);
    expect(r).toEqual([{ ts: 0, o: 100, h: 113, l: 90, c: 108, v: 10 }]);
  });
  it('never emits a bucket that has not fully elapsed (open candle)', () => {
    const kids = [0, 1, 2, 3, 4, 5].map((i) => mk(i));
    const r = aggregate(kids, '15m', '1h', MS.hour + 2 * Q);   // second hour only half done
    expect(r.map((x) => x.ts)).toEqual([0]);
  });
  it('builds a bucket from available children when some are missing (session break)', () => {
    const r = aggregate([mk(0), mk(3)], '15m', '1h', MS.hour);
    expect(r[0]).toMatchObject({ o: 100, c: 108, h: 113, l: 90, v: 5 });
  });
  it('is order-independent', () => {
    const kids = [3, 1, 0, 2].map((i) => mk(i));
    expect(aggregate(kids, '15m', '1h', MS.hour)[0].o).toBe(100);
  });
  it('builds 4h from 1h and supports the Nobitex HH:30 offset', () => {
    const off = 30 * MS.minute;
    const hours: Candle[] = Array.from({ length: 8 }, (_, i) => ({ ts: off + i * MS.hour, o: i, h: i + 1, l: i - 1, c: i + 0.5, v: 1 }));
    const r = aggregate(hours, '1h', '4h', off + 8 * MS.hour, off);
    expect(r.map((x) => x.ts)).toEqual([off, off + 4 * MS.hour]);
    expect(r[1]).toMatchObject({ o: 4, c: 7.5, h: 8, l: 3, v: 4 });
  });
  it('rejects impossible aggregation', () => { expect(() => aggregate([], '1h', '15m', 0)).toThrow(); });
});
