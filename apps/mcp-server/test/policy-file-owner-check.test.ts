/**
 * The owner check of the policy file on macOS and Linux, in all three readers (mcp-server, control-plane, bundle/lib/policy.mjs).
 * The real "root owns it" case needs root; these tests stand in for it by naming this test's own user as the trusted one
 * (`trustedUid`) and, where needed, the effective user as root (`euid: 0`). The real root case runs in the Linux container
 * of suveren-e2e (test/program-fingerprint.test.ts).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as mcpServer from '../src/lib/policy';
import * as controlPlane from '../../control-plane/src/lib/policy';
// @ts-expect-error plain-ESM reader with its own type file
import * as cli from '../../../bundle/lib/policy.mjs';

const readers = [['mcp-server', mcpServer], ['control-plane', controlPlane], ['CLI and server.js (bundle/lib/policy.mjs)', cli]] as const;
const posixOnly = process.platform === 'win32';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) { try { chmodSync(d, 0o755); } catch { /* gone */ } rmSync(d, { recursive: true, force: true }); }
  vi.restoreAllMocks();
});

/** base/etc/gateway-policy.json: the file 0644 in a folder 0755, all this user's. Returns the pieces. */
function world(): { base: string; dir: string; file: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'policy-owner-')));
  dirs.push(base);
  chmodSync(base, 0o755);
  const dir = join(base, 'etc');
  mkdirSync(dir, { mode: 0o755 });
  const file = join(dir, 'gateway-policy.json');
  writeFileSync(file, JSON.stringify({ Team: 't1', ConnectorsDir: '/x' }), { mode: 0o644 });
  chmodSync(file, 0o644);
  chmodSync(dir, 0o755);
  return { base, dir, file };
}
const me = process.getuid?.() ?? 0;

describe.each(readers)('%s: the policy file owner check (macOS and Linux)', (_name, m) => {
  const check = (w: { base: string; file: string }, o: { euid?: number } = {}) =>
    m._posixPolicyFileUntrustedReasonForTests(w.file, statSync(w.file), { trustedUid: me, stopAt: w.base, ...o });

  it.skipIf(posixOnly)('only EACCES, EPERM and EROFS count as "cannot write"; any other error leaves the place unprotected (EEXIST, ENOENT, ENOSPC, EDQUOT ...)', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    for (const code of ['EACCES', 'EPERM', 'EROFS']) expect(m.writeAttemptRefused({ code }), code).toBe(true);
    for (const code of ['EEXIST', 'ENOENT', 'ENOSPC', 'EDQUOT', 'EIO', 'ELOOP']) expect(m.writeAttemptRefused({ code }), code).toBe(false);
    expect(m.writeAttemptRefused(new Error('no code'))).toBe(false);
    expect(m.writeAttemptRefused(undefined)).toBe(false);
  });

  it.skipIf(posixOnly)('an error that does not show a refusal is said on stderr', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(m.writeAttemptRefused({ code: 'EACCES' }, '/opt')).toBe(true);
    expect(err).not.toHaveBeenCalled();
    expect(m.writeAttemptRefused({ code: 'ENOENT' }, '/opt')).toBe(false);
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toMatch(/in \/opt failed with ENOENT/);
  });

  it.skipIf(posixOnly || me === 0)('a user who can write to the file or its folder is refused, by a real attempt', () => {
    const w = world();
    // Not root, and the files are this user's own: the write attempts succeed.
    expect(check(w)).toMatch(/can change the file/);
  });

  it.skipIf(posixOnly)('group or others able to write the file are refused even when no write attempt is made (mode)', () => {
    const w = world();
    for (const mode of [0o664, 0o646, 0o666]) {
      chmodSync(w.file, mode);
      expect(check(w, { euid: 0 }), mode.toString(8)).toMatch(/group or others can write to the file/);
    }
  });

  it.skipIf(posixOnly)('group or others able to write the folder are refused even when no write attempt is made (mode)', () => {
    const w = world();
    for (const mode of [0o775, 0o757, 0o777]) {
      chmodSync(w.dir, mode);
      expect(check(w, { euid: 0 }), mode.toString(8)).toMatch(/group or others can create files in its folder/);
    }
  });

  it.skipIf(posixOnly)('a folder above the policy folder that group or others can write is refused', () => {
    const w = world();
    chmodSync(w.base, 0o775);
    expect(check(w, { euid: 0 })).toMatch(/group or others can change the folder .* above it/);
    chmodSync(w.base, 0o755);
    expect(check(w, { euid: 0 })).toBeNull();
  });

  it.skipIf(posixOnly)('a file or folder owned by someone else is refused', () => {
    const w = world();
    expect(m._posixPolicyFileUntrustedReasonForTests(w.file, statSync(w.file), { trustedUid: me + 1, euid: 0, stopAt: w.base })).toMatch(/not owned by root/);
  });

  it.skipIf(posixOnly)('run as root, a correctly protected file counts as IT\'s with no write attempt at all', () => {
    const w = world();
    const writes = vi.spyOn(process.stderr, 'write');
    // This user owns the file here, so a write attempt WOULD succeed and refuse it; root decides by owner, mode and folders only.
    expect(check(w, { euid: 0 })).toBeNull();
    expect(writes).not.toHaveBeenCalled();
  });

  it.skipIf(posixOnly)('a plain file only: a folder in its place is refused', () => {
    const w = world();
    expect(m._posixPolicyFileUntrustedReasonForTests(w.dir, statSync(w.dir), { trustedUid: me, euid: 0, stopAt: w.base })).toMatch(/not a plain file/);
  });

  it.skipIf(posixOnly || process.getuid?.() === 0)('the reader opens the file once: a link in its place is read, never trusted, with a warning', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const w = world();
    const link = join(w.base, 'link.json');
    symlinkSync(w.file, link);
    const read = m._readSystemPolicyFileForTests(link);
    expect(read.present).toBe(true);
    expect(read.values.Team).toBe('t1');
    expect(read.untrustedReason).toMatch(/is a link or junction/);
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toMatch(/WARNING: the policy file/);
  });

  it.skipIf(posixOnly)('no file is "not present", with no warning and no check', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const w = world();
    const read = m._readSystemPolicyFileForTests(join(w.dir, 'missing.json'));
    expect(read.present).toBe(false);
    expect(read.untrustedReason).toBeUndefined();
    expect(err).not.toHaveBeenCalled();
  });

  it.skipIf(posixOnly)('the content comes from the file that was checked, even when another file takes its place in between', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const w = world();
    const other = join(w.dir, 'other.json');
    writeFileSync(other, JSON.stringify({ Team: 'swapped' }));
    // The check runs after the file is opened and before it is read: that is where a swap would have to happen.
    m._setPolicyFileTrustForTests(() => { renameSync(other, w.file); return null; });
    try {
      const read = m._readSystemPolicyFileForTests(w.file);
      expect(read.values.Team).toBe('t1');
    } finally { m._setPolicyFileTrustForTests(null); }
  });
});
