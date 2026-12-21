/**
 * `ConnectorFingerprints` (what IT recorded as each company connector's program fingerprint) and the rule it shares with
 * `ConnectorsDir`: both come from machine-wide policy only, never from HKCU (the person's own hive) and never from the test
 * switches. All three copies of the policy reader agree, and a bad value never stops the gateway.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as mcpServer from '../src/lib/policy';
import * as controlPlane from '../../control-plane/src/lib/policy';
// @ts-expect-error plain-ESM reader with its own type file
import * as cli from '../../../bundle/lib/policy.mjs';

const dirs: string[] = [];
const saved = { ...process.env };
const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);
const FP_A = `v1:sha256:${HEX_A}`;
const FP_B = `v1:sha256:${HEX_B}`;

function policyFile(contents: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'policy-fingerprints-'));
  dirs.push(dir);
  const path = join(dir, 'policy.json');
  writeFileSync(path, JSON.stringify(contents), 'utf8');
  return path;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  for (const m of [mcpServer, controlPlane, cli]) { m._setSystemPolicyLocationsForTests(null); m._setPolicyFileTrustForTests(null); m.judgePolicyFileByAccessList(false); }
  mcpServer._resetPolicyCacheForTests();
  controlPlane._resetPolicyCacheForTests();
  cli._resetPolicyCacheForTests?.();
  vi.restoreAllMocks();
});

const readers = [['mcp-server', mcpServer], ['control-plane', controlPlane], ['CLI and server.js (bundle/lib/policy.mjs)', cli]] as const;

function itPolicy(m: { _setSystemPolicyLocationsForTests: (l: { file: string } | null) => void; _setPolicyFileTrustForTests: (c: (() => null) | null) => void; _resetPolicyCacheForTests: () => void }, contents: unknown): void {
  m._setSystemPolicyLocationsForTests({ file: policyFile(contents) });
  m._setPolicyFileTrustForTests(() => null); // this file stands for IT's protected one: on Windows the real owner check (PowerShell, seconds each) is covered by policy-file-owner-windows.test.ts
  m._resetPolicyCacheForTests();
}

describe.each(readers)('%s reads ConnectorFingerprints', (_name, m) => {
  it('as IT\'s policy, and locks it', () => {
    itPolicy(m, { ConnectorFingerprints: `acme-erp=${FP_A}; acme-crm=${FP_B}` });
    const r = m.readPolicy();
    expect([...r.locked]).toContain('connectorFingerprints');
    const f = r.policy.connectorFingerprints;
    expect(f.ok).toBe(true);
    expect(f.byId.get('acme-erp')).toBe(FP_A);
    expect(f.byId.get('acme-crm')).toBe(FP_B);
  });

  it.each([
    ['empty', ''],
    ['no equals sign', 'acme-erp'],
    ['upper-case digits', `acme-erp=v1:sha256:${'A'.repeat(64)}`],
    ['too short', `acme-erp=v1:sha256:${'a'.repeat(63)}`],
    ['too long', `acme-erp=v1:sha256:${'a'.repeat(65)}`],
    ['unknown version', `acme-erp=v2:sha256:${HEX_A}`],
    ['no prefix', `acme-erp=${HEX_A}`],
    ['space inside', `acme-erp=v1:sha256: ${HEX_A}`],
    ['same id twice', `acme-erp=${FP_A}; acme-erp=${FP_B}`],
    ['trailing separator', `acme-erp=${FP_A};`],
    ['doubled separator', `acme-erp=${FP_A};; acme-crm=${FP_B}`],
    ['not an id', `Acme_ERP=${FP_A}`],
    ['a number', 7],
  ])('a malformed value (%s) does not stop the gateway: it is recorded as not usable', (_what, value) => {
    itPolicy(m, { ConnectorFingerprints: value, Simulation: false });
    const r = m.readPolicy();
    expect(r.policy.connectorFingerprints.ok).toBe(false);
    expect(typeof r.policy.connectorFingerprints.error).toBe('string');
    expect([...r.locked]).toContain('simulation'); // the rest of the policy still reads
  });

  it('spaces around an entry are fine', () => {
    itPolicy(m, { ConnectorFingerprints: `  acme-erp=${FP_A}  ;  acme-crm=${FP_B}  ` });
    expect(m.readPolicy().policy.connectorFingerprints.ok).toBe(true);
  });

  it('is not taken from the test switches (SUVEREN_POLICY_FILE)', () => {
    process.env.SUVEREN_POLICY_FILE = policyFile({ ConnectorFingerprints: `acme-erp=${FP_A}`, Simulation: false });
    m._resetPolicyCacheForTests();
    const r = m.readPolicy();
    expect(r.policy.connectorFingerprints).toBeUndefined();
    expect([...r.locked]).not.toContain('connectorFingerprints');
    expect([...r.locked]).toContain('simulation');
  });

  it('is not set by the environment', () => {
    process.env.SUVEREN_CONNECTOR_FINGERPRINTS = `acme-erp=${FP_A}`;
    itPolicy(m, { Simulation: false });
    expect(m.readPolicy().policy.connectorFingerprints).toBeUndefined();
  });

  it('ConnectorsDir and ConnectorFingerprints are ignored from HKCU, read from HKLM and the file', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const values = { ConnectorsDir: '/hkcu/dir', ConnectorFingerprints: `acme-erp=${FP_A}`, Team: 't1' };
    const hkcu = { values, source: 'HKCU', present: true, userScope: true };
    const file = { values: { Team: 't2' }, source: 'file', present: true };
    const a = m._mergeBySourceForTests([hkcu, file]);
    expect(a.merged.ConnectorsDir).toBeUndefined();
    expect(a.merged.ConnectorFingerprints).toBeUndefined();
    expect(a.merged.Team).toBe('t1'); // other keys keep their HKCU place in the order
    const hklm = { values: { ConnectorsDir: '/hklm/dir', ConnectorFingerprints: `acme-erp=${FP_B}` }, source: 'HKLM', present: true };
    const b = m._mergeBySourceForTests([hklm, hkcu, file]);
    expect(b.merged.ConnectorsDir).toBe('/hklm/dir');
    expect(b.merged.ConnectorFingerprints).toBe(`acme-erp=${FP_B}`);
    // a machine-wide value lower in the order still wins over an HKCU one above it
    const c = m._mergeBySourceForTests([hkcu, { values: { ConnectorsDir: '/file/dir' }, source: 'file', present: true }]);
    expect(c.merged.ConnectorsDir).toBe('/file/dir');
  });
});

describe('parseConnectorFingerprints', () => {
  it('gives the same answer in all three readers', () => {
    const inputs = [`a-b=${FP_A}`, `a-b=${FP_A}; c-d=${FP_B}`, '', 'x', `a-b=v2:sha256:${HEX_A}`, `a-b=${FP_A}; a-b=${FP_A}`];
    for (const v of inputs) {
      const answers = [mcpServer, controlPlane, cli].map((m) => {
        const r = m.parseConnectorFingerprints(v);
        return r.ok ? { ok: true, entries: [...r.byId.entries()] } : { ok: false, error: r.error };
      });
      expect(answers[1]).toEqual(answers[0]);
      expect(answers[2]).toEqual(answers[0]);
    }
  });

  it('names an unknown version', () => {
    const r = mcpServer.parseConnectorFingerprints(`acme-erp=v2:sha256:${HEX_A}`);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/version this gateway does not read/);
  });
});

describe.each(readers)('%s: the policy file on Windows', (_name, m) => {
  const withPlatform = <T,>(platform: string, fn: () => T): T => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: platform });
    try { return fn(); } finally { Object.defineProperty(process, 'platform', original); m._setPolicyFileTrustForTests(null); }
  };

  it('a file that is not protected like IT\'s still gives the keys 0.56.0 honoured, but never ConnectorsDir or ConnectorFingerprints; it warns', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const path = policyFile({ Team: 't1', AsUrl: 'https://as.example.com', ConnectorsDir: '/x', ConnectorFingerprints: `a-b=${FP_A}` });
    m._setPolicyFileTrustForTests(() => 'its folder is not owned by Administrators or SYSTEM');
    const untrusted = withPlatform('win32', () => m._readSystemPolicyFileForTests(path));
    expect(untrusted.present).toBe(true); // as in 0.56.0: IT has a policy, so the test switches stay off
    expect(untrusted.values.Team).toBe('t1');
    expect(untrusted.untrustedReason).toMatch(/not owned/);
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toMatch(/WARNING: the policy file .* does not count as IT's: /);
    const merged = m._mergeBySourceForTests([untrusted]).merged;
    expect(merged.Team).toBe('t1');
    expect(merged.AsUrl).toBe('https://as.example.com');
    expect(merged.ConnectorsDir).toBeUndefined();
    expect(merged.ConnectorFingerprints).toBeUndefined();
    m._setPolicyFileTrustForTests(() => null);
    const trusted = withPlatform('win32', () => m._readSystemPolicyFileForTests(path));
    expect(trusted.untrustedReason).toBeUndefined();
    expect(m._mergeBySourceForTests([trusted]).merged.ConnectorsDir).toBe('/x'); // a trusted file is machine-wide
  });

  it('the "To fix" of the warning: for IT in check-manifest --as-it / --fingerprints on Windows; the gateway\'s own and macOS/Linux unchanged', () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => { lines.push(String(c)); return true; });
    const path = policyFile({ ConnectorsDir: '/x' });
    const warn = (platform: string, itMode: boolean): string => {
      lines.length = 0;
      m.judgePolicyFileByAccessList(itMode);
      m._setPolicyFileTrustForTests(() => 'r', { anyPlatform: true });
      withPlatform(platform, () => m._readSystemPolicyFileForTests(path));
      m.judgePolicyFileByAccessList(false);
      return lines.join('');
    };
    expect(warn('win32', true)).toContain("does not count as IT's: r. ConnectorsDir and ConnectorFingerprints in it are ignored, so company connectors named there are not loaded. The other settings in it are used as before. To fix: only administrators may be able to change the policy file and its folder.\n");
    expect(warn('win32', false)).toContain('To fix: Administrators or SYSTEM must own the file and its folder, neither may be a link or junction, and the user running the gateway must not be able to change them.\n');
    expect(warn('linux', true)).toContain('To fix: root must own the file and every folder above it');
  });

  it('the "is ignored" line names only what exists on the system (HKLM only on Windows)', () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => { lines.push(String(c)); return true; });
    const entry = { values: { ConnectorsDir: '/x' }, source: 'the policy file (/p)', untrustedReason: 'r' };
    withPlatform('linux', () => m._mergeBySourceForTests([entry]));
    withPlatform('win32', () => m._mergeBySourceForTests([entry]));
    expect(lines[0]).toBe("Suveren gateway: ConnectorsDir in the policy file (/p) is ignored. Only the system policy file may set it, and only when it counts as IT's.\n");
    expect(lines[1]).toBe("Suveren gateway: ConnectorsDir in the policy file (/p) is ignored. Only machine-wide policy may set it: the registry under HKLM, or the policy file when it counts as IT's.\n");
  });

  it('readPolicy gives the keys of an untrusted file, no connector keys, and says so in policyFileUntrusted', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const path = policyFile({ Team: 't1', ConnectorsDir: '/x', ConnectorFingerprints: `a-b=${FP_A}` });
    m._setSystemPolicyLocationsForTests({ file: path });
    m._resetPolicyCacheForTests();
    m._setPolicyFileTrustForTests(() => 'the user running the gateway can create files in its folder', { anyPlatform: true });
    const r = m.readPolicy();
    expect(r.policy.team).toBe('t1');
    expect(r.policy.connectorsDir).toBeUndefined();
    expect(r.policy.connectorFingerprints).toBeUndefined();
    expect(r.policyFileUntrusted).toMatch(/can create files/);
    expect(r.policyFileIgnoredKeys).toEqual(['ConnectorsDir', 'ConnectorFingerprints']);
    expect(r.policyFileUntrustedPath).toBe(path);
  });

  it('a key another source supplied is not counted as ignored (a trusted source before the untrusted file)', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const trusted = { values: { ConnectorsDir: '/hklm', ConnectorFingerprints: `a-b=${FP_A}` }, source: 'the registry policy' };
    const untrusted = { values: { ConnectorsDir: '/file', ConnectorFingerprints: `a-b=${FP_A}` }, source: 'the policy file (/p)', untrustedReason: 'r' };
    const both = m._mergeBySourceForTests([trusted, untrusted]);
    expect(both.merged.ConnectorsDir).toBe('/hklm');
    expect(both.ignoredByUntrustedFile).toEqual([]);
    const mixed = m._mergeBySourceForTests([{ ...trusted, values: { ConnectorsDir: '/hklm' } }, untrusted]);
    expect(mixed.ignoredByUntrustedFile).toEqual(['ConnectorFingerprints']);
    expect(m._mergeBySourceForTests([untrusted]).ignoredByUntrustedFile).toEqual(['ConnectorsDir', 'ConnectorFingerprints']);
  });

  it('an untrusted file with only ConnectorFingerprints and no folder anywhere gives no ignored keys', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const path = policyFile({ Team: 't1', ConnectorFingerprints: `a-b=${FP_A}` });
    m._setSystemPolicyLocationsForTests({ file: path });
    m._resetPolicyCacheForTests();
    m._setPolicyFileTrustForTests(() => 'the user running the gateway can create files in its folder', { anyPlatform: true });
    const r = m.readPolicy();
    expect(r.policyFileUntrusted).toBeDefined();
    expect(r.policyFileIgnoredKeys).toBeUndefined();
  });

  it('a long error text from the owner check is cut once, at a word, with no bracket missing', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    // ConnectorsDir set: only then is the owner check run (a file without either connector key is read as it is).
    const path = policyFile({ Team: 't1', ConnectorsDir: '/x' });
    m._setPolicyFileTrustForTests(() => { throw new Error('word '.repeat(80)); });
    const read = withPlatform('win32', () => m._readSystemPolicyFileForTests(path));
    expect(read.untrustedReason).toMatch(/^it could not be checked \(word( word)*…\)$/);
  });

  it('an untrusted file that held neither connector key leaves policyFileIgnoredKeys unset', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const path = policyFile({ Team: 't1' });
    m._setSystemPolicyLocationsForTests({ file: path });
    m._resetPolicyCacheForTests();
    m._setPolicyFileTrustForTests(() => 'the user running the gateway can create files in its folder', { anyPlatform: true });
    const r = m.readPolicy();
    // On Windows a file that sets neither connector key is read as it is, without the owner check.
    if (process.platform !== 'win32') expect(r.policyFileUntrusted).toBeDefined();
    else expect(r.policyFileUntrusted).toBeUndefined();
    expect(r.policyFileIgnoredKeys).toBeUndefined();
  });

  it('a trusted file sets neither', () => {
    const path = policyFile({ Team: 't1', ConnectorsDir: '/x' });
    m._setSystemPolicyLocationsForTests({ file: path });
    m._resetPolicyCacheForTests();
    m._setPolicyFileTrustForTests(() => null, { anyPlatform: true });
    const r = m.readPolicy();
    expect(r.policyFileUntrusted).toBeUndefined();
    expect(r.policyFileIgnoredKeys).toBeUndefined();
  });

  it('an owner that cannot be read does not stop the gateway: the file counts as unprotected, with a warning', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const path = policyFile({ Team: 't1', ConnectorsDir: '/x', ConnectorFingerprints: `a-b=${FP_A}` });
    m._setPolicyFileTrustForTests(() => { throw new Error('PowerShell is blocked for this user'); });
    const read = withPlatform('win32', () => m._readSystemPolicyFileForTests(path));
    expect(read.untrustedReason).toMatch(/could not be checked \(PowerShell is blocked/);
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toMatch(/WARNING: the policy file/);
    const merged = m._mergeBySourceForTests([read]).merged;
    expect(merged.Team).toBe('t1');
    expect(merged.ConnectorsDir).toBeUndefined();
    expect(merged.ConnectorFingerprints).toBeUndefined();
  });

  it('a file that sets neither ConnectorsDir nor ConnectorFingerprints is read with no owner check (no PowerShell at start)', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const path = policyFile({ Team: 't1', AsUrl: 'https://as.example.com' });
    const check = vi.fn(() => 'not owned');
    m._setPolicyFileTrustForTests(check);
    const read = withPlatform('win32', () => m._readSystemPolicyFileForTests(path));
    expect(check).not.toHaveBeenCalled();
    expect(read.untrustedReason).toBeUndefined();
    expect(read.values.Team).toBe('t1');
    expect(err).not.toHaveBeenCalled();
  });

  it('a link or junction in place of the policy file or its folder is untrusted', () => {
    const real = policyFile({ Team: 't1', ConnectorsDir: '/x' });
    const linkDir = mkdtempSync(join(tmpdir(), 'policy-link-'));
    dirs.push(linkDir);
    expect(m.policyFileLinkReason(real)).toBeNull();
    const linkFile = join(linkDir, 'gateway-policy.json');
    symlinkSync(real, linkFile);
    expect(m.policyFileLinkReason(linkFile)).toMatch(process.platform === 'win32' ? /is a link or junction$/ : /is a link$/);
    const linkFolder = join(linkDir, 'Suveren');
    symlinkSync(dirname(real), linkFolder);
    expect(m.policyFileLinkReason(join(linkFolder, 'policy.json'))).toMatch(process.platform === 'win32' ? /is a link or junction$/ : /is a link$/);
    // and the read treats it as untrusted even when the owner check would pass
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    m._setPolicyFileTrustForTests(() => null);
    expect(withPlatform('win32', () => m._readSystemPolicyFileForTests(linkFile)).untrustedReason).toMatch(/link or junction/);
  });

  describe('a file that changes while it is being checked is not trusted', () => {
    const connectorKeys = { Team: 't1', ConnectorsDir: '/x' };
    const readWhile = (path: string, during: () => void) => {
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      m._setPolicyFileTrustForTests(() => { during(); return null; }); // the check passes; what happens to the file during it is the test
      return withPlatform('win32', () => m._readSystemPolicyFileForTests(path));
    };
    it('its settings change during the check', () => {
      const path = policyFile(connectorKeys);
      const read = readWhile(path, () => writeFileSync(path, JSON.stringify({ Team: 't1', ConnectorsDir: '/elsewhere' })));
      expect(read.untrustedReason).toBe('the file changed while it was being checked');
      expect(m._mergeBySourceForTests([read]).merged.ConnectorsDir).toBeUndefined();
    });
    it('another file with the very same settings takes its place during the check (swap and swap back)', () => {
      const path = policyFile(connectorKeys);
      const read = readWhile(path, () => {
        const other = `${path}.other`;
        writeFileSync(other, JSON.stringify(connectorKeys));
        renameSync(other, path);
      });
      expect(read.untrustedReason).toBe('the file changed while it was being checked');
    });
    it('an untouched file is trusted', () => {
      const path = policyFile(connectorKeys);
      const read = readWhile(path, () => {});
      expect(read.untrustedReason).toBeUndefined();
      expect(m._mergeBySourceForTests([read]).merged.ConnectorsDir).toBe('/x');
    });
    it('a file created just after a look-up is checked like any other (no look-up in front of the read)', () => {
      const dir = mkdtempSync(join(tmpdir(), 'policy-late-'));
      dirs.push(dir);
      const path = join(dir, 'policy.json');
      const check = vi.fn(() => 'not owned');
      m._setPolicyFileTrustForTests(check);
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      writeFileSync(path, JSON.stringify(connectorKeys));
      expect(withPlatform('win32', () => m._readSystemPolicyFileForTests(path)).untrustedReason).toBe('not owned');
      expect(check).toHaveBeenCalledTimes(1);
      expect(withPlatform('win32', () => m._readSystemPolicyFileForTests(join(dir, 'absent.json'))).present).toBe(false);
    });
  });

  it('an untrusted file that is not even JSON stops the gateway as it did in 0.56.0', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const dir = mkdtempSync(join(tmpdir(), 'policy-garbage-'));
    dirs.push(dir);
    const path = join(dir, 'policy.json');
    writeFileSync(path, 'not json', 'utf8');
    m._setPolicyFileTrustForTests(() => 'not owned');
    expect(() => withPlatform('win32', () => m._readSystemPolicyFileForTests(path))).toThrow(/Could not parse policy file/);
  });

  // macOS and Linux: the place is root's, but the file can still be the person's (IT copied it in with `sudo mv`, which keeps
  // the owner). The real check runs here, on the test's own file, which this user owns.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('off Windows a file owned by the gateway\'s user is unprotected: the keys 0.56.0 honoured, never ConnectorsDir or ConnectorFingerprints; it warns', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const path = policyFile({ Team: 't1', ConnectorsDir: '/x', ConnectorFingerprints: `a-b=${FP_A}` });
    const read = m._readSystemPolicyFileForTests(path);
    expect(read.present).toBe(true);
    expect(read.untrustedReason).toMatch(/not owned by root/);
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toMatch(/WARNING: the policy file .* To fix: root must own the file/);
    const merged = m._mergeBySourceForTests([read]).merged;
    expect(merged.Team).toBe('t1');
    expect(merged.ConnectorsDir).toBeUndefined();
    expect(merged.ConnectorFingerprints).toBeUndefined();
  });

  it('off Windows the replaceable check is the one used, so a protected file still names the connectors', () => {
    const path = policyFile({ Team: 't1', ConnectorsDir: '/x' });
    m._setPolicyFileTrustForTests(() => null);
    const read = withPlatform('linux', () => m._readSystemPolicyFileForTests(path));
    expect(read.untrustedReason).toBeUndefined();
    expect(m._mergeBySourceForTests([read]).merged.ConnectorsDir).toBe('/x');
  });

  it('the owner in an SDDL string: Administrators, SYSTEM and TrustedInstaller are IT; anyone else is not', () => {
    for (const ok of ['O:BAG:SYD:(A;;FA;;;SY)', 'O:SYG:SY', 'O:S-1-5-32-544G:SY', 'O:S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464D:']) expect(m.policyFileOwnerIsTrusted(ok), ok).toBe(true);
    for (const bad of ['O:S-1-5-21-111-222-333-1001G:SY', 'O:BUG:SY', 'O:CO', 'D:(A;;FA;;;BA)', '']) expect(m.policyFileOwnerIsTrusted(bad), bad).toBe(false);
  });

  // check-manifest --as-it (an administrator can write the file, so the access list decides, not a write attempt).
  it('the access list in an SDDL string: only Administrators, SYSTEM and TrustedInstaller may change the file', () => {
    const TI = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464';
    const closed = [
      // what it-settings-guide.md sets: SYSTEM and Administrators full, Users read and run
      'O:BAG:SYD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)',
      'O:S-1-5-32-544G:S-1-5-18D:P(A;ID;FA;;;S-1-5-18)(A;ID;FA;;;S-1-5-32-544)(A;ID;FR;;;S-1-5-32-545)',
      `O:${TI}G:SYD:P(A;;FA;;;${TI})(A;;0x1200a9;;;WD)`,
      'O:BAG:SYD:P(A;OICIIO;FA;;;CO)(A;;FA;;;BA)', // creator owner, inherit-only: applies to new objects, not this one
      'O:BAG:SYD:P(A;;FA;;;BA)(D;;FA;;;BU)', // a deny entry never opens anything
      'O:BAG:SYD:P(A;;FA;;;BA)',
      // the built-in Administrator account: seen on GitHub's Windows runner, where it is the runner's own account
      'O:BAG:S-1-5-21-1326781838-1725453237-3268527573-513D:AI(A;ID;0x1200a9;;;BU)(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;LA)',
      'O:BAG:SYD:P(A;;FA;;;BA)S:AI(ML;;NW;;;LW)',
    ];
    const open = [
      'O:BAG:SYD:AI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;CI;0x100116;;;BU)', // ProgramData's own default for Users on a folder
      'O:BAG:SYD:P(A;;FA;;;BA)(A;;0x1301bf;;;S-1-5-21-111-222-333-1001)', // Modify for one person
      'O:BAG:SYD:P(A;;FA;;;BA)(A;;FW;;;BU)',
      'O:BAG:SYD:P(A;;FA;;;BA)(A;;GA;;;AU)',
      'O:BAG:SYD:P(A;;FA;;;BA)(A;;GW;;;WD)',
      'O:BAG:SYD:P(A;;FA;;;BA)(A;;WD;;;BU)', // may change the rights
      'O:BAG:SYD:P(A;;FA;;;BA)(A;;WO;;;BU)', // may take ownership
      'O:BAG:SYD:P(A;;FA;;;BA)(A;;SD;;;BU)', // may delete
      'O:BAG:SYD:P(A;;FA;;;BA)(A;;0x2;;;BU)', // write data / add a file only
      'O:BAG:SYD:P(A;;FA;;;BA)(A;;0x4;;;BU)', // append / add a subfolder only
      'O:BAG:SYD:P(A;OICI;FA;;;CO)', // creator owner that applies to the object itself
      'O:BAG:SYD:P(A;;FA;;;BA)(A;;FA;;;S-1-5-21-111-222-333-500)', // another computer's or the domain's Administrator: not LA
      'O:BAG:SYD:P(OA;;FA;;;BU)', // any allow type counts
      // what it cannot read is "can change"
      'O:BAG:SYD:NO_ACCESS_CONTROL',
      'O:BAG:SY',
      'O:BAG:SYD:P(A;;ZZ;;;BU)',
      'O:BAG:SYD:P(A;;FA;;;BA)(XA;;FX;;;WD;(@User.Title == "PM"))',
      'O:BAG:SYD:P(A;;FA;;BA)',
      '',
    ];
    for (const sddl of closed) expect(m.sddlLetsOthersWrite(sddl), sddl).toBe(false);
    for (const sddl of open) expect(m.sddlLetsOthersWrite(sddl), sddl).toBe(true);
  });
});
