#!/usr/bin/env node
/**
 * A real, npm-free stand-in for `npm` used by ensure-installed-pin.test.ts.
 *
 * Invoked exactly as the production code invokes real npm:
 *   npm install --no-fund --no-audit <spec>
 * with `cwd` set to the (temp) integrations directory. It writes a fake
 * package into node_modules/<pkg>/ at the requested version and a matching
 * node_modules/.bin/<binName> shim, so `isUsableInstall`/`readInstalledVersion`
 * in integration-manager.ts see a real, on-disk install — without ever
 * touching the real npm registry.
 *
 * Controlled by <cwd>/../fake-npm-control.json (written by the test, read fresh on every invocation):
 *   log  — if set, the exact spec installed is appended here (one
 *                   per line), so a test can assert whether npm was called
 *                   at all, and with what spec.
 *   fail — if true, exits non-zero without writing anything, so the
 *                   test can exercise the "update failed" path.
 *   hang — a file path: the process writes its pid there, then keeps writing into node_modules until it is killed
 *                   (an install that is still running when the gateway stops).
 */
import { writeFileSync, mkdirSync, appendFileSync, chmodSync, readFileSync } from 'node:fs';
import { writeFakePackage } from './file-list.mjs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const spec = args[0] === 'ci' ? 'ci' : args[args.length - 1];

// The gateway starts npm with a scrubbed environment, so the test steers this fixture through a file next to the
// integrations dir instead: { "log": "<path>", "fail": true }.
let control = {};
for (const up of ['..', '../..', '../../..']) {
  try { control = JSON.parse(readFileSync(join(process.cwd(), up, 'fake-npm-control.json'), 'utf8')); break; } catch { /* look higher */ }
}

if (control.log) {
  appendFileSync(control.log, `${spec}\n`);
}

if (control.fail === true) {
  process.stderr.write('fake-npm: simulated registry/network failure\n');
  process.exit(1);
}

if (typeof control.hang === 'string') {
  mkdirSync(join(process.cwd(), 'node_modules'), { recursive: true });
  setInterval(() => { try { writeFileSync(join(process.cwd(), 'node_modules', 'still-writing'), String(Date.now())); } catch { /* folder removed */ } }, 20);
  writeFileSync(control.hang, String(process.pid));
  await new Promise(() => {});
}

function writePackage(root, pkg, version) { writeFakePackage(root, pkg, version); }

// `npm ci`: install exactly what the package-lock.json in the working directory lists, and write npm's own record of it.
if (args[0] === 'ci') {
  const lock = JSON.parse(readFileSync(join(process.cwd(), 'package-lock.json'), 'utf8'));
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path) continue;
    writePackage(process.cwd(), path.replace(/^node_modules\//, ''), entry.version);
  }
  writeFileSync(join(process.cwd(), 'node_modules', '.package-lock.json'), JSON.stringify({ packages: Object.fromEntries(Object.entries(lock.packages).filter(([k]) => k)) }));
  process.exit(0);
}

// "pkg@version" / "@scope/pkg@version" / bare "pkg" / "@scope/pkg" — mirror
// how npm itself splits a spec, i.e. the LAST "@" that isn't the leading
// scope marker.
let pkg = spec;
let version = '0.0.1';
const atIdx = spec.lastIndexOf('@');
if (atIdx > 0) {
  pkg = spec.slice(0, atIdx);
  version = spec.slice(atIdx + 1);
}

const cwd = process.cwd(); // the integrations dir — real npm installs are also cwd-relative
const pkgDir = join(cwd, 'node_modules', ...pkg.split('/'));
const binDir = join(cwd, 'node_modules', '.bin');
mkdirSync(pkgDir, { recursive: true });
mkdirSync(binDir, { recursive: true });

const binName = pkg.split('/').pop();
writeFileSync(join(pkgDir, 'index.js'), '// fake-npm fixture package entry\n');
writeFileSync(
  join(pkgDir, 'package.json'),
  JSON.stringify({ name: pkg, version, bin: { [binName]: 'index.js' }, main: 'index.js' }, null, 2),
);
const shimPath = join(binDir, binName);
writeFileSync(shimPath, '#!/usr/bin/env node\n// fake-npm fixture bin shim\n');
try { chmodSync(shimPath, 0o755); } catch { /* best-effort on platforms that ignore it */ }

process.exit(0);
