/**
 * Global guards and owner monitoring (DECISIONS.md A26, A27, A29) — NODE wrapper. The logic lives in src/alert/guards-core.ts
 * (runtime-agnostic, also used by the Cloudflare Worker, A33); this file only adds the file-backed dry-run log for monitorNotify.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { AppStore } from '../alert/store.js';
import { monitorNotify as coreNotify, type MonitorOpts, type MonitorResult } from '../alert/guards-core.js';
export * from '../alert/guards-core.js';
export async function monitorNotify(db: AppStore, cls: string, detail: string, now: number, o: MonitorOpts = {}): Promise<MonitorResult> {
  const f = o.dryRunLog;
  return coreNotify(db, cls, detail, now, f && !o.writeLog ? { ...o, writeLog: (line) => { mkdirSync(path.dirname(f), { recursive: true }); appendFileSync(f, line + '\n'); } } : o);
}
