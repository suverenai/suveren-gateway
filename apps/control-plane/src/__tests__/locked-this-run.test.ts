/** /health's `lockedThisRun` (lib/locked-this-run.ts), with a real vault: the unlock page picks the restart or the locked sentence by it. */
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vault } from '../lib/vault';
import { trackLockedThisRun } from '../lib/locked-this-run';

const FAST = { scrypt: { N: 1024, r: 8, p: 1 } };

describe('lockedThisRun', () => {
  it('after a start: absent (the restart sentence)', () => {
    const vault = new Vault(mkdtempSync(join(tmpdir(), 'ltr-')));
    expect(trackLockedThisRun(vault)()).toEqual({});
  });
  it('unlocked: absent; locked after that (a Logout): true; unlocked again: absent', async () => {
    const vault = new Vault(mkdtempSync(join(tmpdir(), 'ltr-')), { ...FAST, deviceKeys: true });
    const health = trackLockedThisRun(vault);
    await vault.createWithPassword('correct horse battery staple', 'u1');
    expect(vault.isUnlocked()).toBe(true);
    expect(health()).toEqual({});
    vault.clearKey();
    expect(health()).toEqual({ lockedThisRun: true });
    await vault.unlockWithPassword('correct horse battery staple');
    expect(health()).toEqual({});
  });
});
