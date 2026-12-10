import { describe, it, expect } from 'vitest';
import { detectGaps, classifyGap, metalExpectedClosed } from '../src/core/gaps.js';
import { MS } from '../src/core/time.js';
import { loadConfig } from '../src/node/config.js';
const Q = 15 * MS.minute;
const g = loadConfig().data.gaps;
describe('detectGaps', () => {
  it('no gaps on a complete series', () => { expect(detectGaps([0, Q, 2 * Q], Q, 0, 2 * Q)).toEqual([]); });
  it('finds interior, leading and trailing gaps', () => {
    const r = detectGaps([Q, 2 * Q, 5 * Q], Q, 0, 7 * Q);
    expect(r).toEqual([{ start: 0, end: 0, missing: 1 }, { start: 3 * Q, end: 4 * Q, missing: 2 }, { start: 6 * Q, end: 7 * Q, missing: 2 }]);
  });
  it('empty series = one full gap', () => { expect(detectGaps([], Q, 0, 3 * Q)).toEqual([{ start: 0, end: 3 * Q, missing: 4 }]); });
  it('ignores duplicates and out-of-range points', () => { expect(detectGaps([-Q, 0, 0, Q, 9 * Q], Q, 0, Q)).toEqual([]); });
});
describe('metal market-closed classification', () => {
  const sat = Date.UTC(2026, 11, 5, 12);          // Saturday
  const wed = Date.UTC(2026, 11, 9, 12);          // Wednesday midday
  it('weekend is expected closed', () => { expect(metalExpectedClosed(sat, g)).toBe(true); });
  it('weekday midday is open', () => { expect(metalExpectedClosed(wed, g)).toBe(false); });
  it('a weekend gap is expected for gold but a real gap for crypto', () => {
    const gap = { start: Date.UTC(2026, 11, 4, 21), end: Date.UTC(2026, 11, 6, 22), missing: 0 };
    expect(classifyGap(gap, Q, 'metal', g)).toBe('expected_market_closed');
    expect(classifyGap(gap, Q, 'crypto', g)).toBe('unexpected');
  });
  it('a weekday-midday gap in gold is unexpected', () => {
    expect(classifyGap({ start: wed, end: wed + Q, missing: 2 }, Q, 'metal', g)).toBe('unexpected');
  });
  it('listed holiday (Christmas) is expected', () => { expect(metalExpectedClosed(Date.UTC(2025, 11, 25, 12), g)).toBe(true); });
});
