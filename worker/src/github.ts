/**
 * workflow_dispatch from the Worker cron (DECISIONS.md A33, A35). The token (Worker secret GH_DISPATCH_TOKEN) is a FINE-GRAINED personal
 * access token limited to ONE repository with the single permission «Actions: Read and write» (docs/deploy-architecture-c.md). It is
 * never logged or echoed; only the HTTP status is kept.
 */
export type FetchFn = (url: string, init?: any) => Promise<{ ok: boolean; status: number; json(): Promise<any>; text?(): Promise<string> }>;
export interface DispatchCfg { token: string; owner: string; repo: string; workflow: string; ref: string }
const SAFE = /^[A-Za-z0-9_.-]{1,100}$/;
export function dispatchCfgFromEnv(env: Record<string, unknown>): DispatchCfg {
  const token = String(env.GH_DISPATCH_TOKEN ?? ''), owner = String(env.GH_OWNER ?? ''), repo = String(env.GH_REPO ?? ''),
    workflow = String(env.GH_WORKFLOW_FILE ?? 'alerts.yml'), ref = String(env.GH_REF ?? 'main');
  if (!token) throw new Error('GH_DISPATCH_TOKEN is not set');
  if (!SAFE.test(owner) || !SAFE.test(repo) || !SAFE.test(workflow) || !/^[A-Za-z0-9_./-]{1,200}$/.test(ref)) throw new Error('GH_OWNER / GH_REPO / GH_WORKFLOW_FILE / GH_REF invalid');
  return { token, owner, repo, workflow, ref };
}
export const dispatchUrl = (c: DispatchCfg) => `https://api.github.com/repos/${c.owner}/${c.repo}/actions/workflows/${c.workflow}/dispatches`;
/** POST …/dispatches {ref}. GitHub answers 204 No Content on success. */
export async function dispatchWorkflow(c: DispatchCfg, f: FetchFn): Promise<{ ok: boolean; status: number }> {
  try {
    const res = await f(dispatchUrl(c), { method: 'POST', headers: { authorization: `Bearer ${c.token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28',
      'user-agent': 'alert-worker', 'content-type': 'application/json' }, body: JSON.stringify({ ref: c.ref }) });
    return { ok: res.status === 204, status: res.status };
  } catch { return { ok: false, status: 0 }; }
}
