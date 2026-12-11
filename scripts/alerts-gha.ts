// Architecture C runner entry (DECISIONS.md A33/A34): bundled by `npm run build:runner` into dist/alerts-gha.mjs (committed) and run by
// .github/workflows/alerts.yml as `node dist/alerts-gha.mjs`. Env: INGEST_URL, INGEST_HMAC_SECRET (Actions secrets), ALERTS_DIR (cached
// state), ALERTS_ROOT (repo checkout, default cwd), JOB_STARTED_MS (first workflow step). No Telegram/user variables are allowed here.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { newsFromJson } from '../src/core/news.js';
import { binanceFetchers } from '../src/node/alerts-io.js';
import { runGhaTick, runnerEnvGuard } from '../src/node/gha-runner.js';

const env = process.env, ingest = runnerEnvGuard(env);
const root = env.ALERTS_ROOT ?? process.cwd(), dir = env.ALERTS_DIR ?? path.join(root, 'data', 'alerts');
const cfg: any = YAML.parse(readFileSync(path.join(root, 'config.yaml'), 'utf8'));
cfg.alerts.intrabar.enabled = false;                     // A31: no intrabar on Actions
const news = newsFromJson(JSON.parse(readFileSync(path.join(root, 'data/news/usd-high-impact.json'), 'utf8')));
const s = await runGhaTick({ dir, cfg, news, now: Date.now(), fetchers: binanceFetchers(cfg), ingest: { ...ingest, fetch: fetch as any },
  gh: { runId: env.GITHUB_RUN_ID ?? null, runAttempt: env.GITHUB_RUN_ATTEMPT ?? null, jobStartedMs: env.JOB_STARTED_MS ? Number(env.JOB_STARTED_MS) : null } });
console.log(JSON.stringify({ runId: s.run.runId, status: s.run.status, newBars: s.run.newBars, events: s.events, posted: s.posted, pendingOutbox: s.pendingOutbox,
  durationMs: s.durationMs, jobElapsedMs: s.jobElapsedMs, billedMinutes: s.billedMinutes, errors: s.run.errors, warnings: s.run.warnings }));
if (s.pendingOutbox > 0) process.exitCode = 2;           // visible in the Actions UI; the outbox is retried by the next run
