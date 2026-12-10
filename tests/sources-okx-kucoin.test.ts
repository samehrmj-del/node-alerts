import { describe, it, expect } from 'vitest';
import { parseOkxRows, okxInstId, OKX_BAR } from '../src/core/sources/okx.js';
import { parseKucoinRows, kucoinSymbol } from '../src/core/sources/kucoin.js';
import { sourceFor, OkxSource, KucoinSource } from '../src/core/sources/datasource.js';
import { loadConfig } from '../src/node/config.js';
const cfg: any = loadConfig();
const Q = 900_000, T = 1796912100000;
describe('OKX source', () => {
  it('maps [ts,o,h,l,c,vol(base),volCcy,volCcyQuote,confirm] → candle with BASE volume, ascending, closed only', () => {
    const rows = [[String(T + Q), '5', '6', '4', '5.5', '9', '99', '99', '0'], [String(T), '1', '2', '0.5', '1.5', '3', '4.5', '4.5', '1']];
    expect(parseOkxRows(rows, T + 2 * Q, '15m')).toEqual([{ ts: T, o: 1, h: 2, l: 0.5, c: 1.5, v: 3 }]);
    // confirm=1 but not yet elapsed → dropped
    expect(parseOkxRows([[String(T), '1', '2', '0.5', '1.5', '3', '4.5', '4.5', '1']], T + Q - 1, '15m')).toEqual([]);
  });
  it('symbols and bars', () => { expect(okxInstId('BTCUSDT')).toBe('BTC-USDT'); expect(okxInstId('PAXGUSDT')).toBe('PAXG-USDT'); expect(OKX_BAR['1h']).toBe('1H'); });
});
describe('KuCoin source', () => {
  it('maps [time(s), open, CLOSE, HIGH, LOW, volume(base), turnover] and drops the still-open bar', () => {
    const rows = [[String((T + Q) / 1000), '5', '5.5', '6', '4', '9', '1'], [String(T / 1000), '1', '1.5', '2', '0.5', '3', '4.5']];
    expect(parseKucoinRows(rows, T + 2 * Q - 1, '15m')).toEqual([{ ts: T, o: 1, h: 2, l: 0.5, c: 1.5, v: 3 }]);
  });
  it('symbols', () => { expect(kucoinSymbol('PAXGUSDT')).toBe('PAXG-USDT'); });
});
describe('DataSource factory', () => {
  it('okx / kucoin selectable by id', () => { expect(sourceFor(cfg.data, 'okx')).toBeInstanceOf(OkxSource); expect(sourceFor(cfg.data, 'kucoin')).toBeInstanceOf(KucoinSource); });
});
