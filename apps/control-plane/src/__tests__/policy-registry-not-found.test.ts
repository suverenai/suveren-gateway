/**
 * `reg query` exits 1 both for "not found" and for "access denied" /
 * "registry editing has been disabled by your administrator". Only a real
 * "not found" may count as "no IT policy". When `reg.exe` gives no sure
 * answer, the key is read with Windows PowerShell instead (registry tools
 * disabled by IT block `reg.exe`, not PowerShell); when that fails too, the
 * gateway stops.
 *
 * Windows' `reg.exe` and PowerShell answers are simulated here (this decision
 * cannot run on macOS or Linux), and so is the kernel's answer for the
 * Windows folder; the real tools run in gateway-policy-windows-registry.test.ts
 * and bundle-smoke on windows-latest.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';

type Answer = { status: number | null; stdout?: string; stderr?: string; error?: Error };
let answers: Record<string, Answer> = {};
const asked: string[] = [];
const commands: string[] = [];
type PsCall = { cmd: string; args: string[]; env: Record<string, string | undefined> };
const psCalls: PsCall[] = [];
/** What PowerShell answers, per key (upper case). Default: it cannot read either. */
let psAnswers: Record<string, Answer> = {};
const psDenied: Answer = { status: 3, stdout: 'SUVEREN-ERROR System.Security.SecurityException,Microsoft.PowerShell.Commands.GetItemCommand\r\n' };

// The kernel puts Windows on D: here, while a user planted C:\Windows\System32\reg.exe
// and set SystemDrive/SystemRoot to C:. The gateway must follow the kernel.
const KERNEL_ROOT = 'D:\\Windows';
vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof import('node:fs')>();
  const realpathSync = Object.assign((p: string) => real.realpathSync(p), {
    native: (p: string) => (p === '\\\\?\\GLOBALROOT\\SystemRoot' ? `\\\\?\\${KERNEL_ROOT}` : real.realpathSync.native(p)),
  });
  return {
    ...real,
    realpathSync,
    existsSync: (p: string) => (/^C:\\Windows\\System32\\reg\.exe$/i.test(p) ? true : real.existsSync(p)),
  };
});

vi.mock('node:child_process', async (orig) => {
  const real = await orig<typeof import('node:child_process')>();
  return {
    ...real,
    spawnSync: (cmd: string, args: string[], opts?: { env?: Record<string, string | undefined> }) => {
      if (/powershell\.exe$/i.test(cmd)) {
        const env = opts?.env ?? {};
        psCalls.push({ cmd, args, env });
        return psAnswers[String(env.SUVEREN_POLICY_READ_KEY ?? '').toUpperCase()] ?? psDenied;
      }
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
  psCalls.length = 0;
  psAnswers = {};
  process.env.SystemDrive = 'C:';
  process.env.SystemRoot = 'C:\\Windows';
});
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform });
  delete process.env.SystemDrive;
  delete process.env.SystemRoot;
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

  const disableRegistryTools = () => {
    const disabled: Answer = { status: 1, stderr: 'ERROR: Registry editing has been disabled by your administrator.' };
    answers = {};
    for (const k of ['HKLM\\SOFTWARE', 'HKCU\\SOFTWARE', 'HKLM\\SOFTWARE\\POLICIES', 'HKCU\\SOFTWARE\\POLICIES']) answers[k] = disabled;
    answers[`HKLM\\${KEY}`.toUpperCase()] = disabled;
    answers[`HKCU\\${KEY}`.toUpperCase()] = disabled;
    answers['HKLM\\SOFTWARE\\POLICIES\\SUVEREN'] = disabled;
    answers['HKCU\\SOFTWARE\\POLICIES\\SUVEREN'] = disabled;
  };
  const absent: Answer = { status: 0, stdout: 'SUVEREN-ABSENT\r\n' };

  it('registry editing disabled by the administrator: PowerShell reads IT\'s key — its values lock', () => {
    noFile();
    disableRegistryTools();
    // "https://as.company.internal" as UTF-16 hex, the way the script sends text.
    const hex = [...'https://as.company.internal'].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('');
    psAnswers[`HKEY_LOCAL_MACHINE\\${KEY}`.toUpperCase()] = { status: 0, stdout: `SUVEREN-PRESENT\r\nS AsUrl ${hex}\r\nD Simulation 0\r\nSUVEREN-END\r\n` };
    psAnswers[`HKEY_CURRENT_USER\\${KEY}`.toUpperCase()] = absent;
    const r = m.readPolicy();
    expect(r.policy.asUrl).toBe('https://as.company.internal');
    expect(r.policy.simulation).toBe(false);
  });

  it('registry editing disabled: PowerShell confirms the key does not exist — no policy, the gateway runs', () => {
    noFile();
    disableRegistryTools();
    psAnswers[`HKEY_LOCAL_MACHINE\\${KEY}`.toUpperCase()] = absent;
    psAnswers[`HKEY_CURRENT_USER\\${KEY}`.toUpperCase()] = absent;
    expect(m.readPolicy().locked.size).toBe(0);
  });

  it('REFUSAL: registry editing disabled and PowerShell blocked too (AppLocker) — stops', () => {
    noFile();
    disableRegistryTools();
    psAnswers[`HKEY_LOCAL_MACHINE\\${KEY}`.toUpperCase()] = { status: null, error: new Error('spawnSync powershell.exe EACCES') };
    expect(() => m.readPolicy()).toThrow(/Registry editing has been disabled.*EACCES.*The gateway stops here/s);
  });

  it('REFUSAL: registry editing disabled and PowerShell cannot read the key (access denied) — stops', () => {
    noFile();
    disableRegistryTools();
    expect(() => m.readPolicy()).toThrow(/SecurityException/);
  });

  it('REFUSAL: PowerShell answers something it should not — stops', () => {
    noFile();
    disableRegistryTools();
    for (const stdout of ['', 'SUVEREN-PRESENT\r\nS AsUrl 0068\r\n', 'SUVEREN-PRESENT\r\nS Unknown 0068\r\nSUVEREN-END', 'SUVEREN-PRESENT\r\nS AsUrl xyz\r\nSUVEREN-END', 'SUVEREN-ABSENT\r\nextra']) {
      m._resetPolicyCacheForTests();
      psAnswers[`HKEY_LOCAL_MACHINE\\${KEY}`.toUpperCase()] = { status: 0, stdout };
      expect(() => m.readPolicy(), JSON.stringify(stdout)).toThrow(/Could not read the registry policy/);
    }
  });

  it('PowerShell is only asked when reg.exe gives no sure answer', () => {
    noFile();
    m.readPolicy();
    expect(psCalls).toHaveLength(0);
  });

  it('PowerShell runs from the real Windows folder with a bare environment; the key is data, not code', () => {
    noFile();
    disableRegistryTools();
    psAnswers[`HKEY_LOCAL_MACHINE\\${KEY}`.toUpperCase()] = absent;
    psAnswers[`HKEY_CURRENT_USER\\${KEY}`.toUpperCase()] = absent;
    process.env.PSModulePath = 'C:\\Users\\someone\\my-modules';
    try {
      m.readPolicy();
    } finally {
      delete process.env.PSModulePath;
    }
    expect(psCalls).toHaveLength(2);
    for (const call of psCalls) {
      expect(call.cmd).toBe('D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
      // Every variable Node on Windows would otherwise copy from the gateway's own environment is set, to fixed
      // values from the kernel's Windows folder, so a REG_EXPAND_SZ value cannot expand to anything a user chose.
      expect(call.env).toEqual({
        SystemRoot: 'D:\\Windows',
        windir: 'D:\\Windows',
        // A folder that does not exist: never the gateway's (the user's) PSModulePath, which is set above, and not PowerShell's own
        // module folders either (PowerShell 5.1 then scans them: 13 to 40 seconds per start).
        PSModulePath: 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\SuverenNoModules',
        SystemDrive: 'D:',
        PATH: 'D:\\Windows\\System32;D:\\Windows;D:\\Windows\\System32\\WindowsPowerShell\\v1.0',
        TEMP: 'D:\\Windows\\Temp',
        TMP: 'D:\\Windows\\Temp',
        USERPROFILE: 'D:\\Users\\Default',
        HOMEDRIVE: 'D:',
        HOMEPATH: '\\Users\\Default',
        USERNAME: 'Default',
        USERDOMAIN: 'WORKGROUP',
        LOGONSERVER: '\\\\localhost',
        SUVEREN_POLICY_READ_KEY: call.env.SUVEREN_POLICY_READ_KEY,
      });
      for (const name of ['PATH', 'TEMP', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USERDOMAIN', 'LOGONSERVER', 'SYSTEMDRIVE', 'SYSTEMROOT', 'WINDIR']) {
        expect(Object.keys(call.env).some((k) => k.toUpperCase() === name), name).toBe(true);
      }
      const script = call.args[call.args.length - 1];
      expect(call.args).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script]);
      expect(script).not.toContain('"'); // no quoting trouble on the command line
      expect(script).not.toMatch(/\r|\n/);
      expect(script).not.toContain('Suveren\\Gateway'); // the key comes through the environment
      expect(script).toContain("$PSHOME + '\\Modules\\Microsoft.PowerShell.Management\\Microsoft.PowerShell.Management.psd1'");
      // "Not found" is confirmed by listing the nearest parent, like the reg.exe path.
      expect(script).toContain("Get-ChildItem -LiteralPath $parent -Name");
      expect(script).toContain("if ($names -contains $parts[$d]) { 'SUVEREN-ERROR listed-but-unreadable'; exit 3 }");
      expect(script).toContain("$parts = $env:SUVEREN_POLICY_READ_KEY -split '\\\\'");
    }
    expect(psCalls.map((c) => c.env.SUVEREN_POLICY_READ_KEY)).toEqual([`HKEY_LOCAL_MACHINE\\${KEY}`, `HKEY_CURRENT_USER\\${KEY}`]);
  });

  it('REFUSAL: reg.exe cannot run at all — stops', () => {
    noFile();
    answers[`HKLM\\${KEY}`.toUpperCase()] = { status: null, error: new Error('spawnSync reg.exe ENOENT') };
    expect(() => m.readPolicy()).toThrow(/ENOENT/);
  });

  it('runs reg.exe by its full path in the Windows folder the kernel reports — not a planted C:\\Windows, not SystemDrive/SystemRoot', () => {
    noFile();
    m.readPolicy();
    expect(commands.length).toBeGreaterThan(0);
    for (const c of commands) expect(c).toBe('D:\\Windows\\System32\\reg.exe');
    expect(m.windowsSystemDrive()).toBe('D:');
    expect(m.windowsRegExe()).toBe('D:\\Windows\\System32\\reg.exe');
    m._setSystemPolicyLocationsForTests(null);
    expect(m.systemPolicyFilePath()).toBe('D:\\ProgramData\\Suveren\\gateway-policy.json');
  });
});

describe('parsePowerShellRegistryOutput', () => {
  it('decodes text sent as UTF-16 hex, including non-ASCII, and numbers', () => {
    const hex = (t: string) => [...t].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('');
    const out = bundle.parsePowerShellRegistryOutput(`SUVEREN-PRESENT\r\nS DataDir ${hex('C:\\Daten\\Größe ✓')}\r\nD Port 3600\r\nS Team \r\nSUVEREN-END\r\n`);
    expect(out).toEqual({ present: true, values: { DataDir: 'C:\\Daten\\Größe ✓', Port: 3600, Team: '' } });
    expect(bundle.parsePowerShellRegistryOutput('SUVEREN-ABSENT\r\n')).toEqual({ present: false, values: {} });
    expect(controlPlane.parsePowerShellRegistryOutput('SUVEREN-PRESENT\r\nSUVEREN-END')).toEqual({ present: true, values: {} });
  });
});

describe('the two app mirrors of policy.ts', () => {
  it('are identical (control-plane and mcp-server)', () => {
    const cp = readFileSync(join(__dirname, '..', 'lib', 'policy.ts'), 'utf8');
    const mcp = readFileSync(join(__dirname, '..', '..', '..', 'mcp-server', 'src', 'lib', 'policy.ts'), 'utf8');
    expect(mcp).toBe(cp);
  });
});
