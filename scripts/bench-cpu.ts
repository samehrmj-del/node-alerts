// CPU time of one live tick vs the Workers Free cap (10 ms CPU / invocation).
// Tick = build context (15m/1h/4h indicators on the in-memory window) + stepEngine (nodes at bar i, setups A/B, levels, vetoes, score).
// "state warm" = nodes of bar i−1 come from persisted state (normal live path); "state cold" = they are recomputed (first tick / restart).
import { loadConfig } from '../src/node/config.js';
import { openDb, getCandles } from '../src/node/db.js';
import { buildCtx } from '../src/core/context.js';
import { stepEngine, initialState } from '../src/core/engine.js';
const cfg: any = loadConfig(); const db = openDb(cfg.data.db_path);
const ms = (f: () => void, n = 1) => { const t = process.cpuUsage(); for (let k = 0; k < n; k++) f(); const u = process.cpuUsage(t); return (u.user + u.system) / 1000 / n; };
for (const asset of ['BTCUSDT', 'PAXGUSDT']) {
  const c15a = getCandles(db, asset, '15m'), c1ha = getCandles(db, asset, '1h'), c4ha = getCandles(db, asset, '4h');
  const c15 = c15a.slice(-600), c1h = c1ha.slice(-250), c4h = c4ha.slice(-100);   // what a live tick holds in memory
  const tick = (cold: boolean) => {
    const ctx = buildCtx(asset, c15, c1h, c4h, cfg.indicators, cfg.veto_detail.atr_regime_len), i = c15.length - 1;
    const st = initialState();
    if (!cold) { st.prevNodesTs = c15[i - 1].ts; st.prevNodes = []; }      // pretend nodes of i−1 are in state
    return stepEngine(ctx, i, st, cfg, { mode: 'live' });
  };
  const first = ms(() => tick(true));
  for (let k = 0; k < 30; k++) tick(false);
  const warm = ms(() => tick(false), 100), cold = ms(() => tick(true), 100);
  const ctxOnly = ms(() => buildCtx(asset, c15, c1h, c4h, cfg.indicators, cfg.veto_detail.atr_regime_len), 100);
  console.log(`${asset}: first tick (JIT cold, state cold) ${first.toFixed(2)} ms | warm JIT: state warm ${warm.toFixed(2)} ms, state cold ${cold.toFixed(2)} ms | indicators only ${ctxOnly.toFixed(2)} ms`);
}
