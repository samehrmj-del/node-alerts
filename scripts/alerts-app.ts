// `npm run alerts:app` — regenerate web/alerts-app/data.{json,js} from the current alert state/logs (no network).
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { loadConfig, ROOT } from '../src/node/config.js';
import { files } from '../src/node/alerts-runner.js';
import { writeAppData } from '../src/node/alerts-app.js';
const cfg: any = loadConfig(), dir = process.env.ALERTS_DIR ?? path.join(ROOT, 'data', 'alerts');
const state = existsSync(files(dir).state) ? JSON.parse(readFileSync(files(dir).state, 'utf8')) : { v: 1, assets: {}, liveSent: [], retry: [] };
const d = writeAppData({ dir, cfg, state, out: path.join(ROOT, 'web', 'alerts-app'), apiBase: process.env.ALERTS_API_BASE ?? null });
console.log(JSON.stringify({ assets: d.assets.map((a: any) => [a.asset, a.candles.length, a.nodes.length]), alerts: d.alerts.length, apiBase: d.apiBase }));
