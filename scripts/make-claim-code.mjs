// A40 — one-time owner claim code. Usage (the hash goes straight into the Worker secret, the code only into a 0600 file OUTSIDE the repo):
//   node scripts/make-claim-code.mjs <code-file> | npx wrangler secret put OWNER_CLAIM_SHA256
// stdout: ONLY the lowercase hex SHA-256 of the code (one line). The code is written to <code-file> (created new, mode 0600; refuses an
// existing file or a path inside this repository). Then send `/claim <code>` to the bot in a PRIVATE chat and delete the file.
// Nothing else is printed or stored; errors go to stderr without the code.
import { randomBytes, createHash } from 'node:crypto';
import { writeFileSync, chmodSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const die = (m) => { process.stderr.write(`make-claim-code: ${m}\n`); process.exit(2); };
const arg = process.argv[2];
if (!arg || process.argv.length > 3) die('usage: node scripts/make-claim-code.mjs <code-file>   (file outside the repository; hash → stdout)');
const file = path.resolve(arg), dir = (() => { try { return realpathSync(path.dirname(file)); } catch { die('the directory of <code-file> does not exist'); } })();
const real = path.join(dir, path.basename(file)), rootReal = realpathSync(root);
if (real === rootReal || real.startsWith(rootReal + path.sep)) die('refusing to write the code inside the repository — choose a path outside it');
const code = randomBytes(24).toString('base64url');                       // 32 chars, 192 bits
try { writeFileSync(real, code + '\n', { flag: 'wx', mode: 0o600 }); chmodSync(real, 0o600); }
catch (e) { die(e && e.code === 'EEXIST' ? '<code-file> already exists (never reuse a code file)' : 'cannot write <code-file>'); }
process.stdout.write(createHash('sha256').update(code, 'utf8').digest('hex') + '\n');
