/** Spec §8 score weights; in backtest the cross-confirmation weight is overridden (decision B, 2026-12-10). */
export type ScoreWeights = { trend: number; node_strength: number; breakout: number; retest: number; volume: number; momentum: number; vol_regime: number; session: number; cross_confirm: number };
export function effectiveWeights(cfg: any, mode: 'live' | 'backtest'): ScoreWeights {
  const w: ScoreWeights = { ...cfg.score.weights };
  if (mode === 'backtest' && cfg.backtest?.cross_confirm_weight !== undefined) w.cross_confirm = cfg.backtest.cross_confirm_weight;
  return w;
}
/** Assets the backtest may run on: USD charts only (BTCUSDT + configured gold asset). */
export function backtestAssets(cfg: any): string[] {
  if (cfg.backtest?.charts !== 'usd_only') throw new Error('only backtest.charts=usd_only is supported');
  return ['BTCUSDT', cfg.data.gold_asset ?? 'PAXGUSDT'];
}
