/**
 * `suveren-gateway check-manifest`: the same refusals as the gateway's start-up load, in words, with an exit code.
 */
import { describe, it, expect, afterEach, beforeAll, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCheckManifestCli, STOPPED_UNSAFE_POLICY } from '../bin/check-manifest-cli';
import { _resetPolicyCacheForTests } from '../src/lib/policy';
import { loadProfiles, shippedProfileIds } from '../src/lib/profile-loader';
import { _checkParentsForTests, _setOwnerCheckForTests } from '../src/lib/company-connectors';

const MANIFESTS = resolve(__dirname, '..', '..', '..', 'content', 'integrations');
beforeAll(() => { loadProfiles(); });
const roots: string[] = [];
// Who owns a temp folder is not what these tests are about (company-connectors.test.ts is): no PowerShell on Windows here.
beforeEach(() => { _checkParentsForTests(false); _setOwnerCheckForTests((paths) => new Map(paths.map((p) => [p, true] as const))); });
afterEach(() => {
  _setOwnerCheckForTests(null);
  _checkParentsForTests(true);
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function manifest(id: string, over: Record<string, unknown> = {}): string {
  const files = shippedProfileIds().filter((p) => /\/files@/.test(p)).pop() ?? 'missing';
  return JSON.stringify({
    manifestVersion: '1',
    id, name: 'Acme Notes', version: '1.0.0', description: 'The notes of Acme', icon: 'file-text', profile: files,
    mcp: { command: 'node', args: ['server.mjs'] }, credentials: { fields: [], envMapping: {} }, oauth: null, localOnly: true,
    toolGating: { default: { executionMapping: {}, staticExecution: {} }, overrides: {
      list_notes: { category: 'read', boundField: 'read_access', requiredValue: 'unlimited' },
      save_note: { summary: 'Save a note', executionMapping: {}, staticExecution: { action_type: 'save' }, actionLabel: 'Note saved' },
    } },
    ...over,
  });
}

function folderWith(id: string, over: Record<string, unknown> = {}): { root: string; folder: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'check-manifest-')));
  roots.push(root);
  const folder = join(root, id);
  mkdirSync(folder);
  writeFileSync(join(folder, 'server.mjs'), '');
  writeFileSync(join(folder, 'manifest.json'), manifest(id, over));
  return { root, folder };
}

async function run(args: string[]): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const code = await runCheckManifestCli(args, { manifestsDir: MANIFESTS, out: (l) => lines.push(l) });
  return { code, text: lines.join('\n') };
}

describe('check-manifest', () => {
  it('says ok and exits 0 for a connector that would load (folder, file and folder of folders)', async () => {
    const { root, folder } = folderWith('acme-notes');
    for (const target of [folder, join(folder, 'manifest.json'), root]) {
      const r = await run(['--as-it', target]);
      expect(r.text).toContain('ok       acme-notes');
      expect(r.code).toBe(0);
      expect(r.text).toContain('--as-it');
    }
  });

  it.skipIf(process.platform === 'win32')('a folder the gateway\'s user could change is REFUSED, as the gateway refuses it (exit 1, not "would load")', async () => {
    const { root, folder } = folderWith('acme-notes');
    const r = await run([folder]);
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/REFUSED/);
    expect(r.text).toMatch(/can change the folder/);
    expect(r.text).not.toMatch(/\d connector\(s\) would load/);
    expect(r.text).toMatch(/1 refused, 0 would load/);
    const whole = await run([root]);
    expect(whole.code).toBe(1);
    expect(whole.text).toMatch(/refused/);
  });

  it.skipIf(process.platform === 'win32')('the notes speak of the user running the command and end with the flag that left the check out', async () => {
    const { folder } = folderWith('acme-notes');
    const asIt = await run(['--as-it', folder]);
    expect(asIt.text).toMatch(/note {5}the user running this command can change the folder .*\(not applied: --as-it\)/);
    expect(asIt.text).not.toContain("gateway user");
    const manifestOnly = await run(['--manifest-only', folder]);
    expect(manifestOnly.text).toMatch(/note {5}.*\(not applied: --manifest-only\)/);
    expect(manifestOnly.text).not.toContain("gateway user");
  });

  it('--manifest-only checks the manifest and the program but not the folder, and says so', async () => {
    const { folder } = folderWith('acme-notes');
    _setOwnerCheckForTests((paths) => new Map(paths.map((p) => [p, false] as const)));
    const r = await run(['--manifest-only', folder]);
    expect(r.code).toBe(0);
    expect(r.text).toContain('--manifest-only: the folder checks were not applied');
    const bad = folderWith('acme-notes', { npmPackage: '@acme/x', npmVersion: '1.0.0' });
    expect((await run(['--manifest-only', bad.folder])).code).toBe(1);
  });

  it('a folder the system does not own is refused for everyone, also with --as-it', async () => {
    _setOwnerCheckForTests((paths) => new Map(paths.map((p) => [p, false] as const)));
    const { root, folder } = folderWith('acme-notes');
    for (const args of [[folder], ['--as-it', folder], ['--as-it', root]]) {
      const r = await run(args);
      expect(r.code).toBe(1);
      expect(r.text).toMatch(/is not owned by the system/);
    }
  });

  it('prints the manifestVersion of a connector that would load, "1" also when the field is absent', async () => {
    expect((await run(['--as-it', folderWith('acme-notes').folder])).text).toContain('ok       acme-notes (manifestVersion 1)');
    const absent = await run(['--as-it', folderWith('acme-notes', { manifestVersion: undefined }).folder]);
    expect(absent.code).toBe(0);
    expect(absent.text).toContain('ok       acme-notes (manifestVersion 1)');
  });

  it('refuses a manifestVersion it does not read with the same sentence the gateway logs at start', async () => {
    for (const [v, shown] of [[2, '2'], ['2', '"2"']] as const) {
      const r = await run(['--as-it', folderWith('acme-notes', { manifestVersion: v }).folder]);
      expect(r.code).toBe(1);
      expect(r.text).toContain(`"manifestVersion" is ${shown}, which this gateway does not read. It reads manifest version "1"`);
    }
  });

  it('names the tool and exits 1 for a write marked read', async () => {
    const m = JSON.parse(manifest('acme-notes'));
    m.toolGating.overrides.delete_note = { category: 'read', boundField: 'read_access', requiredValue: 'unlimited' };
    const { folder } = folderWith('acme-notes', { toolGating: m.toolGating });
    const r = await run(['--as-it', folder]);
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/REFUSED {2}acme-notes/);
    expect(r.text).toMatch(/the tool "delete_note" is marked as read, but its name does not start with a reading word/);
  });

  it('prints the same reason the gateway logs at start', async () => {
    const { folder } = folderWith('acme-notes', { npmPackage: '@acme/x', npmVersion: '1.0.0' });
    const r = await run(['--as-it', folder]);
    expect(r.code).toBe(1);
    expect(r.text).toContain('"npmPackage" is not allowed in a company connector');
  });

  it('exits 2 for a path that is not there, a wrong file name, and too many arguments', async () => {
    expect((await run([join(tmpdir(), 'no-such-folder-xyz')])).code).toBe(2);
    const { folder } = folderWith('acme-notes');
    writeFileSync(join(folder, 'other.json'), '{}');
    expect((await run([join(folder, 'other.json')])).code).toBe(2);
    expect((await run(['a', 'b'])).code).toBe(2);
  });

  it('exits 1 when a folder holds nothing to check', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'check-manifest-')));
    roots.push(root);
    const r = await run(['--as-it', root]);
    expect(r.code).toBe(1);
    expect(r.text).toContain('Nothing to check');
  });

  it('prints help for --help', async () => {
    const r = await run(['--help']);
    expect(r.code).toBe(0);
    expect(r.text).toContain('Usage: suveren-gateway check-manifest');
  });
});

describe('IT\'s policy cannot be read: --as-it and --fingerprints end with the stop line (exit 2)', () => {
  const KEYS = ['SUVEREN_POLICY_FILE'] as const;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { for (const k of KEYS) saved[k] = process.env[k]; });
  afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } _resetPolicyCacheForTests(); });

  for (const [what, text] of [['not valid JSON', '{ nope'], ['an invalid value', JSON.stringify({ AsUrl: 'not a url' })]] as const) {
    for (const flag of ['--as-it', '--fingerprints']) {
      it(`${flag}, policy file with ${what}`, async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'check-manifest-policy-')));
        roots.push(root);
        const file = join(root, 'gateway-policy.json');
        writeFileSync(file, text);
        process.env.SUVEREN_POLICY_FILE = file;
        _resetPolicyCacheForTests();
        const r = await run([flag, root]);
        expect(r.code).toBe(2);
        expect(r.text).toContain('The IT policy cannot be read:');
        expect(r.text.split('\n').pop()).toBe(STOPPED_UNSAFE_POLICY);
      });
    }
  }
});
