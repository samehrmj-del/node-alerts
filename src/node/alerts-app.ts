/** Mini-app data export (A7): candles + current nodes + alert history (7 d) → web/alerts-app/data.{json,js}. NODE-ONLY.
 *  A13: NO journal data in this static file — the mini app loads the journal only from the API (src/alert/api.ts) with verified initData. */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { files, readJsonl, type AlertsState } from './alerts-runner.js';
import { MS } from '../core/time.js';

export interface AppDataOpts { dir: string; cfg: any; state: AlertsState; out: string; now?: number; bars?: number; apiBase?: string | null }
export function buildAppData(o: AppDataOpts) {
  const F = files(o.dir), now = o.now ?? Date.now(), bars = o.bars ?? 288;
  const assets = (o.cfg.alerts.assets as string[]).map((a) => {
    const c = existsSync(F.store(a)) ? JSON.parse(readFileSync(F.store(a), 'utf8')).slice(-bars) : [];
    const ln = o.state.assets[a]?.lastNodes ?? null;
    return { asset: a, candles: c.map((k: any) => [k.ts / 1000, k.o, k.h, k.l, k.c]), nodes: ln?.nodes ?? [], profile: ln?.profile ?? null,
      asOf: ln?.asOf ?? null, close: ln?.close ?? null, ctx: ln?.ctx ?? null };
  });
  const alerts = readJsonl(F.alerts).filter((r) => r.kind === 'event' && (r.status === 'sent' || r.status === 'dry_run') && r.asOf >= now - 7 * MS.day)
    .map((r) => ({ asset: r.asset, type: r.type, dir: r.dir, asOf: r.asOf, barOpen: r.barOpen, price: r.event?.close, zone: r.event?.zone ? [r.event.zone.low, r.event.zone.high] : null, message: r.message }))
    .reverse();
  return { generatedAt: now, disclaimer: o.cfg.alerts.disclaimer, assets, alerts, apiBase: o.apiBase ?? null };
}
export function writeAppData(o: AppDataOpts) {
  const d = buildAppData(o); mkdirSync(o.out, { recursive: true });
  writeFileSync(path.join(o.out, 'data.json'), JSON.stringify(d));
  writeFileSync(path.join(o.out, 'data.js'), `window.APP_DATA=${JSON.stringify(d)};\n`);
  return d;
}
