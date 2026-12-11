/** Cloudflare Worker entry (architecture C, DECISIONS.md A33). Cron trigger every 30 minutes (wrangler.toml) + fetch routes. */
import { handleFetch, handleScheduled, type WorkerEnv, type Deps } from './app.js';
const deps = (): Deps => ({ fetch: (u, i) => fetch(u, i) as any, now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  log: (o) => console.log(JSON.stringify(o)) });
interface Ctx { waitUntil(p: Promise<unknown>): void }
export default {
  async fetch(req: Request, env: WorkerEnv, ctx: Ctx): Promise<Response> { return handleFetch(req, env, deps(), (p) => ctx.waitUntil(p)); },
  async scheduled(_ev: unknown, env: WorkerEnv, ctx: Ctx): Promise<void> { ctx.waitUntil(handleScheduled(env, deps()).then((s) => console.log(JSON.stringify({ cron: true, dispatch: s.dispatch, alarm: s.alarm })))); },
};
