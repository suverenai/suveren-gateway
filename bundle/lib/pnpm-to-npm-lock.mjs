/**
 * The npm lockfile of the flat bundle (bundle/dist), made from pnpm-lock.yaml and nothing else.
 *
 * The bundle ships node_modules for the control plane and the MCP server, installed with plain npm. Installing from the
 * version ranges in package.json resolved every dependency fresh on the day of the build. This reads the exact versions
 * and integrity hashes pnpm already locked for those two apps (production dependencies only), lays them out the way npm
 * would (hoisted, nested only where two versions of one package are needed), and writes package-lock.json. `npm ci
 * --ignore-scripts` then installs exactly that, and CI fails when this output and the committed bundle/package-lock.json
 * differ (`node bundle/build.mjs --check-lock`).
 *
 * Reads only the parts of pnpm-lock.yaml's v9 format it needs: importers, packages (integrity, os, cpu),
 * snapshots (dependency edges). Anything it does not understand makes it stop, never guess.
 */
import { readFileSync } from 'node:fs';

const APPS = ['apps/control-plane', 'apps/mcp-server'];
const CORE_WRAPPER = 'packages/hap-core';

const unq = (s) => s.replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1');
const bare = (v) => unq(v).replace(/\(.*$/, ''); // strip a peer-dependency suffix: 1.0.0(zod@4) -> 1.0.0

export function parsePnpmLock(text) {
  const lines = text.split('\n');
  const sections = {};
  let cur = null;
  for (const line of lines) {
    const m = /^([a-zA-Z]+):\s*$/.exec(line);
    if (m) { cur = m[1]; sections[cur] = []; continue; }
    if (cur && line.trim() !== '') sections[cur].push(line);
  }
  const indent = (l) => l.length - l.trimStart().length;

  // importers: importer -> { dependencies: name -> version }
  const importers = {};
  let imp = null; let kind = null; let dep = null;
  for (const l of sections.importers ?? []) {
    const t = l.trim(); const i = indent(l);
    if (i === 2) { imp = unq(t.replace(/:$/, '')); importers[imp] = { dependencies: {} }; kind = null; }
    else if (i === 4) { kind = t.replace(/:$/, ''); }
    else if (i === 6 && kind === 'dependencies') { dep = unq(t.replace(/:$/, '')); }
    else if (i === 8 && kind === 'dependencies' && t.startsWith('version:')) { importers[imp].dependencies[dep] = unq(t.slice(8).trim()); }
  }

  // packages: "name@version" -> { integrity, os, cpu }
  const packages = {};
  let key = null;
  for (const l of sections.packages ?? []) {
    const t = l.trim(); const i = indent(l);
    if (i === 2) { key = unq(t.replace(/:$/, '')); packages[key] = {}; continue; }
    if (!key || i < 4) continue;
    if (t.startsWith('resolution:')) {
      const im = /integrity:\s*([^,}\s]+)/.exec(t);
      if (!im) throw new Error(`${key}: no integrity in its resolution (a tarball or git source is not supported)`);
      packages[key].integrity = im[1];
    } else if (t.startsWith('os:')) packages[key].os = JSON.parse(t.slice(3).trim().replace(/([A-Za-z0-9_!-]+)/g, '"$1"'));
    else if (t.startsWith('cpu:')) packages[key].cpu = JSON.parse(t.slice(4).trim().replace(/([A-Za-z0-9_!-]+)/g, '"$1"'));
  }

  // snapshots: "name@version(peers)" -> { dependencies, optionalDependencies }
  const snapshots = {};
  key = null; let group = null;
  for (const l of sections.snapshots ?? []) {
    const t = l.trim(); const i = indent(l);
    if (i === 2) { key = unq(t.replace(/:( \{\})?$/, '')); snapshots[key] = { dependencies: {}, optionalDependencies: {} }; group = null; continue; }
    if (!key) continue;
    if (i === 4) { group = t.replace(/:$/, ''); continue; }
    if (i === 6 && (group === 'dependencies' || group === 'optionalDependencies')) {
      const idx = t.indexOf(': ');
      snapshots[key][group][unq(t.slice(0, idx))] = unq(t.slice(idx + 2).trim());
    }
  }
  return { importers, packages, snapshots };
}

const splitKey = (k) => { const at = k.lastIndexOf('@'); return { name: k.slice(0, at), version: k.slice(at + 1) }; };
const tarball = (name, version) => `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`;

/** { lock, dependencies } for the bundle. `meta` gives the package's name and version. */
export function bundleLock(pnpmText, meta) {
  const { importers, packages, snapshots } = parsePnpmLock(pnpmText);

  // The root's dependencies: both apps' production dependencies, exact. @hap/core is the npm alias of the published package.
  const wrapper = importers[CORE_WRAPPER]?.dependencies?.['@humanagencyp/hap-core'];
  if (!wrapper) throw new Error(`${CORE_WRAPPER} does not name @humanagencyp/hap-core in pnpm-lock.yaml`);
  const rootDeps = {}; // name -> { spec (for package.json), key (name@version snapshot key), alias }
  for (const app of APPS) {
    const deps = importers[app]?.dependencies;
    if (!deps) throw new Error(`${app} is not in pnpm-lock.yaml`);
    for (const [name, v] of Object.entries(deps)) {
      if (name === '@hap/core') { rootDeps[name] = { spec: `npm:@humanagencyp/hap-core@${bare(wrapper)}`, real: '@humanagencyp/hap-core', version: bare(wrapper), snapKey: `@humanagencyp/hap-core@${wrapper}` }; continue; }
      if (v.startsWith('link:')) throw new Error(`${name} is a local link; the bundle cannot ship it`);
      const prior = rootDeps[name];
      if (prior && prior.version !== bare(v)) throw new Error(`${name}: the two apps lock different versions (${prior.version}, ${bare(v)}); the flat bundle can hold one`);
      rootDeps[name] = { spec: bare(v), real: name, version: bare(v), snapKey: `${name}@${v}` };
    }
  }

  const tree = { '': { name: meta.name, version: meta.version, dependencies: {} } };
  for (const [name, d] of Object.entries(rootDeps)) tree[''].dependencies[name] = d.spec;
  tree[''].dependencies = Object.fromEntries(Object.entries(tree[''].dependencies).sort(([a], [b]) => a.localeCompare(b)));
  // The peer-dependency set each package version was locked with. npm has one copy of a version: two sets would be two different
  // trees pnpm made and this layout cannot (it would silently pick one), so that stops here.
  const peerSets = new Map(); // name@version -> snapshot key (with its peer suffix)
  const notePeers = (name, rawV, from) => {
    const pk = `${name}@${bare(rawV)}`;
    const snap = `${name}@${rawV}`;
    const had = peerSets.get(pk);
    if (had && had !== snap) throw new Error(`${pk} is locked with two different peer sets (${had} and ${snap}, the second reached from ${from}); the flat bundle can hold one copy`);
    peerSets.set(pk, snap);
  };
  const optionalOnly = new Map(); // path -> still only reachable through optional edges

  const place = (path, real, version, optional) => {
    const pk = `${real}@${version}`;
    const meta2 = packages[pk];
    if (!meta2?.integrity) throw new Error(`${pk} has no integrity in pnpm-lock.yaml`);
    const entry = { version, resolved: tarball(real, version), integrity: meta2.integrity };
    if (meta2.os) entry.os = meta2.os;
    if (meta2.cpu) entry.cpu = meta2.cpu;
    tree[path] = entry;
    optionalOnly.set(path, optional);
    return entry;
  };

  // Find where `name` resolves from `from` (a path like node_modules/a/node_modules/b), walking up as node does.
  const resolveFrom = (from, name) => {
    let p = from;
    for (;;) {
      const cand = `${p ? p + '/' : ''}node_modules/${name}`;
      if (tree[cand]) return cand;
      if (!p) return null;
      const i = p.lastIndexOf('/node_modules/');
      p = i < 0 ? '' : p.slice(0, i);
    }
  };

  const queue = [];
  for (const [name, d] of Object.entries(rootDeps)) {
    const path = `node_modules/${name}`;
    notePeers(d.real, d.snapKey.slice(d.real.length + 1), 'the app roots');
    const e = place(path, d.real, d.version, false);
    if (name !== d.real) e.name = d.real; // the npm alias
    queue.push({ path, snapKey: d.snapKey, optional: false });
  }
  while (queue.length) {
    const { path, snapKey, optional } = queue.shift();
    const snap = snapshots[snapKey];
    if (!snap) throw new Error(`${snapKey} has no snapshot in pnpm-lock.yaml`);
    const edges = [
      ...Object.entries(snap.dependencies).map(([n, v]) => [n, v, optional]),
      ...Object.entries(snap.optionalDependencies).map(([n, v]) => [n, v, true]),
    ];
    const deps = {}; const optDeps = {};
    for (const [name, rawV, opt] of edges) {
      // `npm:` alias edges and `link:` edges would need more than this reader knows.
      if (rawV.startsWith('npm:') || rawV.startsWith('link:')) throw new Error(`${snapKey}: ${name} is ${rawV}; not supported`);
      const version = bare(rawV);
      notePeers(name, rawV, snapKey);
      (opt && !optional ? optDeps : deps)[name] = version;
      const have = resolveFrom(path, name);
      if (have && tree[have].version === version) { if (!opt) optionalOnly.set(have, false); continue; }
      // Hoist to the top when that slot is free; else nest beside the package that needs it.
      const top = `node_modules/${name}`;
      const where = !tree[top] ? top : `${path}/node_modules/${name}`;
      place(where, name, version, opt);
      queue.push({ path: where, snapKey: `${name}@${rawV}`, optional: opt });
    }
    if (path && Object.keys(deps).length) tree[path].dependencies = Object.fromEntries(Object.entries(deps).sort(([a], [b]) => a.localeCompare(b)));
    if (path && Object.keys(optDeps).length) tree[path].optionalDependencies = Object.fromEntries(Object.entries(optDeps).sort(([a], [b]) => a.localeCompare(b)));
  }
  for (const [p, only] of optionalOnly) if (only && tree[p]) tree[p].optional = true;

  // Self-check: every edge of every placed package resolves, by node's walk-up, to exactly the locked version.
  for (const [path, e] of Object.entries(tree)) {
    for (const [name, v] of Object.entries({ ...(e.dependencies ?? {}), ...(e.optionalDependencies ?? {}) })) {
      if (!path) continue;
      const at = resolveFrom(path, name);
      if (!at || tree[at].version !== v) throw new Error(`${path}: ${name}@${v} does not resolve to the locked version (got ${at ? tree[at].version : 'nothing'})`);
    }
  }

  const sorted = Object.fromEntries(Object.entries(tree).sort(([a], [b]) => a.localeCompare(b)));
  const lock = { name: meta.name, version: meta.version, lockfileVersion: 3, requires: true, packages: sorted };
  const packageDeps = Object.fromEntries(Object.entries(tree[''].dependencies));
  return { lock, dependencies: packageDeps };
}

export function readPnpmLock(path) { return readFileSync(path, 'utf8'); }

/**
 * Whether the committed lock file's text is the generated one. A Windows checkout may turn the file's line ends into CRLF
 * (git's autocrlf); that is the same lock, not a different one. Any other difference is a difference.
 */
export function lockTextMatches(committed, generated) { return committed.replace(/\r\n/g, '\n') === generated; }
