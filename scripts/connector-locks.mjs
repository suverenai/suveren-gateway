#!/usr/bin/env node
/**
 * The shipped lockfile for the connectors (content/connector-locks/).
 *
 * A connector is an npm package with dependencies of its own. Pinning only the package ("1.6.0") left every
 * dependency below it to be resolved fresh at install time, with install scripts allowed to run. The gateway now
 * installs from ONE lockfile that ships with it: every package, its exact version and its integrity hash, written
 * here from the manifests' own pins (`npmPackage` + `npmVersion`).
 *
 *   node scripts/connector-locks.mjs           rewrite package.json and package-lock.json (needs the network)
 *   node scripts/connector-locks.mjs --check   fail if the lock no longer matches the manifests (no network)
 *
 * Change a connector's pin in its manifest, run this, commit both. CI runs --check.
 */
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFESTS = join(ROOT, 'content', 'integrations');
const OUT = join(ROOT, 'content', 'connector-locks');

// Transitive packages forced to a patched version (npm `overrides`). Every entry needs a reason; remove it once the
// connectors' own ranges reach the fix.
//   uuid: connectors ask for ^10, which has no patched release; the connectors only call v4(), same API in 11.
export const OVERRIDES = { uuid: '11.1.1' };

export function pinsFromManifests(dir = MANIFESTS) {
  const pins = {};
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.json') && n !== 'index.json').sort()) {
    const m = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    if (m.npmPackage && m.npmVersion) pins[m.npmPackage] = m.npmVersion;
  }
  return Object.fromEntries(Object.entries(pins).sort(([a], [b]) => a.localeCompare(b)));
}

function check() {
  const pins = pinsFromManifests();
  const fail = (m) => { console.error(`[connector-locks] ${m}\n  Run: node scripts/connector-locks.mjs`); process.exit(1); };
  if (!existsSync(join(OUT, 'package-lock.json'))) fail('content/connector-locks/package-lock.json is missing');
  const pkg = JSON.parse(readFileSync(join(OUT, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(OUT, 'package-lock.json'), 'utf8'));
  if (JSON.stringify(pkg.dependencies) !== JSON.stringify(pins)) fail('package.json does not list the manifests\' pins');
  if (JSON.stringify(pkg.overrides ?? {}) !== JSON.stringify(OVERRIDES)) fail('package.json overrides differ from OVERRIDES in this script');
  for (const [name, version] of Object.entries(OVERRIDES)) {
    const bad = Object.entries(lock.packages ?? {}).filter(([k, v]) => k.endsWith(`node_modules/${name}`) && v.version !== version);
    if (bad.length) fail(`the lock holds ${name} ${bad[0][1].version}, the override says ${version}`);
  }
  if (JSON.stringify(lock.packages?.['']?.dependencies) !== JSON.stringify(pins)) fail('package-lock.json was made for other pins');
  for (const [name, version] of Object.entries(pins)) {
    if (lock.packages?.[`node_modules/${name}`]?.version !== version) fail(`the lock holds another version of ${name} than the manifest's ${version}`);
  }
  const bare = Object.entries(lock.packages ?? {}).filter(([k, v]) => k && !v.integrity).map(([k]) => k);
  if (bare.length) fail(`entries without an integrity hash: ${bare.slice(0, 5).join(', ')}`);
  console.log(`[connector-locks] ok — ${Object.keys(pins).length} connectors, ${Object.keys(lock.packages).length - 1} packages, all with integrity`);
}

if (process.argv.includes('--check')) check();
else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'package.json'), JSON.stringify({ name: 'suveren-connectors', version: '1.0.0', private: true, license: 'Apache-2.0', dependencies: pinsFromManifests(), overrides: OVERRIDES }, null, 2) + '\n');
  execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: OUT, stdio: 'inherit' });
  check();
}
