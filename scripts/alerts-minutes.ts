// `npm run alerts:minutes [YYYY-MM]` (DECISIONS.md A34) — GitHub Actions minutes for a UTC month: billed minutes per run = ceil(duration/60 s),
// monthly sum and a linear projection vs the 2000-minute private quota (and the beta-criteria-v3 limit of 1700).
// Source, in order: the Worker's run log (ALERTS_WORKER_URL + INGEST_HMAC_SECRET in env; HMAC-signed GET /admin/runs), or
// `--file <runs.json|jsonl>` (an export of the D1 gha_runs table or the Worker response), or the local runner log (ALERTS_DIR/runs.jsonl, gha_tick records).
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from '../src/node/config.js';
import { minutesReport, minutesMd, monthOf, type MinutesRunRow } from '../src/alert/ingest-payload.js';
import { signBody, TS_HEADER, SIG_HEADER } from '../src/alert/ingest-auth.js';

const a = process.argv.slice(2), month = a.find((x) => /^\d{4}-\d{2}$/.test(x)) ?? monthOf(Date.now()), fi = a.indexOf('--file');
const norm = (r: any): MinutesRunRow => ({ runId: r.runId ?? r.run_id, finishedAt: Number(r.finishedAt ?? r.finished_at ?? r.at), durationMs: Number(r.durationMs ?? r.duration_ms),
  jobElapsedMs: r.jobElapsedMs ?? r.job_elapsed_ms ?? null });
let rows: MinutesRunRow[], src: string;
if (fi >= 0) {
  const t = readFileSync(a[fi + 1], 'utf8').trim(); src = a[fi + 1];
  const j = t.startsWith('[') || t.startsWith('{') ? JSON.parse(t) : t.split('\n').map((l) => JSON.parse(l));
  const arr = Array.isArray(j) ? (j[0]?.results ?? j) : (j.runs ?? j.results ?? []);
  rows = arr.filter((r: any) => r.kind === undefined || r.kind === 'gha_tick').map(norm);
} else if (process.env.ALERTS_WORKER_URL && process.env.INGEST_HMAC_SECRET) {
  const base = process.env.ALERTS_WORKER_URL.replace(/\/$/, ''), p = `/admin/runs?month=${month}`, now = Date.now();
  const res = await fetch(base + p, { headers: { [TS_HEADER]: String(now), [SIG_HEADER]: await signBody(process.env.INGEST_HMAC_SECRET, now, `GET ${p}`) } });
  if (!res.ok) throw new Error(`Worker /admin/runs: HTTP ${res.status}`);
  rows = ((await res.json()) as any).runs.map(norm); src = 'Worker D1 (gha_runs)';
} else {
  const f = path.join(process.env.ALERTS_DIR ?? path.join(ROOT, 'data', 'alerts'), 'runs.jsonl'); src = f;
  rows = existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === 'gha_tick').map(norm) : [];
}
console.log(minutesMd(minutesReport(rows, month, Date.now())) + `\n\nمنبع: ${src}`);
