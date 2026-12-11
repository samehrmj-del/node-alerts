/**
 * One multi-user delivery tick (DECISIONS.md A22, A26, A27, A29) — NODE-ONLY. Runs AFTER the unchanged runner tick, read-only on its
 * logs/state: stale-data guard → owner monitoring (separate lane) → fan-out (unless halted/stale) → user queue drain (alerts held while
 * halted/stale) → owner monitoring lane drain. Used by `npm run alerts:fanout` and by the drill (scripts/drill.ts).
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { AppStore } from '../alert/store.js';
import { files, readJsonl } from './alerts-runner.js';
import { fanout, eventsFromLog, type FanoutSummary } from './fanout.js';
import { drainQueue, type Transport, type DrainSummary } from './send-queue.js';
import { staleCheck, staleGuard, monitorNotify, drainMonitor, runFailures, latencyBreaches, STALE_MAX_BARS_DEFAULT, MON_LATENCY_MS_DEFAULT, type GuardResult, type StaleCheck, type MonitorResult, type MonitorOpts } from './guards.js';
import type { AlertEvent } from '../alert/engine.js';

export interface TickOpts {
  db: AppStore; dir: string; cfg: any; now: number; clock: () => number; sleep: (ms: number) => Promise<void>;
  transport: Transport; ownerChatId: string; excludeUserIds?: string[]; format: (ev: AlertEvent) => string;
  staleMaxBars?: number; latencyThresholdMs?: number; monitor?: MonitorOpts; maxRunMs?: number;
}
export interface TickSummary { stale: StaleCheck; guard: GuardResult; halted: boolean; fanout: FanoutSummary; drain: DrainSummary; monitor: Record<string, MonitorResult>; monitorSent: number }

export async function deliveryTick(o: TickOpts): Promise<TickSummary> {
  const F = files(o.dir), A = o.cfg.alerts, now = o.now;
  const state = existsSync(F.state) ? JSON.parse(readFileSync(F.state, 'utf8')) : null;
  const chk = staleCheck(state, A.assets, now, o.staleMaxBars ?? STALE_MAX_BARS_DEFAULT);
  const guard = await staleGuard(o.db, chk, now, o.excludeUserIds ?? []);
  const mon: Record<string, MonitorResult> = {};
  const lag = Object.entries(chk.lagBars).map(([a, l]) => `${a}: ${l === null ? 'بدون داده' : l + ' کندل'}`).join('، ');
  if (guard.event === 'pause') mon.stale_data = await monitorNotify(o.db, 'stale_data', `تأخیر داده: ${lag}. اعلان توقف برای ${guard.notices} کاربر در صف.`, now, o.monitor);
  if (guard.event === 'resume') mon.stale_recovered = await monitorNotify(o.db, 'stale_recovered', `داده به‌روز شد (${lag}). اعلان ادامه برای ${guard.notices} کاربر در صف.`, now, o.monitor);
  const rf = runFailures(readJsonl(F.runs), readJsonl(F.errors), now, A.lock_stale_min);
  if (rf) mon.run_failed = await monitorNotify(o.db, 'run_failed', rf, now, o.monitor);
  const alertRows = readJsonl(F.alerts), latFrom = Number((await o.db.flag('mon_lat_from')) ?? now - 30 * 60_000);
  const lb = await latencyBreaches(alertRows, o.db, latFrom, o.latencyThresholdMs ?? MON_LATENCY_MS_DEFAULT);
  await o.db.setFlag('mon_lat_from', String(now), now);
  if (lb) mon.latency_high = await monitorNotify(o.db, 'latency_high', lb, now, o.monitor);
  const halted = await o.db.halted();
  const fo = await fanout({ db: o.db, now, dailyCap: A.daily_cap, maxAgeMin: A.max_alert_age_min, events: eventsFromLog(alertRows), excludeUserIds: o.excludeUserIds, format: o.format, stale: chk.stale });
  const dr = await drainQueue({ db: o.db, transport: o.transport, clock: o.clock, sleep: o.sleep, holdAlerts: halted || chk.stale, maxRunMs: o.maxRunMs });
  const ms = o.monitor?.dryRunLog ? 0 : await drainMonitor(o.db, o.transport, o.ownerChatId, o.clock, o.sleep);
  return { stale: chk, guard, halted, fanout: fo, drain: dr, monitor: mon, monitorSent: ms };
}
export const monitorLogPath = (dir: string) => path.join(dir, 'monitor-dryrun.jsonl');
