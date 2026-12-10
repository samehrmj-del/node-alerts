import type { SeriesCfg, Tf } from './types.js';
import type { HttpCfg } from './http.js';
export interface DataCfg {
  db_path: string; gold_source?: 'paxg' | 'dukascopy' | 'twelvedata'; gold_asset?: string; backfill_months: number; base_tf: Tf; aggregate_tfs: Tf[];
  http: HttpCfg;
  series: SeriesCfg[];
  binance: { base_url: string; limit: number };
  okx?: { base_url: string; history_limit: number; recent_limit: number; min_interval_ms: number; alt_db_path?: string };
  kucoin?: { base_url: string; max_bars: number; min_interval_ms: number };
  nobitex: { base_url: string; udf_path: string; stats_path: string; max_bars_per_request: number; retention_days_15m: number;
    long_history_resolution: number; bar_offset_minutes: number; unit_ratio_tolerance: number; rial_per_toman: number; stats_check: { src: string; dst: string; symbol: string } };
  dukascopy: { base_url: string; price_scale: number; concurrency: number; user_agent: string };
  run: { time_budget_ms: number };
  gaps: { metal_weekend_close: { from_dow: number; from_hour: number; to_dow: number; to_hour: number };
    metal_daily_break: { from_hour: number; to_hour: number }; metal_holiday_dates: string[] };
}
export interface AppCfg { data: DataCfg; [k: string]: unknown }
