/**
 * B4: connectors install from the shipped lockfile. Uses a made-up package ("@example/zorblax-mcp") for the
 * lock logic, and the real shipped lock for the "matches the manifests" check.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lockRefusal, installedDiffersFromLock, connectorLockDir } from '../src/lib/connector-install';
import { getAllManifests, loadManifests } from '../src/lib/manifest-loader';

function lockDirWith(packages: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'suveren-lock-'));
  writeFileSync(join(dir, 'package.json'), '{}');
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ packages }));
  return dir;
}

describe('the shipped lock vouches for a connector at its pinned version', () => {
  const dir = lockDirWith({ '': {}, 'node_modules/@example/zorblax-mcp': { version: '2.0.0', integrity: 'sha512-aaa' } });
  it('accepts the pinned version', () => expect(lockRefusal('@example/zorblax-mcp', '2.0.0', dir)).toBeNull());
  it('refuses another version, an unlisted package and a missing lock', () => {
    expect(lockRefusal('@example/zorblax-mcp', '2.0.1', dir)).toMatch(/not the pinned 2\.0\.1/);
    expect(lockRefusal('@example/other', '1.0.0', dir)).toMatch(/does not list/);
    expect(lockRefusal('@example/zorblax-mcp', '2.0.0', join(dir, 'nowhere'))).toMatch(/no lockfile/);
  });
});

describe('what npm installed is compared with the shipped lock', () => {
  const shipped = lockDirWith({ '': {}, 'node_modules/a': { version: '1.0.0', integrity: 'sha512-a' } });
  const install = (pkgs: Record<string, unknown>) => {
    const dir = mkdtempSync(join(tmpdir(), 'suveren-inst-'));
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'node_modules', '.package-lock.json'), JSON.stringify({ packages: pkgs }));
    return dir;
  };
  it('passes an identical tree', () => expect(installedDiffersFromLock(install({ 'node_modules/a': { version: '1.0.0', integrity: 'sha512-a' } }), shipped)).toBeNull());
  it('catches a changed hash and an extra package', () => {
    expect(installedDiffersFromLock(install({ 'node_modules/a': { version: '1.0.0', integrity: 'sha512-X' } }), shipped)).toMatch(/differs/);
    expect(installedDiffersFromLock(install({ 'node_modules/b': { version: '1.0.0', integrity: 'sha512-b' } }), shipped)).toMatch(/not in the shipped lock/);
  });
});

describe('the real shipped lock', () => {
  it('lists every manifest pin at its exact version, and every entry has an integrity hash', () => {
    process.env.SUVEREN_MANIFESTS_DIR = join(__dirname, '..', '..', '..', 'content', 'integrations');
    loadManifests();
    const dir = connectorLockDir();
    const pinned = getAllManifests().filter((m) => m.npmPackage && m.npmVersion);
    expect(pinned.length).toBeGreaterThan(0);
    for (const m of pinned) expect(lockRefusal(m.npmPackage!, m.npmVersion!, dir), m.id).toBeNull();
    const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')) as { packages: Record<string, { integrity?: string }> };
    const bare = Object.entries(lock.packages).filter(([k, v]) => k && !v.integrity);
    expect(bare).toEqual([]);
  });
});
