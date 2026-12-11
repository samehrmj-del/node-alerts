/**
 * Architecture C runner tick (DECISIONS.md A33, A34) — NODE-ONLY, runs inside GitHub Actions (private repo, workflow_dispatch from the
 * Cloudflare Worker cron). It computes MARKET events only (the unchanged runAlerts engine with a CollectSender: nothing is sent from
 * here) and POSTs them to the Worker's /ingest endpoint, HMAC-signed (INGEST_HMAC_SECRET from env). It never holds a user id, chat id,
 * setting or bot token: `runnerEnvGuard` refuses to start when such variables are present, and the payload is checked by
 * `assertNoUserData` before it leaves. Undelivered payloads stay in an outbox file (part of the cached state) and are re-POSTed by the
 * next run; the Worker is idempotent by run id / event key. Every tick appends a `gha_tick` record (duration, billed minutes) to runs.jsonl.
 */
import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import type { NewsEvent } from '../core/veto.js';
import { runAlerts, files, readJsonl, type AlertFetchers, type RunSummary } from './alerts-runner.js';
import { CollectSender } from '../alert/sender.js';
import { FANOUT_STATUSES } from './fanout.js';
import { nodesSnapshotFromCandles, marketContextFromCandles } from './nodes-snapshot.js';
import { premiumPct, tomanUnitCheck } from '../alert/nobitex.js';
import { assertNoUserData, billedMinutes, runBilledMs, type IngestPayload, type IngestEvent, type CandleRow, type IngestContext, CANDLES_MAX } from '../alert/ingest-payload.js';
import { signedHeaders } from '../alert/ingest-auth.js';
import type { FetchLike } from '../alert/nobitex.js';

/** Env names that must never exist on the runner side (user data / bot credentials live only in the Worker). */
export const FORBIDDEN_RUNNER_ENV = ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'OWNER_CHAT_ID', 'OWNER_USER_ID', 'TELEGRAM_WEBHOOK_SECRET', 'GH_DISPATCH_TOKEN', 'OWNER_CLAIM_SHA256'];
export function runnerEnvGuard(env: Record<string, string | undefined>): { url: string; secret: string } {
  const bad = FORBIDDEN_RUNNER_ENV.filter((k) => env[k] !== undefined && env[k] !== '');
  if (bad.length) throw new Error(`runner refuses to start: user-side variables present in the runner env (${bad.join(', ')}) — they belong only in the Worker`);
  const url = (env.INGEST_URL ?? '').trim(), secret = env.INGEST_HMAC_SECRET ?? '';
  if (!/^https?:\/\/[^\s]+\/ingest$/.test(url)) throw new Error('INGEST_URL must be the Worker /ingest URL');
  if (secret.length < 32) throw new Error('INGEST_HMAC_SECRET missing or shorter than 32 chars');
  return { url, secret };
}

export interface GhaOpts {
  dir: string; cfg: any; news: NewsEvent[]; now: number; fetchers: AlertFetchers; clock?: () => number;
  ingest: { url: string; secret: string; fetch: FetchLike; timeoutMs?: number };
  gh?: { runId?: string | null; runAttempt?: string | null; jobStartedMs?: number | null };
  /** include /nodes snapshots in the payload (default true) */ nodes?: boolean;
}
export interface GhaSummary { run: RunSummary; events: number; posted: number; pendingOutbox: number; durationMs: number; jobElapsedMs: number | null; billedMinutes: number }
const OUTBOX_MAX_AGE_MS = 6 * 3_600_000;
export const outboxFile = (dir: string) => path.join(dir, 'ingest-outbox.jsonl');

async function post(o: GhaOpts['ingest'], body: string, now: number): Promise<{ ok: boolean; status: number }> {
  try {
    const res = await o.fetch(o.url, { method: 'POST', headers: await signedHeaders(o.secret, body, now), body, signal: AbortSignal.timeout(o.timeoutMs ?? 15_000) });
    return { ok: res.ok, status: res.status };
  } catch { return { ok: false, status: 0 }; }
}

export async function runGhaTick(o: GhaOpts): Promise<GhaSummary> {
  const clock = o.clock ?? Date.now, t0 = clock(), F = files(o.dir);
  const sender = new CollectSender();
  const run = await runAlerts({ dir: o.dir, cfg: o.cfg, news: o.news, now: o.now, fetchers: o.fetchers, sender, clock });
  const rows = readJsonl(F.alerts).filter((r) => r.kind === 'event' && r.runId === run.runId && FANOUT_STATUSES.has(r.status) && r.event);
  const events: IngestEvent[] = rows.map((r) => ({ key: r.key, asOf: r.asOf, status: r.status, message: r.message ?? null, ev: r.event }));
  const state = existsSync(F.state) ? JSON.parse(readFileSync(F.state, 'utf8')) : { assets: {} };
  const lastTs: Record<string, number | null> = {};
  for (const a of o.cfg.alerts.assets as string[]) lastTs[a] = state.assets?.[a]?.lastTs ?? null;
  let nodes: IngestPayload['nodes'], candles: IngestPayload['candles'], context: IngestContext | undefined;
  if (o.nodes !== false) {
    nodes = {}; candles = {}; context = { assets: {}, nobitex: null, news: [] };
    for (const a of o.cfg.alerts.assets as string[]) {
      try { const f = F.store(a); const c = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : [];
        nodes[a] = c.length ? nodesSnapshotFromCandles(a, c, o.cfg) : null;
        candles[a] = c.slice(-CANDLES_MAX).map((k: any) => [k.ts, k.o, k.h, k.l, k.c] as CandleRow);           // A43: mini-app chart
        try { context.assets[a] = c.length ? marketContextFromCandles(a, c, o.cfg) as any : null; } catch { context.assets[a] = null; }   // A45
      } catch { nodes[a] = null; }
    }
    // A45 dashboard: Nobitex rate + BTC premium (same A36 unit guard as the alert text) and the next high-impact USD news (display only)
    try {
      const q = await o.fetchers.nobitex(), btc = nodes.BTCUSDT?.close ?? 0;
      if (q.ok) { const u = tomanUnitCheck(q.btcIrt, q.usdtIrt, btc);
        context.nobitex = { usdtIrt: q.usdtIrt, btcIrt: u.ok ? q.btcIrt : null, premiumPct: u.ok ? premiumPct(q.btcIrt, btc, q.usdtIrt) : null, unitOk: u.ok, at: q.at }; }
    } catch { /* never block the tick on Nobitex */ }
    const kw: string[] = o.cfg.veto_detail?.news_impact_keywords ?? [];
    context.news = o.news.filter((n) => n.ts > o.now && n.ts - o.now <= 14 * 86_400_000 && n.impact.toLowerCase() === 'high' && kw.some((k) => n.title.toLowerCase().includes(k.toLowerCase())))
      .slice(0, 5).map((n) => ({ ts: n.ts, title: n.title.slice(0, 120), confirmed: n.confirmed !== false }));
  }
  const finishedAt = clock(), jobElapsedMs = o.gh?.jobStartedMs ? finishedAt - o.gh.jobStartedMs : null;
  const payload: IngestPayload = { v: 1, events, nodes, candles, ...(context ? { context } : {}), run: {
    runId: run.runId, ghRunId: o.gh?.runId ?? null, ghRunAttempt: o.gh?.runAttempt ? Number(o.gh.runAttempt) : null,
    startedAt: t0, finishedAt, durationMs: finishedAt - t0, jobElapsedMs, status: run.status === 'ok' ? 'ok' : 'skipped_locked',
    newBars: run.newBars, lastBar: run.lastBar, lastTs, events: events.length, errors: run.errors, warnings: run.warnings, nobitex: run.nobitex } };
  assertNoUserData(payload);
  // outbox: older undelivered payloads first, then this one; delivered ones are removed
  const ob = outboxFile(o.dir), queue = [...readJsonl(ob).filter((p: IngestPayload) => finishedAt - p.run.finishedAt < OUTBOX_MAX_AGE_MS && p.run.runId !== run.runId), payload];
  const left: IngestPayload[] = []; let posted = 0;
  for (const p of queue) { if (left.length) { left.push(p); continue; } const r = await post(o.ingest, JSON.stringify(p), clock()); if (r.ok) posted++; else left.push(p); }
  mkdirSync(path.dirname(ob), { recursive: true }); writeFileSync(ob + '.tmp', left.map((p) => JSON.stringify(p) + '\n').join('')); renameSync(ob + '.tmp', ob);
  const durationMs = clock() - t0, billed = billedMinutes(runBilledMs({ durationMs, jobElapsedMs: o.gh?.jobStartedMs ? clock() - o.gh.jobStartedMs : null }));
  appendFileSync(F.runs, JSON.stringify({ kind: 'gha_tick', runId: run.runId, at: clock(), durationMs, jobElapsedMs, events: events.length, posted, pendingOutbox: left.length, billedMinutes: billed, ghRunId: o.gh?.runId ?? null }) + '\n');
  // the cached state must stay small and fast to read: keep 7 days of event rows (dedupe keys of older bars cannot recur — the engine state
  // only moves forward) and 30 days of run/error logs
  pruneJsonl(F.alerts, finishedAt - 7 * 86_400_000, (r) => r.asOf ?? r.at ?? r.runId);
  pruneJsonl(F.runs, finishedAt - 30 * 86_400_000, (r) => r.at ?? r.runId); pruneJsonl(F.errors, finishedAt - 30 * 86_400_000, (r) => r.at);
  return { run, events: events.length, posted, pendingOutbox: left.length, durationMs, jobElapsedMs, billedMinutes: billed };
}

export function pruneJsonl(f: string, keepFrom: number, ts: (r: any) => number | undefined): number {
  if (!existsSync(f)) return 0;
  const lines = readFileSync(f, 'utf8').split('\n').filter(Boolean), keep = lines.filter((l) => { try { const t = ts(JSON.parse(l)); return !(typeof t === 'number' && t < keepFrom); } catch { return false; } });
  if (keep.length === lines.length) return 0;
  writeFileSync(f + '.tmp', keep.map((l) => l + '\n').join('')); renameSync(f + '.tmp', f); return lines.length - keep.length;
}
