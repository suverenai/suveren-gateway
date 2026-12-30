/**
 * The file check for shipped connectors (src/lib/shipped-files.ts): a synthetic lock, list and installed tree, so every
 * kind of difference can be made. The real lock and list are checked in shipped-files-real-list.test.ts.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { checkShippedProgram, checkShippedProgramForStart, dependencyClosure, loadShippedList, shippedProgramRefusal as realRefusal, ENFORCE_SHIPPED_FILE_CHECK, markOldFlatInstallRemoved, resetOldFlatInstallRemovedForTests, gatewayOwnNodeModules } from '../src/lib/shipped-files';
import { execFileSync } from 'node:child_process';

// A home folder of its own: the real one may hold a ~/.node_modules.
const HOME = mkdtempSync(join(tmpdir(), 'shipped-files-home-'));
const shippedProgramRefusal = (t: Parameters<typeof realRefusal>[0], root: string, o: NonNullable<Parameters<typeof realRefusal>[2]>) => realRefusal(t, root, { home: HOME, ...o });

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const FILES: Record<string, Record<string, string>> = {
  'node_modules/conn': { 'package.json': '{"name":"conn","version":"1.0.0"}', 'dist/index.js': 'main\n' },
  'node_modules/dep': { 'package.json': '{"name":"dep","version":"2.0.0"}', 'index.js': 'dep\n' },
  'node_modules/conn/node_modules/dep': { 'package.json': '{"name":"dep","version":"1.0.0"}', 'index.js': 'old dep\n' },
  'node_modules/optional-native': { 'package.json': '{"name":"optional-native","version":"1.0.0"}', 'x.node': 'bin' },
  'node_modules/other': { 'package.json': '{"name":"other","version":"1.0.0"}', 'index.js': 'other\n' },
};

function make(over: { lockOverride?: (l: any) => void; listOverride?: (l: any) => void; skipList?: boolean } = {}): { lockDir: string; tree: string } {
  const base = mkdtempSync(join(tmpdir(), 'shipped-files-'));
  dirs.push(base);
  const lockDir = join(base, 'locks');
  const tree = join(base, 'tree');
  mkdirSync(lockDir); mkdirSync(tree);
  const lock = { packages: {
    '': {},
    'node_modules/conn': { version: '1.0.0', bin: { conn: 'dist/index.js' }, dependencies: { dep: '^1' }, optionalDependencies: { 'optional-native': '1' } },
    'node_modules/conn/node_modules/dep': { version: '1.0.0' },
    'node_modules/dep': { version: '2.0.0' },
    'node_modules/optional-native': { version: '1.0.0', optional: true },
    'node_modules/other': { version: '1.0.0' },
  } };
  over.lockOverride?.(lock);
  writeFileSync(join(lockDir, 'package-lock.json'), JSON.stringify(lock));
  const list = { formatVersion: 1, algorithm: 'sha256', packages: Object.fromEntries(Object.entries(FILES).map(([k, files]) => [k, {
    version: JSON.parse(files['package.json']).version, files: Object.fromEntries(Object.entries(files).map(([p, c]) => [p, sha(c)])),
  }])) };
  over.listOverride?.(list);
  if (!over.skipList) writeFileSync(join(lockDir, 'connector-files.json'), JSON.stringify(list));
  for (const [key, files] of Object.entries(FILES)) {
    if (key === 'node_modules/optional-native') continue; // not installed on this platform
    for (const [p, c] of Object.entries(files)) {
      const full = join(tree, ...key.split('/'), p);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, c);
    }
  }
  mkdirSync(join(tree, 'node_modules', '.bin'), { recursive: true });
  // POSIX: the shim is a link into the package. Windows: npm writes a cmd file, as the check expects.
  if (process.platform !== 'win32') symlinkSync('../conn/dist/index.js', join(tree, 'node_modules', '.bin', 'conn'));
  else writeFileSync(join(tree, 'node_modules', '.bin', 'conn.cmd'), '@echo off\r\nnode "%~dp0\\..\\conn\\dist\\index.js" %*\r\n');
  return { lockDir, tree };
}
const check = (lockDir: string, tree: string, target = { npmPackage: 'conn' }) => shippedProgramRefusal(target, tree, { lockDir, enforce: true, log: () => {} });

describe('shipped connector file check', () => {
  it('enforcement is on (security review A5-3, 2026-12-29)', () => {
    expect(ENFORCE_SHIPPED_FILE_CHECK).toBe(true);
  });

  it('a clean tree passes (the optional package for another platform may be absent)', async () => {
    const { lockDir, tree } = make();
    expect(await check(lockDir, tree)).toBeNull();
  });

  it('closure: a nested copy of a dependency wins over the top-level one, for the package that nests it', () => {
    const lock = JSON.parse(JSON.stringify({ packages: {
      '': {}, 'node_modules/conn': { dependencies: { dep: '1' } }, 'node_modules/conn/node_modules/dep': {}, 'node_modules/dep': {}, 'node_modules/other': {},
    } }));
    expect(dependencyClosure(lock, 'node_modules/conn')).toEqual(['node_modules/conn', 'node_modules/conn/node_modules/dep']);
  });

  it('one changed byte is named', async () => {
    const { lockDir, tree } = make();
    writeFileSync(join(tree, 'node_modules', 'conn', 'dist', 'index.js'), 'main!\n');
    expect(await check(lockDir, tree)).toMatch(/node_modules\/conn has a file that is not the one shipped.*dist\/index\.js/);
  });

  it('a changed file in a dependency, nested or not', async () => {
    const a = make();
    writeFileSync(join(a.tree, 'node_modules', 'dep', 'index.js'), 'x');
    expect(await check(a.lockDir, a.tree)).toBeNull(); // the top-level dep is not what conn loads (its nested copy is)
    writeFileSync(join(a.tree, 'node_modules', 'conn', 'node_modules', 'dep', 'index.js'), 'x');
    expect(await check(a.lockDir, a.tree)).toMatch(/conn\/node_modules\/dep/);
  });

  it('an added file, a removed file and an added link', async () => {
    const a = make();
    writeFileSync(join(a.tree, 'node_modules', 'conn', 'evil.js'), '');
    expect(await check(a.lockDir, a.tree)).toMatch(/file the shipped list does not name \(evil\.js\)/);
    const b = make();
    rmSync(join(b.tree, 'node_modules', 'conn', 'dist', 'index.js'));
    expect(await check(b.lockDir, b.tree)).toMatch(/missing a file the shipped list names \(dist\/index\.js\)/);
    if (process.platform !== 'win32') {
      const c = make();
      symlinkSync('/etc/hosts', join(c.tree, 'node_modules', 'conn', 'link'));
      expect(await check(c.lockDir, c.tree)).toMatch(/does not name \(link\)/);
    }
  });

  it('a package of the closure that is not installed is refused, unless it is optional', async () => {
    const { lockDir, tree } = make();
    rmSync(join(tree, 'node_modules', 'conn', 'node_modules'), { recursive: true });
    expect(await check(lockDir, tree)).toMatch(/node_modules\/conn\/node_modules\/dep is missing/);
  });

  it('an unlisted package inside a package is refused', async () => {
    const { lockDir, tree } = make();
    mkdirSync(join(tree, 'node_modules', 'conn', 'node_modules', 'sneaky'), { recursive: true });
    expect(await check(lockDir, tree)).toMatch(/node_modules\/sneaky/);
  });

  it.skipIf(process.platform === 'win32')('the .bin shim must be a link into the package', async () => {
    const { lockDir, tree } = make();
    rmSync(join(tree, 'node_modules', '.bin', 'conn'));
    writeFileSync(join(tree, 'node_modules', '.bin', 'conn'), '#!/bin/sh\necho hi\n');
    expect(await check(lockDir, tree)).toMatch(/\.bin has a file that is not the one shipped.*conn/);
    rmSync(join(tree, 'node_modules', '.bin', 'conn'));
    symlinkSync('../other/index.js', join(tree, 'node_modules', '.bin', 'conn'));
    expect(await check(lockDir, tree)).toMatch(/\.bin has a file that is not the one shipped/);
  });

  it('the connector found by its bin name (the report export path)', async () => {
    const { lockDir, tree } = make();
    expect(await check(lockDir, tree, { binName: 'conn' } as never)).toBeNull();
    writeFileSync(join(tree, 'node_modules', 'conn', 'dist', 'index.js'), 'x');
    expect(await check(lockDir, tree, { binName: 'conn' } as never)).toMatch(/not the one shipped/);
  });

  it('fails closed: no list, an unknown format, a list for another lock', async () => {
    const none = make({ skipList: true });
    expect(await check(none.lockDir, none.tree)).toMatch(/no file list ships/);
    const v2 = make({ listOverride: (l) => { l.formatVersion = 2; } });
    expect(await check(v2.lockDir, v2.tree)).toMatch(/format this gateway does not read/);
    const stale = make({ listOverride: (l) => { delete l.packages['node_modules/conn/node_modules/dep']; } });
    expect(await check(stale.lockDir, stale.tree)).toMatch(/does not know node_modules\/conn\/node_modules\/dep/);
    expect(loadShippedList(none.lockDir).ok).toBe(false);
  });

  it('a package that is not in the list (a custom connector) is skipped, with a log line', async () => {
    const { lockDir, tree } = make();
    const lines: string[] = [];
    expect(await shippedProgramRefusal({ npmPackage: 'custom-thing' }, tree, { lockDir, enforce: true, log: (l) => lines.push(l) })).toBeNull();
    expect(lines.join('\n')).toMatch(/not in the shipped list/);
  });

  it('another installed version than the list is for is a refusal (a dependency too), and would be reported in report-only', async () => {
    const { lockDir, tree } = make();
    writeFileSync(join(tree, 'node_modules', 'conn', 'package.json'), '{"name":"conn","version":"9.9.9"}');
    expect(await check(lockDir, tree)).toMatch(/is installed as version 9\.9\.9, but this gateway ships version 1\.0\.0/);
    const b = make();
    writeFileSync(join(b.tree, 'node_modules', 'conn', 'node_modules', 'dep', 'package.json'), '{"name":"dep","version":"99.0.0"}');
    expect(await check(b.lockDir, b.tree)).toMatch(/node_modules\/conn\/node_modules\/dep is installed as version 99\.0\.0/);
    const lines: string[] = [];
    expect(await shippedProgramRefusal({ npmPackage: 'conn' }, b.tree, { lockDir: b.lockDir, enforce: false, log: (l) => lines.push(l) })).toBeNull();
    expect(lines.join('\n')).toMatch(/report-only: would refuse conn: .*99\.0\.0/);
  });

  it('report-only gives no resolved command, so a connector starts exactly as before the check; enforced gives the shim path', async () => {
    const { lockDir, tree } = make();
    const off = await checkShippedProgram({ npmPackage: 'conn', binName: 'conn' }, tree, { lockDir, enforce: false, log: () => {}, home: HOME });
    expect(off).toEqual({ reason: null });
    rmSync(join(tree, 'node_modules', 'conn', 'dist', 'index.js'));
    expect(await checkShippedProgram({ npmPackage: 'conn', binName: 'conn' }, tree, { lockDir, enforce: false, log: () => {}, home: HOME })).toEqual({ reason: null });
  });

  it('report-only start: the check runs in the background; a check that throws is only logged and never stops or delays the start', async () => {
    const { lockDir, tree } = make({ listOverride: (l) => { delete l.packages['node_modules/conn'].files; } });
    const lines: string[] = [];
    const call = checkShippedProgramForStart({ npmPackage: 'conn', binName: 'conn' }, tree, { lockDir, enforce: false, log: (l) => lines.push(l), home: HOME });
    await expect(call).resolves.toEqual({ reason: null });
    await call.background;
    expect(lines.join('\n')).toMatch(/could not run/);
    // a difference is reported the same way, and the answer is still "no reason"
    const b = make();
    writeFileSync(join(b.tree, 'node_modules', 'conn', 'dist', 'index.js'), 'changed');
    const more: string[] = [];
    const c = checkShippedProgramForStart({ npmPackage: 'conn' }, b.tree, { lockDir: b.lockDir, enforce: false, log: (l) => more.push(l), home: HOME });
    await expect(c).resolves.toEqual({ reason: null });
    await c.background;
    expect(more.join('\n')).toMatch(/report-only: would refuse conn/);
  });

  it('enforced start: the answer is awaited and decides', async () => {
    const { lockDir, tree } = make();
    writeFileSync(join(tree, 'node_modules', 'conn', 'dist', 'index.js'), 'changed');
    const r = await checkShippedProgramForStart({ npmPackage: 'conn' }, tree, { lockDir, enforce: true, log: () => {}, home: HOME });
    expect(r.reason).toMatch(/not the one shipped/);
  });

  it('.DS_Store in node_modules, a scope folder, .bin and a nested node_modules is not drift; as a folder it is', async () => {
    const { lockDir, tree } = make();
    for (const d of [join(tree, 'node_modules'), join(tree, 'node_modules', '.bin'), join(tree, 'node_modules', 'conn', 'node_modules')]) {
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, '.DS_Store'), 'x');
    }
    expect(await check(lockDir, tree)).toBeNull();
    rmSync(join(tree, 'node_modules', '.DS_Store'));
    mkdirSync(join(tree, 'node_modules', '.DS_Store'));
    expect(await check(lockDir, tree)).toMatch(/does not name \(\.DS_Store\)/);
  });

  it('report-only: a difference is logged and nothing is refused', async () => {
    const { lockDir, tree } = make();
    writeFileSync(join(tree, 'node_modules', 'conn', 'dist', 'index.js'), 'x');
    const lines: string[] = [];
    expect(await shippedProgramRefusal({ npmPackage: 'conn' }, tree, { lockDir, enforce: false, log: (l) => lines.push(l) })).toBeNull();
    expect(lines.join('\n')).toMatch(/report-only: would refuse conn/);
    // and the default of the module refuses
    expect(await shippedProgramRefusal({ npmPackage: 'conn' }, tree, { lockDir, log: () => {} })).toMatch(/not the one shipped/);
  });
});

describe('what the lock does not explain', () => {
  it.skipIf(process.platform === 'win32')('a link in place of a package folder, even to identical files, is refused', async () => {
    const { lockDir, tree } = make();
    const copy = join(dirname(tree), 'copy');
    mkdirSync(join(copy, 'dist'), { recursive: true });
    for (const [p, c] of Object.entries(FILES['node_modules/conn'])) writeFileSync(join(copy, p), c);
    rmSync(join(tree, 'node_modules', 'conn'), { recursive: true });
    symlinkSync(copy, join(tree, 'node_modules', 'conn'));
    expect(await check(lockDir, tree)).toMatch(/is a link/);
  });

  it.skipIf(process.platform === 'win32')('the tree folder itself being a link is refused', async () => {
    const { lockDir, tree } = make();
    const alias = join(dirname(tree), 'alias');
    symlinkSync(tree, alias);
    expect(await check(lockDir, alias)).toMatch(/is a link/);
  });

  it('an unlisted package at the top of node_modules (supports-color) is refused', async () => {
    const { lockDir, tree } = make();
    mkdirSync(join(tree, 'node_modules', 'supports-color'));
    expect(await check(lockDir, tree)).toMatch(/node_modules has a file the shipped list does not name \(supports-color\)/);
  });

  it('an unlisted entry in .bin (a planted node) is refused', async () => {
    const { lockDir, tree } = make();
    writeFileSync(join(tree, 'node_modules', '.bin', 'node'), '#!/bin/sh\n', { mode: 0o755 });
    expect(await check(lockDir, tree)).toMatch(/\.bin has a file the shipped list does not name \(node\)/);
  });

  it('a node_modules folder above the tree is refused; one in the home folder is only logged (the loader does not look there)', async () => {
    const a = make();
    mkdirSync(join(dirname(a.tree), 'node_modules'));
    expect(await check(a.lockDir, a.tree)).toMatch(/could feed them code that is not theirs/);
    const b = make();
    mkdirSync(join(HOME, '.node_modules'), { recursive: true });
    const lines: string[] = [];
    try {
      expect(await shippedProgramRefusal({ npmPackage: 'conn' }, b.tree, { lockDir: b.lockDir, enforce: true, log: (l) => lines.push(l) })).toBeNull();
      expect(lines.join('\n')).toMatch(/\.node_modules exists; shipped connectors do not look there/);
    } finally { rmSync(join(HOME, '.node_modules'), { recursive: true }); }
  });

  it.skipIf(process.platform === 'win32')('the search above the tree starts from its real path: a node_modules beside the target of a link is refused', async () => {
    const a = make();
    const elsewhere = mkdtempSync(join(tmpdir(), 'shipped-files-link-'));
    dirs.push(elsewhere);
    renameSync(a.tree, join(elsewhere, 'tree'));
    mkdirSync(join(elsewhere, 'node_modules'));
    const linkParent = mkdtempSync(join(tmpdir(), 'shipped-files-linkparent-'));
    dirs.push(linkParent);
    symlinkSync(elsewhere, join(linkParent, 'via'));
    expect(await check(a.lockDir, join(linkParent, 'via', 'tree'))).toMatch(/could feed them code that is not theirs/);
  });

  it('a node_modules above the tree that holds the gateway\'s own code is accepted', async () => {
    const a = make();
    const above = join(dirname(a.tree), 'node_modules');
    mkdirSync(above);
    const lines: string[] = [];
    const r = await checkShippedProgram({ npmPackage: 'conn' }, a.tree, { lockDir: a.lockDir, enforce: true, log: (l) => lines.push(l), home: HOME, gatewayDirs: new Set([await import('node:fs').then((f) => f.realpathSync.native(above))]) });
    expect(r.reason).toBeNull();
    expect(lines.join('\n')).toMatch(/holds the gateway's own code/);
  });

  it('only node_modules folders that hold the gateway count as its own; a planted one in a folder above the gateway does not', () => {
    const base = mkdtempSync(join(tmpdir(), 'shipped-files-own-'));
    dirs.push(base);
    // the gateway under the home folder, a planted ~/node_modules beside it
    const home = join(base, 'home');
    mkdirSync(join(home, 'node_modules', 'supports-color'), { recursive: true });
    mkdirSync(join(home, 'Suveren', 'gw', 'dist', 'mcp-server'), { recursive: true });
    writeFileSync(join(home, 'Suveren', 'gw', 'package.json'), JSON.stringify({ name: '@suveren/gateway' }));
    const own = gatewayOwnNodeModules(join(home, 'Suveren', 'gw', 'dist', 'mcp-server'));
    expect([...own].some((d) => d.endsWith(join('Suveren', 'gw', 'node_modules')))).toBe(true); // real paths (/var is /private/var on macOS)
    expect([...own].some((d) => d.endsWith(join('home', 'node_modules')))).toBe(false);
    // an npm install: the gateway sits inside a node_modules folder, which holds its dependencies
    const lib = join(base, 'prefix', 'lib', 'node_modules');
    mkdirSync(join(lib, '@suveren', 'gateway', 'dist'), { recursive: true });
    writeFileSync(join(lib, '@suveren', 'gateway', 'package.json'), JSON.stringify({ name: '@suveren/gateway' }));
    expect([...gatewayOwnNodeModules(join(lib, '@suveren', 'gateway', 'dist'))].some((d) => d.endsWith(join('prefix', 'lib', 'node_modules')))).toBe(true);
  });

  it('a listed file the Windows installer prunes (.d.ts, .map, .md) may be missing; a missing .js or licence file may not', async () => {
    const extra = { 'index.d.ts': 'types', 'dist/index.js.map': 'map', 'README.md': 'readme', 'LICENSE.md': 'licence' };
    const sha2 = (c: string) => createHash('sha256').update(c).digest('hex');
    const a = make({ listOverride: (l) => { for (const [p, c] of Object.entries(extra)) l.packages['node_modules/conn'].files[p] = sha2(c); } });
    writeFileSync(join(a.tree, 'node_modules', 'conn', 'LICENSE.md'), 'licence');
    expect(await check(a.lockDir, a.tree)).toBeNull();
    rmSync(join(a.tree, 'node_modules', 'conn', 'LICENSE.md'));
    expect(await check(a.lockDir, a.tree)).toMatch(/LICENSE\.md/);
    writeFileSync(join(a.tree, 'node_modules', 'conn', 'LICENSE.md'), 'licence');
    rmSync(join(a.tree, 'node_modules', 'conn', 'dist', 'index.js'));
    expect(await check(a.lockDir, a.tree)).toMatch(/dist\/index\.js/);
  });

  it('the flat install of an earlier gateway (integrations/node_modules above trees/<name>) is not a refusal; one elsewhere above still is', async () => {
    const a = make();
    const integrations = join(dirname(a.tree), 'integrations');
    const tree = join(integrations, 'trees', 't1');
    mkdirSync(join(integrations, 'trees'), { recursive: true });
    renameSync(a.tree, tree);
    mkdirSync(join(integrations, 'node_modules', 'old-dep'), { recursive: true });
    const lines: string[] = [];
    const r = await checkShippedProgram({ npmPackage: 'conn', binName: 'conn' }, tree, { lockDir: a.lockDir, enforce: true, log: (l) => lines.push(l), home: HOME });
    expect(r.reason).toBeNull();
    expect(lines.join('\n')).toMatch(/flat install of an earlier gateway/);
    // once this process has run its start clean-up, the flat install cannot be left: it was placed there, and is refused
    markOldFlatInstallRemoved();
    try { expect(await check(a.lockDir, tree)).toMatch(/could feed them code that is not theirs/); } finally { resetOldFlatInstallRemovedForTests(); }
    mkdirSync(join(dirname(integrations), 'node_modules'));
    expect(await check(a.lockDir, tree)).toMatch(/could feed them code that is not theirs/);
  });

  it.skipIf(process.platform === 'win32')('a FIFO in a package is refused without being opened (no hang)', async () => {
    const { lockDir, tree } = make();
    execFileSync('mkfifo', [join(tree, 'node_modules', 'conn', 'pipe')]);
    expect(await check(lockDir, tree)).toMatch(/does not name \(pipe\)/);
  });

  it('files the system adds (.DS_Store, Thumbs.db) are not drift', async () => {
    const { lockDir, tree } = make();
    writeFileSync(join(tree, 'node_modules', 'conn', '.DS_Store'), 'x');
    writeFileSync(join(tree, 'node_modules', 'conn', 'dist', 'Thumbs.db'), 'x');
    expect(await check(lockDir, tree)).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('the command to start is the shim by its full path, from the tree that was checked', async () => {
    const { lockDir, tree } = make();
    const r = await checkShippedProgram({ npmPackage: 'conn', binName: 'conn' }, tree, { lockDir, enforce: true, log: () => {}, home: HOME });
    expect(r.reason).toBeNull();
    expect(r.command).toBe(join(tree, 'node_modules', '.bin', 'conn'));
    expect(r.entry).toBe(join(tree, 'node_modules', 'conn', 'dist', 'index.js'));
    // a bin the package does not have names no shim: refused when it is a bare name of one of its bins that is missing
    rmSync(join(tree, 'node_modules', '.bin', 'conn'));
    expect((await checkShippedProgram({ npmPackage: 'conn', binName: 'conn' }, tree, { lockDir, enforce: true, log: () => {}, home: HOME })).reason).toMatch(/\.bin is missing/);
  });
});

describe('the real list', () => {
  it('names every package of the real lock, with the lock\'s version and integrity (the offline check CI runs)', () => {
    const dir = join(__dirname, '..', '..', '..', 'content', 'connector-locks');
    const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
    const loaded = loadShippedList(dir);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const keys = Object.keys(lock.packages).filter((k) => k).sort();
    expect(Object.keys(loaded.list.packages).sort()).toEqual(keys);
    for (const k of keys) {
      expect(loaded.list.packages[k].version).toBe(lock.packages[k].version);
      expect(loaded.list.packages[k].integrity).toBe(lock.packages[k].integrity);
      expect(Object.keys(loaded.list.packages[k].files).length).toBeGreaterThan(0);
    }
  });
});
