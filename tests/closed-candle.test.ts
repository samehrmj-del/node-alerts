import { describe, it, expect } from 'vitest';
import { isClosed, lastClosedOpen, MS, iso } from '../src/core/time.js';
describe('closed-candle rule', () => {
  const t = Date.UTC(2026, 11, 10, 13, 7);
  it('15m candle opened 13:00 is still open at 13:07', () => { expect(isClosed(Date.UTC(2026, 11, 10, 13, 0), '15m', t)).toBe(false); });
  it('last closed 15m open is 12:45', () => { expect(iso(lastClosedOpen('15m', t))).toBe('2026-12-10T12:45Z'); });
  it('closes exactly at boundary', () => { expect(isClosed(0, '15m', 15 * MS.minute)).toBe(true); });
});
