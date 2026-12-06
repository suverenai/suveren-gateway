import { describe, it, expect } from 'vitest';
import { bundleLock, lockTextMatches } from '../../../../bundle/lib/pnpm-to-npm-lock.mjs';

// A made-up pnpm-lock: two apps; "alpha" needs "shared" 1.x, "gamma" needs "shared" 2.x.
const LOCK = () => `lockfileVersion: '9.0'

importers:

  apps/control-plane:
    dependencies:
      alpha:
        specifier: ^1.0.0
        version: 1.0.0
      '@hap/core':
        specifier: workspace:*
        version: link:../../packages/hap-core

  apps/mcp-server:
    dependencies:
      gamma:
        specifier: ^3.0.0
        version: 3.0.0(peer@1.0.0)

  packages/hap-core:
    dependencies:
      '@humanagencyp/hap-core':
        specifier: 0.5.0
        version: 0.5.0

packages:

  alpha@1.0.0:
    resolution: {integrity: sha512-alpha}

  gamma@3.0.0:
    resolution: {integrity: sha512-gamma}

  shared@1.0.0:
    resolution: {integrity: sha512-shared1}

  shared@2.0.0:
    resolution: {integrity: sha512-shared2}

  peer@1.0.0:
    resolution: {integrity: sha512-peer}

  '@humanagencyp/hap-core@0.5.0':
    resolution: {integrity: sha512-core}

snapshots:

  alpha@1.0.0:
    dependencies:
      shared: 1.0.0

  gamma@3.0.0(peer@1.0.0):
    dependencies:
      shared: 2.0.0
      peer: 1.0.0

  shared@1.0.0: {}

  shared@2.0.0: {}

  peer@1.0.0: {}

  '@humanagencyp/hap-core@0.5.0': {}
`;

describe('the bundle lock is made from pnpm-lock.yaml', () => {
  it('pins exact versions with integrity, hoists one version of each package, nests the other, and aliases @hap/core', () => {
    const r = bundleLock(LOCK(), { name: 'bundle', version: '0.0.0' });
    const p = r.lock.packages;
    expect(r.dependencies).toEqual({ '@hap/core': 'npm:@humanagencyp/hap-core@0.5.0', alpha: '1.0.0', gamma: '3.0.0' });
    expect(p['node_modules/shared'].version).toBe('1.0.0');
    expect(p['node_modules/gamma/node_modules/shared'].version).toBe('2.0.0');
    expect(p['node_modules/gamma/node_modules/shared'].integrity).toBe('sha512-shared2');
    expect(p['node_modules/peer'].version).toBe('1.0.0');
    expect(p['node_modules/@hap/core']).toMatchObject({ name: '@humanagencyp/hap-core', version: '0.5.0', integrity: 'sha512-core' });
    for (const [k, v] of Object.entries(p)) if (k) expect((v as { integrity: string }).integrity).toMatch(/^sha512-/);
  });
  it('is the same every time', () => {
    expect(JSON.stringify(bundleLock(LOCK(), { name: 'b', version: '0.0.0' }).lock)).toBe(JSON.stringify(bundleLock(LOCK(), { name: 'b', version: '0.0.0' }).lock));
  });
  it('stops when the two apps lock different versions of one package', () => {
    const bad = LOCK().replace("      gamma:\n        specifier: ^3.0.0\n        version: 3.0.0(peer@1.0.0)", "      gamma:\n        specifier: ^3.0.0\n        version: 3.0.0(peer@1.0.0)\n      alpha:\n        specifier: ^2.0.0\n        version: 2.0.0");
    expect(() => bundleLock(bad, { name: 'b', version: '0.0.0' })).toThrow(/different versions/);
  });
});

describe('one package version with two peer sets', () => {
  it('stops: the flat bundle holds one copy of a version', () => {
    // alpha and gamma both need "shared" 1.0.0, but pnpm locked it once with one peer and once with another.
    const lock = `lockfileVersion: '9.0'

importers:

  apps/control-plane:
    dependencies:
      alpha:
        specifier: ^1.0.0
        version: 1.0.0

  apps/mcp-server:
    dependencies:
      gamma:
        specifier: ^3.0.0
        version: 3.0.0

  packages/hap-core:
    dependencies:
      '@humanagencyp/hap-core':
        specifier: 0.5.0
        version: 0.5.0

packages:

  alpha@1.0.0:
    resolution: {integrity: sha512-a}

  gamma@3.0.0:
    resolution: {integrity: sha512-g}

  shared@1.0.0:
    resolution: {integrity: sha512-s}

  peerx@1.0.0:
    resolution: {integrity: sha512-px}

  peery@1.0.0:
    resolution: {integrity: sha512-py}

  '@humanagencyp/hap-core@0.5.0':
    resolution: {integrity: sha512-core}

snapshots:

  alpha@1.0.0:
    dependencies:
      shared: 1.0.0(peerx@1.0.0)

  gamma@3.0.0:
    dependencies:
      shared: 1.0.0(peery@1.0.0)

  shared@1.0.0(peerx@1.0.0):
    dependencies:
      peerx: 1.0.0

  shared@1.0.0(peery@1.0.0):
    dependencies:
      peery: 1.0.0

  peerx@1.0.0: {}

  peery@1.0.0: {}

  '@humanagencyp/hap-core@0.5.0': {}
`;
    expect(() => bundleLock(lock, { name: 'b', version: '0.0.0' })).toThrow(/two different peer sets/);
  });
});

describe('the committed lock file against the generated text', () => {
  const generated = JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'x' } } }, null, 2) + '\n';

  it('the same text matches', () => {
    expect(lockTextMatches(generated, generated)).toBe(true);
  });

  it('a Windows checkout that turned every line end into CRLF is still the same lock', () => {
    expect(lockTextMatches(generated.replace(/\n/g, '\r\n'), generated)).toBe(true);
  });

  it('any other difference is a difference (a changed version, a missing final line end, a stray CR inside a line)', () => {
    expect(lockTextMatches(generated.replace('"x"', '"y"'), generated)).toBe(false);
    expect(lockTextMatches(generated.trimEnd(), generated)).toBe(false);
    expect(lockTextMatches(generated.replace('"x"', '"x\r"'), generated)).toBe(false);
  });
});
