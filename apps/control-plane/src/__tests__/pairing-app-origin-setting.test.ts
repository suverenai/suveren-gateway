/**
 * The phone app address of a company's own Authority Server: IT policy `AppOrigin` > SUVEREN_APP_ORIGIN > the saved
 * setting (`config set app-origin`) > app.suveren.ai for suveren.ai > none. The Authority Server is never asked.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { DevicePairing } from '../lib/device-pairing';
import { readPolicy, _resetPolicyCacheForTests, _setPolicyFileTrustForTests, _setSystemPolicyLocationsForTests } from '../lib/policy';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'app-origin-'));
const on = (asUrl: string, saved?: string) => new DevicePairing({
  vault: { onLocked: () => {} }, client: { asUrl, call: async () => ({ status: 200, body: {} }) },
  ...(saved !== undefined ? { savedAppOrigin: () => saved } : {}),
} as never);

const prev = process.env.SUVEREN_APP_ORIGIN;
afterEach(() => {
  if (prev === undefined) delete process.env.SUVEREN_APP_ORIGIN; else process.env.SUVEREN_APP_ORIGIN = prev;
  _setSystemPolicyLocationsForTests(null); _setPolicyFileTrustForTests(null); _resetPolicyCacheForTests();
});

function policy(json: object) {
  const file = join(dir, 'policy.json');
  writeFileSync(file, JSON.stringify(json));
  _setSystemPolicyLocationsForTests({ file }); _setPolicyFileTrustForTests(() => null); _resetPolicyCacheForTests(); // stands for IT's protected file
}

describe('the saved phone app address', () => {
  it('names the address for a company server that names none otherwise', async () => {
    delete process.env.SUVEREN_APP_ORIGIN;
    expect(await on('https://as.company.example', 'https://approve.company.example').appOrigin()).toBe('https://approve.company.example');
  });
  it('is beaten by SUVEREN_APP_ORIGIN, and a bad saved value gives none', async () => {
    process.env.SUVEREN_APP_ORIGIN = 'https://env.company.example';
    expect(await on('https://as.company.example', 'https://saved.company.example').appOrigin()).toBe('https://env.company.example');
    delete process.env.SUVEREN_APP_ORIGIN;
    expect(await on('https://as.company.example', 'https://x.example/path').appOrigin()).toBeUndefined();
  });
  it('is beaten by the IT policy AppOrigin, which is locked', async () => {
    policy({ AppOrigin: 'https://app.it.example/' });
    process.env.SUVEREN_APP_ORIGIN = 'https://env.company.example';
    expect(readPolicy().locked.has('appOrigin')).toBe(true);
    expect(await on('https://as.company.example', 'https://saved.company.example').appOrigin()).toBe('https://app.it.example');
  });
  it('a policy AppOrigin that is not a bare origin refuses to load, naming the key', () => {
    policy({ AppOrigin: 'https://app.it.example/path' });
    expect(() => readPolicy()).toThrow(/Invalid policy AppOrigin/);
  });
});
