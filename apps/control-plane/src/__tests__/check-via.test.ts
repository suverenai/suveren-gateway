/**
 * What a check was really given with: the signing path that ran says so (Touch ID helper, Windows Hello standing in for the
 * password, the typed unlock password), and it travels with the AI proposal's give so the AI is told the true method.
 * Real vault, real password check key, the helper's fake (software P-256, no touch). Not covered here: a real Touch ID or Windows Hello prompt.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { fileURLToPath } from 'node:url';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vault } from '../lib/vault';
import { CheckKeyStore, PlatformChecks, type PresenceGate } from '../lib/platform-checks';
import { PlatformHelper } from '../lib/platform-helper';
import { UnlockLimiter } from '../lib/unlock-limiter';
import { noteProposalGiven, proposalGiveState, type CeremonyDeps } from '../lib/mandate-ceremony';

const FAKE = fileURLToPath(new URL('../../../../packages/unlock-helper/test/fake-helper.mjs', import.meta.url));
const FAST = { scrypt: { N: 1024, r: 8, p: 1 }, deviceKeys: true };
const PW = 'correct horse battery';
const OBJECT = new TextEncoder().encode(JSON.stringify({ typ: 'suveren-platform-unlock', v: 1, action: 'enable', nonce: 'n', issued_at: 1 }));

const hosts: PlatformHelper[] = [];
afterEach(() => { for (const h of hosts.splice(0)) h.close(); });

const mac = (): PlatformHelper => {
  const h = new PlatformHelper({ platform: 'darwin', locate: () => ({ spec: { command: process.execPath, args: [FAKE], env: { ...process.env }, files: [] } }), idleMs: 30, touchTimeoutMs: 20_000 });
  hosts.push(h);
  return h;
};
const noHelper = (platform: 'linux' | 'win32'): PlatformHelper => {
  const h = new PlatformHelper({ platform, locate: () => ({ unavailable: 'unsupported_platform' }) });
  hosts.push(h);
  return h;
};

async function rig(host: PlatformHelper, presence?: PresenceGate) {
  const vault = new Vault(mkdtempSync(join(tmpdir(), 'check-via-')), FAST);
  await vault.createWithPassword(PW, 'u1');
  const checks = new PlatformChecks(host, { verifyPassword: (pw) => vault.verifyPassword(pw), limiter: new UnlockLimiter() }, presence);
  return { checks, key: await checks.createKey() };
}

describe('the signing path says what the check was given with', () => {
  it('the Touch ID helper: touch-id', async () => {
    const { checks, key } = await rig(mac());
    expect((await checks.sign(key, OBJECT)).via).toBe('touch-id');
  });

  it('the password check key with the typed unlock password: password', async () => {
    const { checks, key } = await rig(noHelper('linux'));
    expect((await checks.sign(key, OBJECT, undefined, undefined, { password: PW })).via).toBe('password');
  });

  it('the password check key with Windows Hello standing in for the password: windows-hello', async () => {
    let prompts = 0;
    const { checks, key } = await rig(noHelper('win32'), { available: () => true, confirm: async () => { prompts++; } });
    const r = await checks.sign(key, OBJECT, undefined, undefined, { withPlatform: true });
    expect(r.via).toBe('windows-hello');
    expect(prompts).toBe(1);
  });

  it('a typed password wins over a Windows Hello request: password, and no Windows Hello prompt', async () => {
    let prompts = 0;
    const { checks, key } = await rig(noHelper('win32'), { available: () => true, confirm: async () => { prompts++; } });
    const r = await checks.sign(key, OBJECT, undefined, undefined, { password: PW, withPlatform: true });
    expect(r.via).toBe('password');
    expect(prompts).toBe(0);
  });
});

describe('the method travels with the AI proposal\'s give', () => {
  const deps = {} as CeremonyDeps;
  it.each(['touch-id', 'windows-hello', 'password', 'phone'] as const)('%s is told as it was used', (via) => {
    noteProposalGiven(`prop-${via}`, 'authz_1', 'grant', via);
    expect(proposalGiveState(`prop-${via}`, deps)).toEqual({ given: { authorizationId: 'authz_1', op: 'grant', via } });
  });
  it('a give whose path reports no method carries none (never a guess)', () => {
    noteProposalGiven('prop-none', 'authz_2', 'change');
    expect(proposalGiveState('prop-none', deps)).toEqual({ given: { authorizationId: 'authz_2', op: 'change' } });
  });
});
