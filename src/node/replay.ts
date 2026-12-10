// NODE-ONLY: drive the LIVE path (liveTick) minute by minute over history, with the state JSON-serialised and restored at
// every tick (as the Worker does with D1), and compare it with the backtest path.
import type { Loaded } from './backtest.js';
import { runBacktest } from './backtest.js';
import { liveTick, windowsAt, type AssetFeed } from '../core/live.js';
import type { NewsEvent } from '../core/veto.js';
import type { Trade } from '../core/sim.js';
import { MS } from '../core/time.js';

export function replayLive(L: Loaded[], cfg: any, from: number, to: number, news: NewsEvent[]) {
  const Q = 15 * MS.minute, start = from - 60 * Q; let state: string | null = null; const out: Trade[] = []; let ticks = 0, engineTicks = 0, maxStateBytes = 0;
  for (let m = start; m <= to + 14 * MS.minute; m += MS.minute) {
    const feeds: AssetFeed[] = [];
    for (const a of L) {
      const j = Math.round((m - a.m1.t0) / MS.minute), k1 = j >= 0 && j < a.m1.n && !Number.isNaN(a.m1.o[j]) ? [{ ts: m, o: a.m1.o[j], h: a.m1.h[j], l: a.m1.l[j], c: a.m1.c[j], v: 0 }] : [];
      const f: AssetFeed = { asset: a.spec.asset, cost: a.cost, m1: k1 }, closeTs = m + MS.minute;
      if (closeTs % Q === 0) { const i15 = a.idx.get(closeTs - Q); if (i15 !== undefined) { f.closed15 = windowsAt(a.ctx.c15, i15, a.ctx.c1h, a.ctx.c4h, cfg.live.windows); engineTicks++; } }
      feeds.push(f);
    }
    const r = liveTick(state, feeds, cfg, news, { mode: 'backtest', openSignals: m + MS.minute > from });
    state = r.stateJson; maxStateBytes = Math.max(maxStateBytes, state.length); ticks++; out.push(...r.closed);
  }
  out.push(...JSON.parse(state!).mgr.trades);
  return { trades: out.filter((t) => t.signalTs >= from), ticks, engineTicks, maxStateBytes };
}
export function compareParity(bt: Trade[], lv: Trade[]) {
  const A = new Map(bt.map((t) => [t.id, t])), B = new Map(lv.map((t) => [t.id, t]));
  const onlyBacktest = [...A.keys()].filter((k) => !B.has(k)), onlyLive = [...B.keys()].filter((k) => !A.has(k)), diffs: any[] = [];
  const near = (x: number, y: number) => Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(x));
  for (const [k, a] of A) { const b = B.get(k); if (!b) continue;
    const f: [string, any, any][] = [['entries', a.entries, b.entries], ['sl', a.sl0, b.sl0], ['tp', a.tp, b.tp], ['score', a.score, b.score]];
    if (a.exit !== 'END' && b.state === 'CLOSED') f.push(['exit', a.exit, b.exit], ['rNet', a.rNet, b.rNet], ['closedTs', a.closedTs, b.closedTs]);
    for (const [n, x, y] of f) { const ok = Array.isArray(x) ? x.every((v: number, q: number) => near(v, y[q])) : typeof x === 'number' ? near(x, y) : x === y; if (!ok) diffs.push({ id: k, field: n, backtest: x, live: y }); } }
  return { backtestSignals: bt.length, liveSignals: lv.length, onlyBacktest, onlyLive, diffs, identical: !onlyBacktest.length && !onlyLive.length && !diffs.length };
}
export function parityRun(L: Loaded[], cfg: any, from: number, to: number, news: NewsEvent[]) {
  const bt = runBacktest(L, cfg, { from, to, news }).trades.filter((t) => t.signalTs >= from);
  const lv = replayLive(L, cfg, from, to, news);
  return { ...compareParity(bt, lv.trades), minuteTicks: lv.ticks, engineTicks: lv.engineTicks, maxStateBytes: lv.maxStateBytes };
}
