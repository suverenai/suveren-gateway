/**
 * IT's policy file: only "no such file" (ENOENT) means "no policy". A file the
 * gateway cannot even check — say, in a folder this account may not enter —
 * stops the gateway; `existsSync` would have said "no file" and switched IT's
 * lock off. Runs where folder permissions can be taken away (not Windows,
 * not as root).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const bundle = await import('../../../../bundle/lib/policy.mjs');
const controlPlane = await import('../lib/policy');

const canLock = process.platform !== 'win32' && process.getuid?.() !== 0;
let dir = '';
afterEach(() => {
  for (const m of [bundle, controlPlane]) m._setSystemPolicyLocationsForTests(null);
  if (dir) {
    chmodSync(join(dir, 'locked'), 0o755);
    rmSync(dir, { recursive: true, force: true });
    dir = '';
  }
});

describe.skipIf(!canLock).each([
  ['bundle/lib/policy.mjs', bundle],
  ['control-plane lib/policy.ts', controlPlane],
] as const)('%s — the policy file', (_name, m) => {
  it('REFUSAL: a policy file in a folder that cannot be entered stops the gateway', () => {
    dir = mkdtempSync(join(tmpdir(), 'suveren-policy-locked-'));
    mkdirSync(join(dir, 'locked'));
    writeFileSync(join(dir, 'locked', 'gateway-policy.json'), JSON.stringify({ AsUrl: 'https://as.company.internal' }));
    chmodSync(join(dir, 'locked'), 0o000);
    m._setSystemPolicyLocationsForTests({ file: join(dir, 'locked', 'gateway-policy.json') });
    expect(() => m.readPolicy()).toThrow(/Could not check the policy file .*EACCES.*The gateway stops here/);
  });

  it('a file that does not exist is "no policy"', () => {
    dir = mkdtempSync(join(tmpdir(), 'suveren-policy-locked-'));
    mkdirSync(join(dir, 'locked'));
    m._setSystemPolicyLocationsForTests({ file: join(dir, 'locked', 'gateway-policy.json') });
    expect(m.readPolicy().locked.size).toBe(0);
  });
});
