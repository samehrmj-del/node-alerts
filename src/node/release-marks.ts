/** Exact release instants used to split alert logs into before/after a code version (DECISIONS.md A17). NODE-ONLY.
 *  alert-v0.2 is an ANNOTATED tag → its instant is the TAGGER date (for a lightweight tag it would be the committer date of
 *  the tagged commit). Recorded here as a constant (git timestamps have 1 s resolution) and re-derivable at runtime from git;
 *  tests/v03.test.ts checks that both agree. */
import { execFileSync } from 'node:child_process';

export interface ReleaseMark { tag: string; utcMs: number; source: 'tagger_date' | 'commit_date'; commit: string }
/** alert-v0.2: tag object ef0093d…, tagged commit 062847cb…, tagger date 1796951997 s = 2026-12-11T01:19:57Z (04:49:57 Tehran). */
export const ALERT_V02: ReleaseMark = { tag: 'alert-v0.2', utcMs: 1_796_951_997_000, source: 'tagger_date', commit: '062847cb0729c8fd39b69b17b303d024df4ae742' };

/** Read a tag's instant from git: tagger date for an annotated tag, else committer date of the tagged commit. null if git/tag unavailable. */
export function tagInstantFromGit(tag: string, cwd: string): ReleaseMark | null {
  try {
    const out = execFileSync('git', ['for-each-ref', `refs/tags/${tag}`, '--format=%(objecttype) %(taggerdate:unix) %(*objectname) %(objectname)'], { cwd, encoding: 'utf8' }).trim();
    if (!out) return null;
    const [type, tagger, peeled, obj] = out.split(' ');
    if (type === 'tag') return { tag, utcMs: Number(tagger) * 1000, source: 'tagger_date', commit: peeled };
    const ct = execFileSync('git', ['log', '-1', '--format=%ct', obj], { cwd, encoding: 'utf8' }).trim();
    return { tag, utcMs: Number(ct) * 1000, source: 'commit_date', commit: obj };
  } catch { return null; }
}
/** Split point for reports: git when available and consistent, else the recorded constant. */
export function v02Split(cwd?: string): ReleaseMark {
  const g = cwd ? tagInstantFromGit(ALERT_V02.tag, cwd) : null;
  return g && g.utcMs === ALERT_V02.utcMs ? g : ALERT_V02;
}
