#!/usr/bin/env node
/**
 * The shipped lockfile for the connectors (content/connector-locks/).
 *
 * A connector is an npm package with dependencies of its own. Pinning only the package ("1.6.0") left every
 * dependency below it to be resolved fresh at install time, with install scripts allowed to run. The gateway now
 * installs from ONE lockfile that ships with it: every package, its exact version and its integrity hash, written
 * here from the manifests' own pins (`npmPackage` + `npmVersion`).
 *
 *   node scripts/connector-locks.mjs               rewrite package.json, package-lock.json and connector-files.json (needs the network)
 *   node scripts/connector-locks.mjs --files        rewrite only connector-files.json from the lock (needs the network)
 *   node scripts/connector-locks.mjs --check        fail if the lock or the file list no longer match the manifests (no network)
 *   node scripts/connector-locks.mjs --check-files  fail if connector-files.json is not what the lock's tarballs give (needs the network)
 *
 * connector-files.json lists, per package of the lock, every file of its tarball with its SHA-256. The gateway compares the
 * installed files with it before a shipped connector starts (apps/mcp-server/src/lib/shipped-files.ts). It is made from the
 * tarballs the lock names, after their integrity hash was checked, so it does not depend on the machine that runs this.
 *
 * Change a connector's pin in its manifest, run this, commit all three. CI runs --check, and --check-files in its own job.
 */
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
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
  checkFileListAgainstLock(lock, fail);
  console.log(`[connector-locks] ok — ${Object.keys(pins).length} connectors, ${Object.keys(lock.packages).length - 1} packages, all with integrity`);
}

const FILE_LIST = join(OUT, 'connector-files.json');

/** Offline: the file list names exactly the lock's packages, at the lock's versions and integrity hashes. */
function checkFileListAgainstLock(lock, fail) {
  if (!existsSync(FILE_LIST)) fail('content/connector-locks/connector-files.json is missing');
  const list = JSON.parse(readFileSync(FILE_LIST, 'utf8'));
  if (list.formatVersion !== 1 || list.algorithm !== 'sha256') fail('connector-files.json has a format this script does not know');
  const keys = Object.keys(lock.packages ?? {}).filter((k) => k);
  const listed = Object.keys(list.packages ?? {});
  if (JSON.stringify([...keys].sort()) !== JSON.stringify([...listed].sort())) fail('connector-files.json does not list the same packages as the lock');
  for (const k of keys) {
    const l = list.packages[k];
    if (l.version !== lock.packages[k].version || l.integrity !== lock.packages[k].integrity) fail(`connector-files.json is for another version or hash of ${k}`);
    for (const [path, hex] of Object.entries(l.files)) if (!/^[0-9a-f]{64}$/.test(hex) || path.startsWith('/') || path.includes('..')) fail(`connector-files.json has a bad entry in ${k}`);
  }
}

/**
 * The regular files of a tarball as npm unpacks it (pacote with node-tar): the first path component is dropped whatever it
 * is called, link entries (symbolic and hard) are skipped, an entry with ".." in its path is skipped, the last entry of a
 * path wins, pax and GNU long names are honoured. Returns { relative path: bytes }.
 */
export function regularFilesOfTar(tar) {
  const files = new Map();
  let longName = null;
  let paxPath = null;
  const field = (buf, from, len) => { const e = buf.indexOf(0, from); return buf.toString('utf8', from, e >= 0 && e < from + len ? e : from + len); };
  for (let pos = 0; pos + 512 <= tar.length;) {
    const h = tar.subarray(pos, pos + 512);
    if (h.every((x) => x === 0)) break;
    const size = parseInt(field(h, 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 48);
    const prefix = field(h, 345, 155);
    let name = field(h, 0, 100);
    if (prefix && h.toString('latin1', 257, 262) === 'ustar') name = `${prefix}/${name}`;
    const body = tar.subarray(pos + 512, pos + 512 + size);
    pos += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') { const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8')); paxPath = m ? m[1] : null; continue; }
    if (type === 'g') continue;
    if (type === 'L') { longName = body.toString('utf8').replace(/\0.*$/s, ''); continue; }
    const full = paxPath ?? longName ?? name;
    paxPath = null; longName = null;
    if (type !== '0') continue; // directories, links (1, 2), devices and the rest are not files npm writes
    const parts = full.split('/').filter((x) => x !== '' && x !== '.');
    if (parts.includes('..')) continue;
    const rel = parts.slice(1).join('/');
    if (rel === '') continue;
    files.set(rel, Buffer.from(body));
  }
  return files;
}

/** Download one tarball, check its integrity hash, and give { relative path: sha256 } of the files npm would write. */
async function filesOfTarball(key, entry) {
  if (entry.inBundle || !entry.resolved || !entry.integrity) throw new Error(`${key}: the lock has no resolved URL or integrity hash, or the package is bundled in another (not supported: the list could not be exact)`);
  const res = await fetch(entry.resolved);
  if (!res.ok) throw new Error(`${key}: ${entry.resolved}: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const [algo, b64] = entry.integrity.split('-');
  if (!['sha512', 'sha384', 'sha256'].includes(algo) || createHash(algo).update(bytes).digest('base64') !== b64) {
    throw new Error(`${key}: the tarball does not match the lock's integrity hash`);
  }
  const files = {};
  const seen = new Map();
  for (const [rel, data] of regularFilesOfTar(gunzipSync(bytes))) {
    // Two names one file system would merge (case, or a letter with an accent written two ways) cannot be checked on all three systems.
    const folded = rel.normalize('NFC').toLowerCase();
    if (seen.has(folded)) throw new Error(`${key}: "${rel}" and "${seen.get(folded)}" differ only in case or Unicode form`);
    seen.set(folded, rel);
    files[rel] = createHash('sha256').update(data).digest('hex');
  }
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
}

async function buildFileList() {
  const lock = JSON.parse(readFileSync(join(OUT, 'package-lock.json'), 'utf8'));
  const keys = Object.keys(lock.packages).filter((k) => k).sort();
  const packages = {};
  let next = 0;
  const worker = async () => {
    while (next < keys.length) {
      const key = keys[next++];
      const e = lock.packages[key];
      packages[key] = { version: e.version, integrity: e.integrity, files: await filesOfTarball(key, e) };
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return { formatVersion: 1, algorithm: 'sha256', packages: Object.fromEntries(Object.entries(packages).sort(([a], [b]) => (a < b ? -1 : 1))) };
}

if (process.argv.includes('--check')) check();
else if (process.argv.includes('--check-files')) {
  const made = JSON.stringify(await buildFileList());
  const have = JSON.stringify(JSON.parse(readFileSync(FILE_LIST, 'utf8')));
  if (made !== have) { console.error('[connector-locks] connector-files.json is not what the lock\'s tarballs give.\n  Run: node scripts/connector-locks.mjs --files'); process.exit(1); }
  console.log('[connector-locks] connector-files.json matches the tarballs');
} else if (process.argv.includes('--files')) {
  writeFileSync(FILE_LIST, JSON.stringify(await buildFileList()) + '\n');
  console.log('[connector-locks] wrote connector-files.json');
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'package.json'), JSON.stringify({ name: 'suveren-connectors', version: '1.0.0', private: true, license: 'Apache-2.0', dependencies: pinsFromManifests(), overrides: OVERRIDES }, null, 2) + '\n');
  execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: OUT, stdio: 'inherit' });
  writeFileSync(FILE_LIST, JSON.stringify(await buildFileList()) + '\n');
  check();
}
