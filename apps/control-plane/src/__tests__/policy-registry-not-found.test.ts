/**
 * `reg query` exits 1 both for "not found" and for "access denied" /
 * "registry editing has been disabled by your administrator". Only a real
 * "not found" may count as "no IT policy"; everything else stops the gateway.
 *
 * Windows' `reg.exe` answers are simulated here (this decision cannot run on
 * macOS or Linux); the real `reg` path runs in
 * gateway-policy-windows-registry.test.ts and bundle-smoke on windows-latest.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

type Answer = { status: number | null; stdout?: string; stderr?: string; error?: Error };
let answers: Record<string, Answer> = {};
const asked: string[] = [];
const commands: string[] = [];

vi.mock('node:child_process', async (orig) => {
  const real = await orig<typeof import('node:child_process')>();
  return {
    ...real,
    spawnSync: (cmd: string, args: string[]) => {
      if (!/reg\.exe$/i.test(cmd) || args[0] !== 'query') return real.spawnSync(cmd, args);
      asked.push(args[1]);
      commands.push(cmd);
      return answers[args[1].toUpperCase()] ?? { status: 1, stdout: '', stderr: 'ERROR: The system was unable to find the specified registry key or value.' };
    },
  };
});

const bundle = await import('../../../../bundle/lib/policy.mjs');
const controlPlane = await import('../lib/policy');

const realPlatform = process.platform;
const KEY = 'SOFTWARE\\Policies\\Suveren\\Gateway';
const found = (path: string, children: string[] = [], values = '') =>
  ({ status: 0, stdout: `\r\n${path.replace(/^HKLM/, 'HKEY_LOCAL_MACHINE').replace(/^HKCU/, 'HKEY_CURRENT_USER')}\r\n${values}${children.map((c) => `${path.replace(/^HKLM/, 'HKEY_LOCAL_MACHINE').replace(/^HKCU/, 'HKEY_CURRENT_USER')}\\${c}`).join('\r\n')}\r\n` });
const denied: Answer = { status: 1, stderr: 'ERROR: Access is denied.' };

beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  answers = {
    'HKLM\\SOFTWARE': found('HKLM\\SOFTWARE', ['Policies']),
    'HKCU\\SOFTWARE': found('HKCU\\SOFTWARE', ['Policies']),
    'HKLM\\SOFTWARE\\POLICIES': found('HKLM\\SOFTWARE\\Policies', ['Microsoft']),
    'HKCU\\SOFTWARE\\POLICIES': found('HKCU\\SOFTWARE\\Policies', ['Microsoft']),
  };
  asked.length = 0;
  commands.length = 0;
});
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform });
  for (const m of [bundle, controlPlane]) m._setSystemPolicyLocationsForTests(null);
});

describe.each([
  ['bundle/lib/policy.mjs', bundle],
  ['control-plane lib/policy.ts', controlPlane],
] as const)('%s — reading IT\'s registry key', (_name, m) => {
  const noFile = () => m._setSystemPolicyLocationsForTests({ file: join(tmpdir(), 'no-such-dir-policy', 'absent.json') });

  it('no Suveren key anywhere: no policy, the gateway runs', () => {
    noFile();
    expect(m.readPolicy().locked.size).toBe(0);
  });

  it('the key exists: its values lock', () => {
    noFile();
    answers[`HKLM\\${KEY}`.toUpperCase()] = found(`HKLM\\${KEY}`, [], '    AsUrl    REG_SZ    https://as.company.internal\r\n');
    expect(m.readPolicy().policy.asUrl).toBe('https://as.company.internal');
  });

  it('REFUSAL: the key is there but reading it is denied — stops, never "no policy"', () => {
    noFile();
    answers['HKLM\\SOFTWARE\\POLICIES'] = found('HKLM\\SOFTWARE\\Policies', ['Microsoft', 'Suveren']);
    answers['HKLM\\SOFTWARE\\POLICIES\\SUVEREN'] = found('HKLM\\SOFTWARE\\Policies\\Suveren', ['Gateway']);
    answers[`HKLM\\${KEY}`.toUpperCase()] = denied;
    expect(() => m.readPolicy()).toThrow(/Could not read the registry policy .*Access is denied/);
  });

  it('REFUSAL: the parent is listed but also unreadable — stops', () => {
    noFile();
    answers['HKLM\\SOFTWARE\\POLICIES'] = found('HKLM\\SOFTWARE\\Policies', ['Suveren']);
    answers['HKLM\\SOFTWARE\\POLICIES\\SUVEREN'] = denied;
    answers[`HKLM\\${KEY}`.toUpperCase()] = denied;
    expect(() => m.readPolicy()).toThrow(/Could not read the registry policy/);
  });

  it('REFUSAL: registry editing disabled by the administrator (nothing readable) — stops', () => {
    noFile();
    const disabled: Answer = { status: 1, stderr: 'ERROR: Registry editing has been disabled by your administrator.' };
    answers = {};
    for (const k of ['HKLM\\SOFTWARE', 'HKCU\\SOFTWARE', 'HKLM\\SOFTWARE\\POLICIES', 'HKCU\\SOFTWARE\\POLICIES']) answers[k] = disabled;
    answers[`HKLM\\${KEY}`.toUpperCase()] = disabled;
    answers['HKLM\\SOFTWARE\\POLICIES\\SUVEREN'] = disabled;
    expect(() => m.readPolicy()).toThrow(/Registry editing has been disabled/);
  });

  it('REFUSAL: reg.exe cannot run at all — stops', () => {
    noFile();
    answers[`HKLM\\${KEY}`.toUpperCase()] = { status: null, error: new Error('spawnSync reg.exe ENOENT') };
    expect(() => m.readPolicy()).toThrow(/ENOENT/);
  });

  it('runs reg.exe by its full System32 path, never through PATH', () => {
    noFile();
    m.readPolicy();
    expect(commands.length).toBeGreaterThan(0);
    for (const c of commands) expect(c).toMatch(/^[A-Z]:\\Windows\\System32\\reg\.exe$/);
  });
});
