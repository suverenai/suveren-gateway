/**
 * The REAL owner check of the policy file on Windows (PowerShell reads the owner; real attempts to write), in all three
 * readers. Every other test stubs this check (`_setPolicyFileTrustForTests`) because it starts PowerShell for each read.
 * GitHub's Windows runner user is an administrator, so the test sets the owner itself with icacls and takes the right to
 * write away from its own user with a deny entry (an administrator can write anything that is not denied).
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import * as mcpServer from '../src/lib/policy';
import * as controlPlane from '../../control-plane/src/lib/policy';
import { runCheckManifestCli } from '../bin/check-manifest-cli';
import { _checkParentsForTests, _setOwnerCheckForTests } from '../src/lib/company-connectors';
// @ts-expect-error plain-ESM reader with its own type file
import * as cli from '../../../bundle/lib/policy.mjs';

const readers = [['mcp-server', mcpServer], ['control-plane', controlPlane], ['CLI and server.js (bundle/lib/policy.mjs)', cli]] as const;
const WINDOWS = process.platform === 'win32';
const ADMINISTRATORS = '*S-1-5-32-544';
const PS_TIMEOUT = 120_000;

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const [, m] of readers) m.judgePolicyFileByAccessList(false);
  mcpServer._setSystemPolicyLocationsForTests(null);
  mcpServer._resetPolicyCacheForTests();
  for (const d of dirs.splice(0)) {
    spawnSync('icacls', [d, '/reset', '/t', '/c', '/q']);
    rmSync(d, { recursive: true, force: true });
  }
});

function icacls(...args: string[]): void {
  const r = spawnSync('icacls', args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`icacls ${args.join(' ')} failed: ${r.stdout}${r.stderr}`);
}
function mySid(): string {
  const r = spawnSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' });
  const sid = /"(S-1-[0-9-]+)"\s*$/.exec(r.stdout.trim())?.[1];
  if (!sid) throw new Error(`cannot read this user's SID: ${r.stdout}${r.stderr}`);
  return `*${sid}`;
}

/** A folder and a policy file in it. `owner` owns both; `closed` takes writing away from this user (deny entries). */
function policyFile(owner: string, closed: boolean): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'policy-owner-win-'));
  dirs.push(dir);
  const sub = join(dir, 'Suveren');
  mkdirSync(sub);
  const file = join(sub, 'gateway-policy.json');
  writeFileSync(file, JSON.stringify({ Team: 't1', ConnectorsDir: 'C:\\Program Files\\Suveren\\connectors' }));
  icacls(file, '/setowner', owner);
  icacls(sub, '/setowner', owner);
  if (closed) {
    const me = mySid();
    // Only the two rights that write file data and add to a folder. Wider denies (generic write, attributes, delete) made opening
    // the file to READ fail too (EPERM): the system's open asks for more than data.
    icacls(file, '/deny', `${me}:(WD,AD)`);
    icacls(sub, '/deny', `${me}:(OI)(CI)(WD,AD)`);
  }
  return { dir, file };
}

/** The security descriptors of a file and its folder as the check reads them, for a failure message. */
function sddlsOf(file: string): string {
  const script = "Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1'); " +
    `(Microsoft.PowerShell.Security\\Get-Acl -LiteralPath '${file}').Sddl; (Microsoft.PowerShell.Security\\Get-Acl -LiteralPath '${dirname(file)}').Sddl`;
  const root = mcpServer.windowsSystemRoot();
  const r = spawnSync(`${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', env: mcpServer.powerShellEnv(root, '') });
  return `${r.stdout}${r.stderr}`.trim();
}

/**
 * A policy file locked the way it-settings-guide.md says: the rights are set on its folder only (inherited rights removed,
 * SYSTEM and Administrators full control, Users read and run) and the file inherits them; both owned by Administrators. This
 * administrator can still write it (nothing is denied). `extra` adds one more grant on the file, `folderExtra` on the folder
 * (icacls grants such as `*S-1-5-32-545:(M)`).
 */
function lockedAsGuideSays(extra?: string, folderExtra?: string): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'policy-acl-win-'));
  dirs.push(dir);
  const sub = join(dir, 'Suveren');
  mkdirSync(sub);
  const connectors = join(dir, 'connectors');
  mkdirSync(connectors);
  const file = join(sub, 'gateway-policy.json');
  writeFileSync(file, JSON.stringify({ Team: 't1', ConnectorsDir: connectors }));
  icacls(sub, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', `${ADMINISTRATORS}:(OI)(CI)F`, '*S-1-5-32-545:(OI)(CI)RX');
  icacls(file, '/reset');
  for (const p of [sub, file]) icacls(p, '/setowner', ADMINISTRATORS);
  if (extra) icacls(file, '/grant', extra);
  if (folderExtra) icacls(sub, '/grant', folderExtra);
  return { dir, file };
}

describe.each(readers)('%s: the real Windows owner check', (_name, m) => {
  it.skipIf(!WINDOWS)('a file and folder owned by Administrators that this user cannot change are IT\'s', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { file } = policyFile(ADMINISTRATORS, true);
    const started = Date.now();
    const read = m._readSystemPolicyFileForTests(file);
    const took = Date.now() - started;
    console.error(`[policy-owner-check] the real check took ${took} ms`);
    // Not asserted: the first PowerShell start on a cold runner took 2.5 to 40 seconds (the time is the evidence to read in the log).
    expect(read.untrustedReason).toBeUndefined();
    expect(m._mergeBySourceForTests([read]).merged.ConnectorsDir).toBe('C:\\Program Files\\Suveren\\connectors');
  }, PS_TIMEOUT);

  it.skipIf(!WINDOWS)('a file owned by this user is not IT\'s, and says who owns it', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { file } = policyFile(mySid(), true);
    const read = m._readSystemPolicyFileForTests(file);
    expect(read.untrustedReason).toMatch(/not owned by Administrators or SYSTEM/);
    expect(m._mergeBySourceForTests([read]).merged.ConnectorsDir).toBeUndefined();
    expect(read.values.Team).toBe('t1'); // the keys 0.56.0 honoured are kept
  }, PS_TIMEOUT);

  it.skipIf(!WINDOWS)('a file owned by Administrators that this administrator can still write is not IT\'s', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { file } = policyFile(ADMINISTRATORS, false);
    const read = m._readSystemPolicyFileForTests(file);
    expect(read.untrustedReason).toMatch(/can change the file|can create files/);
  }, PS_TIMEOUT);

  it.skipIf(!WINDOWS)('check-manifest --as-it (judged by the access list): a file locked as the guide says is IT\'s, though this administrator can write it', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { file } = lockedAsGuideSays();
    expect(m._readSystemPolicyFileForTests(file).untrustedReason).toMatch(/can change the file/); // the gateway's judgement as this administrator
    m.judgePolicyFileByAccessList(true);
    expect(m._readSystemPolicyFileForTests(file).untrustedReason, sddlsOf(file)).toBeUndefined();
  }, PS_TIMEOUT);

  it.skipIf(!WINDOWS)('check-manifest --as-it: a file that Users may change, or that this user owns, is still not IT\'s', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    m.judgePolicyFileByAccessList(true);
    const usersMayChange = lockedAsGuideSays('*S-1-5-32-545:(M)').file;
    expect(m._readSystemPolicyFileForTests(usersMayChange).untrustedReason).toBe('a user who is not an administrator can change the file or its folder');
    // IT's warning names the file and ends with the IT-mode reason (not "the user running the gateway", who is IT here).
    expect(stderr.mock.calls.map((c) => String(c[0])).join('')).toContain(`WARNING: the policy file ${usersMayChange} does not count as IT's: a user who is not an administrator can change the file or its folder.`);
    expect(m._readSystemPolicyFileForTests(lockedAsGuideSays(undefined, '*S-1-5-32-545:(CI)(AD)').file).untrustedReason).toBe('a user who is not an administrator can change the file or its folder');
    const own = policyFile(mySid(), true);
    expect(m._readSystemPolicyFileForTests(own.file).untrustedReason).toMatch(/not owned by Administrators or SYSTEM/);
  }, PS_TIMEOUT);
});

describe('check-manifest --as-it on Windows with IT\'s policy file (the real check, run by an administrator)', () => {
  // The connectors folder is a temp folder: who owns it is not what this is about (company-connectors.test.ts is). The POLICY
  // file's check is the real one.
  beforeEach(() => { _checkParentsForTests(false); _setOwnerCheckForTests((paths) => new Map(paths.map((p) => [p, true] as const))); });
  afterEach(() => { _setOwnerCheckForTests(null); _checkParentsForTests(true); });
  // The owner-approved last line when --as-it / --fingerprints stop on IT's policy file.
  const STOPPED = "Stopped: IT's policy file is not safe. Fix it, then run this command again.";
  const lastLine = (text: string): string => text.split('\n').pop() ?? '';
  async function run(args: string[]): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    const code = await runCheckManifestCli(args, { out: (l) => lines.push(l) });
    return { code, text: lines.join('\n') };
  }

  it.skipIf(!WINDOWS)('finds the ConnectorsDir in a file locked as the guide says; plain check-manifest as this administrator does not', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { file } = lockedAsGuideSays();
    mcpServer._setSystemPolicyLocationsForTests({ file });
    const asIt = await run(['--as-it']);
    expect(asIt.text, sddlsOf(file)).not.toContain('no IT policy names a ConnectorsDir');
    expect(asIt.text).toContain('Nothing to check: no connector folders were found.');
    expect(asIt.text).not.toContain(STOPPED);
    mcpServer._resetPolicyCacheForTests();
    const plain = await run([]);
    expect(plain.text).toContain('No folder given, and no IT policy names a ConnectorsDir.');
    expect(plain.code).toBe(2);
  }, PS_TIMEOUT);

  it.skipIf(!WINDOWS)('refuses a file Users may change, also with --as-it', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { file } = lockedAsGuideSays('*S-1-5-32-545:(M)');
    mcpServer._setSystemPolicyLocationsForTests({ file });
    const asIt = await run(['--as-it']);
    expect(asIt.code).toBe(2);
    expect(lastLine(asIt.text)).toBe(STOPPED);
    // With a folder given it stops too, never "ok" against a policy whose connector keys were dropped.
    const folder = mkdtempSync(join(tmpdir(), 'as-it-folder-'));
    try {
      mcpServer._resetPolicyCacheForTests();
      const withFolder = await run(['--as-it', folder]);
      expect(withFolder.code).toBe(2);
      expect(withFolder.text).not.toContain('Nothing to check');
      expect(lastLine(withFolder.text)).toBe(STOPPED);
      mcpServer._resetPolicyCacheForTests();
      const fingerprints = await run(['--fingerprints', folder]);
      expect(fingerprints.code).toBe(2);
      expect(lastLine(fingerprints.text)).toBe(STOPPED);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  }, PS_TIMEOUT);
});

describe('the access-list judgement is switched on only by check-manifest', () => {
  it('no file but check-manifest-cli.ts and the check-manifest command of the CLI (and the policy readers that define it) calls judgePolicyFileByAccessList', () => {
    const root = resolve(__dirname, '..', '..', '..');
    const r = spawnSync('git', ['grep', '-l', 'judgePolicyFileByAccessList', '--', 'apps', 'bundle', 'packages'], { cwd: root, encoding: 'utf8' });
    expect(r.status).toBe(0);
    const files = r.stdout.split(/\r?\n/).filter(Boolean).filter((f) => !/\.test\.ts$/.test(f));
    expect(files.sort()).toEqual([
      'apps/control-plane/src/lib/policy.ts', 'apps/mcp-server/bin/check-manifest-cli.ts', 'apps/mcp-server/src/lib/policy.ts',
      'bundle/bin/suveren-gateway.js', 'bundle/lib/policy.d.mts', 'bundle/lib/policy.mjs',
    ]);
  });
});
