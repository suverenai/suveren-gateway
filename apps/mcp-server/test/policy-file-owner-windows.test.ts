/**
 * The REAL owner check of the policy file on Windows (PowerShell reads the owner; real attempts to write), in all three
 * readers. Every other test stubs this check (`_setPolicyFileTrustForTests`) because it starts PowerShell for each read.
 * GitHub's Windows runner user is an administrator, so the test sets the owner itself with icacls and takes the right to
 * write away from its own user with a deny entry (an administrator can write anything that is not denied).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import * as mcpServer from '../src/lib/policy';
import * as controlPlane from '../../control-plane/src/lib/policy';
// @ts-expect-error plain-ESM reader with its own type file
import * as cli from '../../../bundle/lib/policy.mjs';

const readers = [['mcp-server', mcpServer], ['control-plane', controlPlane], ['CLI and server.js (bundle/lib/policy.mjs)', cli]] as const;
const WINDOWS = process.platform === 'win32';
const ADMINISTRATORS = '*S-1-5-32-544';
const PS_TIMEOUT = 120_000;

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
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
});
