// `npm run secrets:scan`            → working tree + full git history (all refs) + commit metadata; exit 1 on any content/path finding
// `npm run secrets:scan -- --staged` → staged files only (used by the pre-commit hook, scripts/git-hooks/pre-commit)
// Values are never printed: first 4 chars + length only (DECISIONS.md A20). Commit-metadata identities are reported, not failed.
import { scanWorktree, scanStaged, scanHistory, summarize } from '../src/node/secrets-scan.js';
import { ROOT } from '../src/node/config.js';
const staged = process.argv.includes('--staged');
const fs = staged ? scanStaged(ROOT) : [...scanWorktree(ROOT), ...scanHistory(ROOT)];
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
// .secrets-baseline.json: history findings that cannot be removed without rewriting history (forbidden) → 'known', not blocking
const bl = path.join(ROOT, '.secrets-baseline.json'), known: any[] = existsSync(bl) ? JSON.parse(readFileSync(bl, 'utf8')).known : [];
const isKnown = (f: any) => known.some((k) => k.where === f.where && k.rule === f.rule && k.path === f.path && k.masked === f.masked && (f.commit ?? '').startsWith(k.commit));
const blocking = fs.filter((f) => f.where !== 'metadata' && !isKnown(f));
for (const l of summarize(fs.filter((f) => !isKnown(f)))) console.log(l);
for (const l of summarize(fs.filter(isKnown))) console.log('known(baseline)\t' + l);
console.log(`${staged ? 'staged' : 'worktree+history'}: ${fs.length} finding(s), ${fs.filter(isKnown).length} known (baseline), ${blocking.length} blocking`);
process.exit(blocking.length ? 1 : 0);
