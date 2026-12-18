/**
 * check-manifest: the program fingerprint on each ok line, how it compares with IT's policy, and `--fingerprints`.
 */
import { describe, it, expect, afterEach, beforeAll, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCheckManifestCli } from '../bin/check-manifest-cli';
import { loadProfiles, shippedProfileIds } from '../src/lib/profile-loader';
import { _checkParentsForTests, _setOwnerCheckForTests } from '../src/lib/company-connectors';
import { _resetPolicyCacheForTests, _setPolicyFileTrustForTests, _setSystemPolicyLocationsForTests } from '../src/lib/policy';
import { fingerprintFolder } from '../src/lib/program-fingerprint';

const MANIFESTS = resolve(__dirname, '..', '..', '..', 'content', 'integrations');
beforeAll(() => { loadProfiles(); });
const roots: string[] = [];
beforeEach(() => { _checkParentsForTests(false); _setOwnerCheckForTests((paths) => new Map(paths.map((p) => [p, true] as const))); });
afterEach(() => {
  _setOwnerCheckForTests(null); _checkParentsForTests(true);
  _setSystemPolicyLocationsForTests(null); _setPolicyFileTrustForTests(null); _resetPolicyCacheForTests();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function manifest(id: string): string {
  const files = shippedProfileIds().filter((p) => /\/files@/.test(p)).pop() ?? 'missing';
  return JSON.stringify({
    manifestVersion: '1', id, name: 'Acme Notes', version: '1.0.0', description: 'The notes of Acme', icon: 'file-text', profile: files,
    mcp: { command: 'node', args: ['server.mjs'] }, credentials: { fields: [], envMapping: {} }, oauth: null, localOnly: true,
    toolGating: { default: { executionMapping: {}, staticExecution: {} }, overrides: {
      list_notes: { category: 'read', boundField: 'read_access', requiredValue: 'unlimited' },
      save_note: { summary: 'Save a note', executionMapping: {}, staticExecution: { action_type: 'save' }, actionLabel: 'Note saved' },
    } },
  });
}
function folderWith(ids: string[]): { root: string; folders: string[] } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'check-fp-')));
  roots.push(root);
  const folders = ids.map((id) => {
    const folder = join(root, id);
    mkdirSync(folder);
    writeFileSync(join(folder, 'server.mjs'), `// ${id}\n`);
    writeFileSync(join(folder, 'manifest.json'), manifest(id));
    return folder;
  });
  return { root, folders };
}
async function run(args: string[]): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const code = await runCheckManifestCli(args, { manifestsDir: MANIFESTS, out: (l) => lines.push(l) });
  return { code, text: lines.join('\n') };
}
async function fp(folder: string): Promise<string> { const r = await fingerprintFolder(folder); if (!r.ok) throw new Error(r.reason); return r.fingerprint; }
function itPolicy(contents: unknown): void {
  const dir = mkdtempSync(join(tmpdir(), 'check-fp-policy-'));
  roots.push(dir);
  const file = join(dir, 'policy.json');
  writeFileSync(file, JSON.stringify(contents));
  _setSystemPolicyLocationsForTests({ file });
  _setPolicyFileTrustForTests(() => null); // stands for IT's protected file; the real owner check is tested in policy-file-owner-windows.test.ts
  _resetPolicyCacheForTests();
}

describe('check-manifest and the program fingerprint', () => {
  it('without IT policy: the fingerprint is printed, nothing is compared, and the connector would load', async () => {
    const { folders } = folderWith(['acme-notes']);
    const r = await run(['--manifest-only', folders[0]]);
    expect(r.code).toBe(0);
    expect(r.text).toContain(`program fingerprint ${await fp(folders[0])}`);
    expect(r.text).toContain("no ConnectorFingerprints in IT's policy to compare with");
  });

  it('--fingerprints prints the ready-made policy value, sorted by id', async () => {
    const { root, folders } = folderWith(['acme-zeta', 'acme-alpha']);
    const r = await run(['--fingerprints', root]);
    expect(r.code).toBe(0);
    expect(r.text).toBe(`acme-alpha=${await fp(folders[1])}; acme-zeta=${await fp(folders[0])}`);
  });

  it('--fingerprints leaves out a folder whose name is not a valid connector id, names it, and exits 1', async () => {
    const { root, folders } = folderWith(['acme-notes', 'Old_ERP']);
    const r = await run(['--fingerprints', root]);
    expect(r.code).toBe(1);
    const lines = r.text.split('\n');
    expect(lines.some((l) => /^Old_ERP: the folder name is not a connector id/.test(l))).toBe(true);
    expect(lines).toContain(`acme-notes=${await fp(folders[0])}`);
    expect(r.text).not.toMatch(/Old_ERP=/);
  });

  it('--fingerprints for one connector folder, and it cannot be combined with --as-it', async () => {
    const { folders } = folderWith(['acme-notes']);
    expect((await run(['--fingerprints', folders[0]])).text).toBe(`acme-notes=${await fp(folders[0])}`);
    expect((await run(['--fingerprints', '--as-it', folders[0]])).code).toBe(2);
  });

  it('with IT policy that names a ConnectorsDir: an unrecorded connector is REFUSED and its value is printed', async () => {
    const { root, folders } = folderWith(['acme-notes']);
    itPolicy({ ConnectorsDir: root });
    const r = await run(['--as-it', root]);
    expect(r.code).toBe(1);
    expect(r.text).toContain("IT's policy records no fingerprint for acme-notes");
    expect(r.text).toContain(await fp(folders[0]));
  });

  it('a recorded, matching value loads and says so; a different one is REFUSED', async () => {
    const { root, folders } = folderWith(['acme-notes']);
    itPolicy({ ConnectorsDir: root, ConnectorFingerprints: `acme-notes=${await fp(folders[0])}` });
    const ok = await run(['--as-it', root]);
    expect(ok.code).toBe(0);
    expect(ok.text).toContain("matches IT's policy");
    writeFileSync(join(folders[0], 'server.mjs'), '// changed\n');
    const bad = await run(['--as-it', root]);
    expect(bad.code).toBe(1);
    expect(bad.text).toMatch(/not the ones IT recorded/);
  });
});
