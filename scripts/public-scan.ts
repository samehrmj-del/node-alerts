// `npm run public:scan -- <repo-dir>` (default: this repo) — A25 personal-data scan for the public repo: secrets, emails (any
// non-noreply author/committer email blocks), Iranian phone numbers, env/log/database/journal paths, and personal tokens listed in
// PERSONAL_SCAN_FILE (kept OUTSIDE the repo). Exit 1 on any finding. Values are masked.
import path from 'node:path';
import { scanPublicRepo, readTokenFile, summarize } from '../src/node/secrets-scan.js';
import { ROOT } from '../src/node/config.js';
const dir = path.resolve(process.argv[2] ?? ROOT), toks = readTokenFile(process.env.PERSONAL_SCAN_FILE);
const fs = scanPublicRepo(dir, toks);
for (const l of summarize(fs)) console.log(l);
console.log(`public scan ${dir}: ${fs.length} finding(s); personal tokens checked: ${toks.length}${toks.length ? '' : ' (PERSONAL_SCAN_FILE not set)'}`);
process.exit(fs.length ? 1 : 0);
