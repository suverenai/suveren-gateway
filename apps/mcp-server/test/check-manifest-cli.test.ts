/**
 * `suveren-gateway check-manifest`: the same refusals as the gateway's start-up load, in words, with an exit code.
 */
import { describe, it, expect, afterEach, beforeAll, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCheckManifestCli } from '../bin/check-manifest-cli';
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
      const r = await run([target]);
      expect(r.text).toContain('ok       acme-notes');
      expect(r.code).toBe(0);
    }
  });

  it('names the tool and exits 1 for a write marked read', async () => {
    const m = JSON.parse(manifest('acme-notes'));
    m.toolGating.overrides.delete_note = { category: 'read', boundField: 'read_access', requiredValue: 'unlimited' };
    const { folder } = folderWith('acme-notes', { toolGating: m.toolGating });
    const r = await run([folder]);
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/REFUSED {2}acme-notes/);
    expect(r.text).toMatch(/the tool "delete_note" is marked as read, but its name does not start with a reading word/);
  });

  it('prints the same reason the gateway logs at start', async () => {
    const { folder } = folderWith('acme-notes', { npmPackage: '@acme/x', npmVersion: '1.0.0' });
    const r = await run([folder]);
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
    const r = await run([root]);
    expect(r.code).toBe(1);
    expect(r.text).toContain('Nothing to check');
  });

  it('prints help for --help', async () => {
    const r = await run(['--help']);
    expect(r.code).toBe(0);
    expect(r.text).toContain('Usage: suveren-gateway check-manifest');
  });
});
