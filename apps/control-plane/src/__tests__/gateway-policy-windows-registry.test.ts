/**
 * The REAL Windows registry path — `reg add` → readPolicy() → `reg delete`.
 *
 * Everything else in gateway-policy.test.ts exercises `parseRegQueryOutput`
 * against captured fixture text, which proves the parser but nothing about
 * whether `reg query`'s actual output on a real Windows machine matches that
 * fixture, or whether `spawnSync('reg', …)` even works the way this module
 * assumes (quoting, exit codes, locale). Only a real `reg.exe` invocation on
 * a real Windows runner can catch that — see doc/engineering.md rule 7 ("CI
 * runs where users run"): a parser with no OS underneath it guards nothing.
 *
 * Writes to HKCU (no admin rights needed), always cleans up via `reg
 * delete`, and skips entirely on non-Windows — this is the one test in the
 * repo that cannot run on a developer's Mac, by design; .github/workflows/
 * bundle-smoke.yml's `unit` job runs `pnpm -r test` on windows-latest, which
 * is where this actually executes.
 *
 * Two isolation concerns this file owns, both learned from a real CI
 * failure (`pnpm -r test` runs every workspace package in parallel):
 *
 *   1. `vitest.setup.ts` sets `SUVEREN_POLICY_REGISTRY=off` globally so every
 *      OTHER test is hermetic against the real registry. This file is the
 *      one place that explicitly opts back IN (`SUVEREN_POLICY_REGISTRY`
 *      set to anything other than 'off').
 *   2. Every test here points `SUVEREN_POLICY_REGISTRY_KEY` at a UNIQUE
 *      per-test key, not the real documented one — an mcp-server test
 *      running at the same time (different process, same machine) was
 *      seeing this file's real HKCU writes mid-run, because both were
 *      reading/writing the one real key.
 *
 * `gateway-policy.test.ts` separately asserts that the DEFAULT key (no
 * override) is the documented production path — this file never exercises
 * that default, on purpose.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  readPolicy,
  registryKeyPath,
  readRegistryKeyWithPowerShell,
  windowsSystemRoot,
  _resetPolicyCacheForTests,
  _setSystemPolicyLocationsForTests,
} from '../lib/policy';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/** A fresh, never-before-used base key per test — set as
 *  SUVEREN_POLICY_REGISTRY_KEY so registryKeyPath()/readPolicy() use it
 *  instead of the real documented one. */
let baseKey: string;

function regAdd(name: string, type: 'REG_SZ' | 'REG_DWORD' | 'REG_EXPAND_SZ', value: string): void {
  const path = registryKeyPath('HKCU');
  const res = spawnSync('reg', ['add', path, '/v', name, '/t', type, '/d', value, '/f'], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`reg add ${name} failed (status ${res.status}): ${res.stderr || res.stdout}`);
  }
}

function regDeleteKey(): void {
  // /f suppresses the confirmation prompt; a missing key exits non-zero,
  // which is fine — there is nothing left to clean up either way.
  spawnSync('reg', ['delete', registryKeyPath('HKCU'), '/f'], { encoding: 'utf8' });
}

/** Deny (or allow again) reading the test key's values and subkeys to the user running the tests. PowerShell, with
 *  the key passed through the environment; READ_CONTROL stays allowed, so the rule can be taken off again. */
function denyReading(on: boolean): void {
  // Windows PowerShell 5.1 with a clean module path: a PowerShell 7 PSModulePath inherited from the runner breaks
  // its own module loading.
  // Get-Acl cannot read a key whose values are denied (it returns nothing), so the rule is changed through a handle
  // opened only for ReadPermissions + ChangePermissions, which the key's owner always has.
  const script =
    "$ErrorActionPreference = 'Stop'; " +
    "$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:K, [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree, [System.Security.AccessControl.RegistryRights]'ReadPermissions, ChangePermissions'); " +
    "if ($null -eq $k) { throw 'test key not found' }; $sec = $k.GetAccessControl(); " +
    "$r = New-Object System.Security.AccessControl.RegistryAccessRule([System.Security.Principal.WindowsIdentity]::GetCurrent().Name, 'QueryValues,EnumerateSubKeys', 'Deny'); " +
    (on ? '$sec.AddAccessRule($r); ' : '$null = $sec.RemoveAccessRule($r); ') +
    '$k.SetAccessControl($sec); $k.Close()';
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PSMODULEPATH')), K: baseKey },
  });
  if (res.status !== 0) throw new Error(`could not change the test key's ACL: ${res.stderr || res.stdout}`);
}

// Starting Windows PowerShell takes seconds on a CI runner: real-registry tests get room, their checks are unchanged.
describe.skipIf(process.platform !== 'win32')('policy.ts — real Windows registry (HKCU)', { timeout: 30_000 }, () => {
  beforeEach(() => {
    baseKey = `SOFTWARE\\Policies\\Suveren\\GatewayTest-${randomUUID()}`;
    process.env.SUVEREN_POLICY_REGISTRY_KEY = baseKey;
    // Override vitest.setup.ts's global 'off' — this is the one file that
    // needs the real `reg` binary invoked, just never against the real key.
    process.env.SUVEREN_POLICY_REGISTRY = 'on';
    delete process.env.SUVEREN_POLICY_FILE;
    _resetPolicyCacheForTests();
  });

  afterEach(() => {
    regDeleteKey();
    delete process.env.SUVEREN_POLICY_FILE;
    delete process.env.SUVEREN_POLICY_REGISTRY_KEY;
    delete process.env.SUVEREN_POLICY_REGISTRY;
    _resetPolicyCacheForTests();
  });

  it('reads AsUrl (REG_SZ) and Simulation (REG_DWORD) written by `reg add`, end to end', () => {
    regAdd('AsUrl', 'REG_SZ', 'https://as.company.internal');
    regAdd('Simulation', 'REG_DWORD', '1');
    _resetPolicyCacheForTests();

    const r = readPolicy();
    expect(r.policy.asUrl).toBe('https://as.company.internal');
    expect(r.policy.simulation).toBe(true);
    expect(r.locked.has('asUrl')).toBe(true);
    expect(r.locked.has('simulation')).toBe(true);
  });

  it('REFUSAL: an invalid real registry AsUrl throws — not just the fixture-based parser test', () => {
    regAdd('AsUrl', 'REG_SZ', 'not-a-url');
    _resetPolicyCacheForTests();
    expect(() => readPolicy()).toThrow(/Invalid policy AsUrl/);
  });

  it('`reg delete` removes the key — readPolicy reverts to unlocked on the next read', () => {
    regAdd('Simulation', 'REG_DWORD', '1');
    _resetPolicyCacheForTests();
    expect(readPolicy().policy.simulation).toBe(true);

    regDeleteKey();
    _resetPolicyCacheForTests();
    expect(readPolicy().policy.simulation).toBeUndefined();
    expect(readPolicy().locked.size).toBe(0);
  });

  it('REFUSAL: IT\'s registry key wins — SUVEREN_POLICY_REGISTRY=off and a moved key do not unlock it', () => {
    // The test's unique key plays IT's real key (in-process hook, not an
    // environment variable); the switches then try to look away from it.
    regAdd('AsUrl', 'REG_SZ', 'https://as.company.internal');
    _setSystemPolicyLocationsForTests({ registryBaseKey: baseKey, file: join(tmpdir(), `absent-${randomUUID()}.json`) });
    process.env.SUVEREN_POLICY_REGISTRY = 'off';
    process.env.SUVEREN_POLICY_REGISTRY_KEY = `SOFTWARE\\Policies\\Suveren\\Nowhere-${randomUUID()}`;
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const r = readPolicy();
      expect(r.policy.asUrl).toBe('https://as.company.internal');
      expect(r.locked.has('asUrl')).toBe(true);
    } finally {
      stderr.mockRestore();
      process.env.SUVEREN_POLICY_REGISTRY_KEY = baseKey; // so afterEach deletes the right key
      _setSystemPolicyLocationsForTests(null);
    }
  });

  it('finds the Windows folder through the kernel (\\\\?\\GLOBALROOT\\SystemRoot): the same folder Windows reports', () => {
    const root = windowsSystemRoot();
    expect(root).toMatch(/^[A-Za-z]:\\[^\\]/);
    expect(root.toLowerCase()).toBe(String(process.env.SystemRoot).toLowerCase());
  });

  it('PowerShell reads the same key reg.exe wrote: text (also non-ASCII) and DWORD', () => {
    regAdd('AsUrl', 'REG_SZ', 'https://as.company.internal');
    regAdd('Team', 'REG_SZ', 'Équipe Nord – Größe ✓');
    regAdd('Simulation', 'REG_DWORD', '1');
    const r = readRegistryKeyWithPowerShell(registryKeyPath('HKCU'));
    expect(r.present).toBe(true);
    expect(r.values).toEqual({ AsUrl: 'https://as.company.internal', Team: 'Équipe Nord – Größe ✓', Simulation: 1 });
  });

  it('PowerShell: a key that does not exist is "not present"; an empty key is present', () => {
    expect(readRegistryKeyWithPowerShell(registryKeyPath('HKCU'))).toEqual({ present: false, values: {} });
    expect(readRegistryKeyWithPowerShell(`HKCU\\SOFTWARE\\Suveren-NoSuchParent-${randomUUID()}\\Gateway`)).toEqual({ present: false, values: {} });
    regAdd('Unrelated', 'REG_SZ', 'x');
    expect(readRegistryKeyWithPowerShell(registryKeyPath('HKCU'))).toEqual({ present: true, values: {} });
  });
  it('PowerShell expands a REG_EXPAND_SZ value only with fixed values, never with the gateway\'s own environment', () => {
    regAdd('Team', 'REG_EXPAND_SZ', '%USERPROFILE%\\x');
    const before = process.env.USERPROFILE;
    process.env.USERPROFILE = 'C:\\chosen-by-someone';
    try {
      const r = readRegistryKeyWithPowerShell(registryKeyPath('HKCU'));
      expect(r.values.Team).toBe(`${windowsSystemRoot().slice(0, 2)}\\Users\\Default\\x`);
    } finally {
      process.env.USERPROFILE = before;
    }
  });

  it('REFUSAL: a key whose values this user may not read stops the gateway — reg.exe and PowerShell both refused', () => {
    regAdd('AsUrl', 'REG_SZ', 'https://as.company.internal');
    denyReading(true);
    try {
      expect(() => readRegistryKeyWithPowerShell(registryKeyPath('HKCU'))).toThrow();
      _setSystemPolicyLocationsForTests({ registryBaseKey: baseKey, file: join(tmpdir(), `absent-${randomUUID()}.json`) });
      _resetPolicyCacheForTests();
      expect(() => readPolicy()).toThrow(/Could not read the registry policy .*The gateway stops here/s);
    } finally {
      _setSystemPolicyLocationsForTests(null);
      denyReading(false);
    }
  });
});
