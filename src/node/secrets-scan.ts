/** Secret / personal-data scanner (DECISIONS.md A20). NODE-ONLY, no dependencies (gitleaks is not installable offline here).
 *  Modes: working tree (tracked + untracked-not-ignored), staged index (pre-commit hook), full history (every blob reachable from
 *  every ref, attributed to the oldest commit that contains it, plus author/committer metadata).
 *  Findings never carry the value: only its first 4 characters + length (`mask`).
 *  A line containing `secrets-scan:allow` is skipped (use only for documented, non-secret examples). */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export interface Rule { id: string; re: RegExp; group?: number }
/** Patterns are built from pieces so this file never matches itself. */
export const RULES: Rule[] = [
  { id: 'telegram_bot_token', re: /(?<![\d])\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g },
  { id: 'github_token', re: new RegExp('\\b(?:gh[pousr]_[A-Za-z0-9]{36}|github' + '_pat_[A-Za-z0-9_]{22,})\\b', 'g') },
  { id: 'cloudflare_token', re: /(?:cloudflare|\bCF_[A-Z_]*|CLOUDFLARE_[A-Z_]*)[^\n]{0,40}?[=:'"\s]([A-Za-z0-9_-]{37,40})(?![A-Za-z0-9_-])/gi, group: 1 },
  { id: 'private_key', re: new RegExp('-----BEGIN [A-Z ]*PRIVATE' + ' KEY-----', 'g') },
  { id: 'generic_secret', re: /(?:api[_-]?key|secret|token|passw(?:or)?d|bearer)["']?\s*[:=]\s*["']([A-Za-z0-9_\-/+=.]{24,})["']/gi, group: 1 },
  { id: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g },
  { id: 'phone_ir', re: /(?<![\d.])(?:(?:\+98|0098)[\s-]?9\d{2}[\s-]?\d{3}[\s-]?\d{4}|09\d{9})(?!\d)/g },
];
/** Emails that are not personal data (protocol/example addresses). */
const EMAIL_OK = [/@example\.(com|org|net)$/i, /^noreply@/i, /^[^@]+@users\.noreply\.github\.com$/i, /@(test|invalid|localhost)$/i];
/** Paths that must never be committed: env files, logs, journal databases/exports, alert logs. */
export const PATH_RULES: { id: string; re: RegExp }[] = [
  { id: 'env_file', re: /(^|\/)\.env(\.|$)(?!.*\.example$)|(^|\/)[^/]*\.env$/ },
  { id: 'log_file', re: /\.log$|(^|\/)logs?\// },
  { id: 'database_file', re: /\.(sqlite3?|db)(-wal|-shm|-journal)?$/ },
  { id: 'journal_export', re: /(^|\/)(data\/)?journal[^/]*\.(csv|json|jsonl|xlsx)$|(^|\/)journal-export/ },
  { id: 'alert_log', re: /(^|\/)data\/alerts\/.*\.jsonl$/ },
];
export const mask = (v: string) => `${v.slice(0, 4)}…(${v.length})`;
export interface Finding { rule: string; path: string; line?: number; masked: string; commit?: string; where: 'worktree' | 'staged' | 'history' | 'metadata' }

export function scanText(text: string, p: string): Omit<Finding, 'where'>[] {
  const out: Omit<Finding, 'where'>[] = [];
  const lines = text.split('\n');
  lines.forEach((ln, i) => {
    if (ln.includes('secrets-scan:allow') || ln.length > 20_000) return;
    for (const r of RULES) {
      r.re.lastIndex = 0;
      for (const m of ln.matchAll(r.re)) {
        const v = r.group ? m[r.group] : m[0];
        if (!v) continue;
        if (r.id === 'email' && EMAIL_OK.some((x) => x.test(v))) continue;
        out.push({ rule: r.id, path: p, line: i + 1, masked: mask(v) });
      }
    }
  });
  return out;
}
export const scanPath = (p: string) => PATH_RULES.filter((r) => r.re.test(p)).map((r) => ({ rule: r.id, path: p, masked: '(path)' }));
const isBinary = (b: Buffer) => b.subarray(0, 8000).includes(0);
const git = (cwd: string, args: string[], max = 512 * 1024 * 1024) => execFileSync('git', args, { cwd, maxBuffer: max });

export function scanWorktree(cwd: string): Finding[] {
  const list = git(cwd, ['ls-files', '-co', '--exclude-standard', '-z']).toString().split('\0').filter(Boolean);
  const out: Finding[] = [];
  for (const p of list) {
    out.push(...scanPath(p).map((f) => ({ ...f, where: 'worktree' as const })));
    const f = path.join(cwd, p);
    if (!existsSync(f) || statSync(f).size > 20 * 1024 * 1024) continue;
    const b = readFileSync(f); if (isBinary(b)) continue;
    out.push(...scanText(b.toString('utf8'), p).map((x) => ({ ...x, where: 'worktree' as const })));
  }
  return out;
}
export function scanStaged(cwd: string): Finding[] {
  const list = git(cwd, ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']).toString().split('\0').filter(Boolean);
  const out: Finding[] = [];
  for (const p of list) {
    out.push(...scanPath(p).map((f) => ({ ...f, where: 'staged' as const })));
    const b = git(cwd, ['show', `:${p}`]); if (isBinary(b)) continue;
    out.push(...scanText(b.toString('utf8'), p).map((x) => ({ ...x, where: 'staged' as const })));
  }
  return out;
}
/** Every blob reachable from every ref; each attributed to the OLDEST commit that contains it at that path. */
export function scanHistory(cwd: string): Finding[] {
  const commits = git(cwd, ['rev-list', '--all', '--reverse']).toString().trim().split('\n').filter(Boolean);
  const seen = new Map<string, { path: string; commit: string }>(), pathHits = new Map<string, string>();
  for (const c of commits) {
    for (const row of git(cwd, ['ls-tree', '-r', '-z', c]).toString().split('\0').filter(Boolean)) {
      const [meta, p] = row.split('\t'), [, type, sha] = meta.split(' ');
      if (type !== 'blob') continue;
      if (!pathHits.has(p)) pathHits.set(p, c);
      if (!seen.has(sha)) seen.set(sha, { path: p, commit: c });
    }
  }
  const out: Finding[] = [];
  for (const [p, c] of pathHits) out.push(...scanPath(p).map((f) => ({ ...f, commit: c, where: 'history' as const })));
  for (const [sha, { path: p, commit }] of seen) {
    const size = Number(git(cwd, ['cat-file', '-s', sha]).toString().trim());
    if (size > 20 * 1024 * 1024) continue;
    const b = git(cwd, ['cat-file', 'blob', sha]); if (isBinary(b)) continue;
    out.push(...scanText(b.toString('utf8'), p).map((x) => ({ ...x, commit, where: 'history' as const })));
  }
  // commit metadata (author/committer identity, messages)
  const log = git(cwd, ['log', '--all', '--format=%H%x00%ae%x00%ce%x00%B%x01']).toString().split('\x01').filter((s) => s.trim());
  for (const rec of log) {
    const [h, ae, ce, body] = rec.trim().split('\0');
    for (const [label, v] of [['author_email', ae], ['committer_email', ce]] as const)
      if (v && !EMAIL_OK.some((x) => x.test(v))) out.push({ rule: label, path: '(commit metadata)', masked: mask(v), commit: h, where: 'metadata' });
    out.push(...scanText(body ?? '', '(commit message)').map((x) => ({ ...x, commit: h, where: 'metadata' as const })));
  }
  return out;
}
/** Group identical (rule, path, masked) findings so the report stays short. */
export function summarize(fs: Finding[]): string[] {
  const g = new Map<string, { f: Finding; n: number; commits: Set<string> }>();
  for (const f of fs) { const k = `${f.where}|${f.rule}|${f.path}|${f.masked}`; const e = g.get(k) ?? { f, n: 0, commits: new Set() }; e.n++; if (f.commit) e.commits.add(f.commit.slice(0, 7)); g.set(k, e); }
  return [...g.values()].map(({ f, n, commits }) => `${f.where}\t${f.rule}\t${f.path}${f.line ? ':' + f.line : ''}\t${f.masked}\t×${n}${commits.size ? '\tcommits ' + [...commits].slice(0, 5).join(',') + (commits.size > 5 ? `,…(+${commits.size - 5})` : '') : ''}`);
}

/** A25: personal-data scan for the PUBLIC repo. Everything `scanWorktree` + `scanHistory` find is blocking there — including any
 *  author/committer email that is not a noreply placeholder — plus a case-insensitive search for personal tokens (names, handles,
 *  address words, ids) read from a file OUTSIDE the repo (one token per line), so the list itself is never published.
 *  Findings carry only masked values. */
export function scanPublicRepo(cwd: string, personalTokens: string[] = []): Finding[] {
  const out = [...scanWorktree(cwd), ...scanHistory(cwd)];
  const toks = personalTokens.map((t) => t.trim()).filter((t) => t.length >= 3);
  if (toks.length) {
    const hit = (text: string, p: string, where: Finding['where'], commit?: string) => {
      const low = text.toLowerCase();
      for (const t of toks) if (low.includes(t.toLowerCase())) out.push({ rule: 'personal_token', path: p, masked: mask(t), where, commit });
    };
    for (const p of git(cwd, ['ls-files', '-co', '--exclude-standard', '-z']).toString().split('\0').filter(Boolean)) {
      hit(p, p, 'worktree');
      const f = path.join(cwd, p); if (!existsSync(f) || statSync(f).size > 20 * 1024 * 1024) continue;
      const b = readFileSync(f); if (!isBinary(b)) hit(b.toString('utf8'), p, 'worktree');
    }
    for (const c of git(cwd, ['rev-list', '--all']).toString().trim().split('\n').filter(Boolean))
      for (const row of git(cwd, ['ls-tree', '-r', '-z', c]).toString().split('\0').filter(Boolean)) {
        const [meta, p] = row.split('\t'), sha = meta.split(' ')[2]; hit(p, p, 'history', c);
        const b = git(cwd, ['cat-file', 'blob', sha]); if (!isBinary(b)) hit(b.toString('utf8'), p, 'history', c);
      }
    hit(git(cwd, ['log', '--all', '--format=%an%x00%ae%x00%cn%x00%ce%x00%B']).toString(), '(commit metadata)', 'metadata');
    hit(git(cwd, ['for-each-ref', '--format=%(taggername)%00%(taggeremail)%00%(contents)']).toString(), '(tag metadata)', 'metadata');
  }
  return out;
}
export const readTokenFile = (f: string | undefined): string[] => f && existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#')) : [];
