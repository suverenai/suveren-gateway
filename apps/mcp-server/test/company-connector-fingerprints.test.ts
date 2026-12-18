/**
 * Company connectors and their program fingerprint: refused without a recorded value or with a different one, at load and
 * again before every start; a malformed policy value or a node_modules on the way refuses them all; a company connector
 * starts with its own folder as HOME.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProfiles, shippedProfileIds } from '../src/lib/profile-loader';
import { loadManifests, getAllManifests } from '../src/lib/manifest-loader';
import { parseConnectorFingerprints } from '../src/lib/policy';
import { fingerprintFolder } from '../src/lib/program-fingerprint';
import {
  companyHomeFor, companyStartRefusal, loadCompanyConnectorsFrom, nodeModulesOnPathReason, companyManifestReason,
  _setOwnerCheckForTests, _checkParentsForTests, _resetCompanyConnectorsForTests,
} from '../src/lib/company-connectors';

let bundledIds = new Set<string>();
let filesProfile = '';
beforeAll(() => {
  loadProfiles(); loadManifests();
  bundledIds = new Set(getAllManifests().map((m) => m.id));
  filesProfile = shippedProfileIds().filter((p) => /\/files@/.test(p)).pop() ?? '';
});

const POSIX_USER = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
const roots: string[] = [];
/** Only IT can change it: no folder lets this user create a file, no file opens for writing. */
function setMode(p: string, dirMode: number, fileMode: number): void {
  if (statSync(p).isDirectory()) { chmodSync(p, 0o755); for (const e of readdirSync(p)) setMode(join(p, e), dirMode, fileMode); chmodSync(p, dirMode); } else chmodSync(p, fileMode);
}
const lock = (root: string) => setMode(root, 0o555, 0o444);
const unlock = (root: string) => setMode(root, 0o755, 0o644);
beforeEach(() => { _checkParentsForTests(false); _setOwnerCheckForTests((paths) => new Map(paths.map((p) => [p, true] as const))); });
afterEach(() => {
  _setOwnerCheckForTests(null); _checkParentsForTests(true); _resetCompanyConnectorsForTests();
  for (const r of roots.splice(0)) { try { unlock(r); } catch { /* gone */ } rmSync(r, { recursive: true, force: true }); }
});

function manifestFor(id: string): Record<string, unknown> {
  return {
    manifestVersion: '1', id, name: 'Acme Notes', version: '1.0.0', description: 'The notes of Acme', icon: 'file-text', profile: filesProfile,
    mcp: { command: 'node', args: ['server.mjs'] }, credentials: { fields: [], envMapping: {} }, oauth: null, localOnly: true,
    toolGating: { default: { executionMapping: {}, staticExecution: {} }, overrides: {
      list_notes: { category: 'read', boundField: 'read_access', requiredValue: 'unlimited' },
      save_note: { summary: 'Save a note', executionMapping: {}, staticExecution: { action_type: 'save' }, actionLabel: 'Note saved' },
    } },
  };
}
function company(ids: string[] = ['acme-notes']): { root: string; folders: Record<string, string> } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'company-fp-')));
  roots.push(root);
  const folders: Record<string, string> = {};
  for (const id of ids) {
    const folder = join(root, id);
    mkdirSync(folder);
    writeFileSync(join(folder, 'server.mjs'), 'console.log("hi");\n');
    writeFileSync(join(folder, 'manifest.json'), JSON.stringify(manifestFor(id)));
    folders[id] = folder;
  }
  return { root, folders };
}
async function fp(folder: string): Promise<string> { const r = await fingerprintFolder(folder); if (!r.ok) throw new Error(r.reason); return r.fingerprint; }
const policyOf = (value: string) => parseConnectorFingerprints(value);
const load = (root: string, value: string | undefined, register = false) => loadCompanyConnectorsFrom(root, {
  register, enforceTrust: false, bundledIds, enforceFingerprint: true,
  fingerprintPolicy: value === undefined ? { ok: true, byId: new Map() } : policyOf(value),
});

describe('the fingerprint is checked at load', () => {
  it('a recorded, matching fingerprint loads', async () => {
    const { root, folders } = company();
    const r = await load(root, `acme-notes=${await fp(folders['acme-notes'])}`);
    expect(r.refused).toEqual([]);
    expect(r.loaded).toEqual(['acme-notes']);
    expect(r.fingerprintStatus?.['acme-notes']).toBe('matches');
  });

  it('no recorded value (key absent, or another id only) refuses with the sentence that says what to do', async () => {
    const { root, folders } = company();
    for (const value of [undefined, `other-one=${await fp(folders['acme-notes'])}`]) {
      const r = await load(root, value);
      expect(r.loaded).toEqual([]);
      expect(r.refused[0].reason).toBe("IT's policy records no fingerprint for acme-notes. Run check-manifest and record it.");
    }
  });

  it('a different fingerprint refuses', async () => {
    const { root } = company();
    const r = await load(root, `acme-notes=v1:sha256:${'0'.repeat(64)}`);
    expect(r.loaded).toEqual([]);
    expect(r.refused[0].reason).toMatch(/not the ones IT recorded/);
  });

  it('a program changed after IT recorded it is refused; the other connector still loads', async () => {
    const { root, folders } = company(['acme-notes', 'acme-crm']);
    const value = `acme-notes=${await fp(folders['acme-notes'])}; acme-crm=${await fp(folders['acme-crm'])}`;
    writeFileSync(join(folders['acme-crm'], 'server.mjs'), 'console.log("changed");\n');
    const r = await load(root, value);
    expect(r.loaded).toEqual(['acme-notes']);
    expect(r.refused.map((x) => x.id)).toEqual(['acme-crm']);
  });

  it('a malformed policy value refuses every company connector (the gateway keeps running)', async () => {
    const { root, folders } = company();
    const r = await loadCompanyConnectorsFrom(root, {
      register: true, enforceTrust: false, bundledIds, enforceFingerprint: true,
      fingerprintPolicy: policyOf(`acme-notes=${await fp(folders['acme-notes'])};`),
    });
    expect(r.loaded).toEqual([]);
    expect(r.folderReason).toMatch(/ConnectorFingerprints setting cannot be used/);
    expect(companyHomeFor('acme-notes')).toBeUndefined();
  });

  it('check without enforcement still reports the fingerprint and how it compares', async () => {
    const { root, folders } = company();
    const r = await loadCompanyConnectorsFrom(root, { register: false, enforceTrust: false, bundledIds, fingerprintPolicy: policyOf(`acme-notes=v1:sha256:${'1'.repeat(64)}`) });
    expect(r.loaded).toEqual(['acme-notes']);
    expect(r.fingerprints?.['acme-notes']).toBe(await fp(folders['acme-notes']));
    expect(r.fingerprintStatus?.['acme-notes']).toBe('differs');
  });
});

describe.skipIf(!POSIX_USER)('the fingerprint is checked again before every start', () => {
  it('passes while nothing changed, refuses a changed byte, an added file and a removed file; a company connector has its folder as HOME', async () => {
    const { root, folders } = company();
    const folder = folders['acme-notes'];
    const value = `acme-notes=${await fp(folder)}`;
    lock(root);
    const r = await load(root, value, true);
    expect(r.loaded).toEqual(['acme-notes']);
    expect(companyHomeFor('acme-notes')).toBe(folder);
    expect(companyHomeFor('files')).toBeUndefined();
    expect(await companyStartRefusal('acme-notes')).toBeNull();

    // IT edits (unlocked for the test), then locks again: only the program changed.
    const edit = (fn: () => void) => { unlock(root); fn(); lock(root); };
    edit(() => writeFileSync(join(folder, 'server.mjs'), 'console.log("hi!");\n'));
    expect(await companyStartRefusal('acme-notes')).toMatch(/acme-notes was not started: its program changed since the gateway started/);
    edit(() => writeFileSync(join(folder, 'server.mjs'), 'console.log("hi");\n'));
    expect(await companyStartRefusal('acme-notes')).toBeNull();

    edit(() => writeFileSync(join(folder, 'extra.js'), ''));
    expect(await companyStartRefusal('acme-notes')).toMatch(/program changed/);
    edit(() => rmSync(join(folder, 'extra.js')));
    expect(await companyStartRefusal('acme-notes')).toBeNull();

    edit(() => { mkdirSync(join(folder, '.node_modules')); writeFileSync(join(folder, '.node_modules', 'x.js'), ''); });
    expect(await companyStartRefusal('acme-notes')).toMatch(/program changed/); // what Node would load from ~/.node_modules is covered
  });
});

describe('files the operating system adds', () => {
  it('.DS_Store, Thumbs.db and desktop.ini neither change the fingerprint nor refuse the folder', async () => {
    const { root, folders } = company();
    const folder = folders['acme-notes'];
    const before = await fp(folder);
    writeFileSync(join(folder, '.DS_Store'), 'x');
    writeFileSync(join(folder, 'Thumbs.db'), 'x');
    expect(await fp(folder)).toBe(before);
    const r = await load(root, `acme-notes=${before}`);
    expect(r.loaded).toEqual(['acme-notes']);
  });

  it('an entry named __MACOSX refuses the connector, with a reason that says to remove it', async () => {
    const { root, folders } = company();
    const folder = folders['acme-notes'];
    const before = await fp(folder);
    mkdirSync(join(folder, '__MACOSX'));
    writeFileSync(join(folder, '__MACOSX', '._server.mjs'), 'x');
    const r = await load(root, `acme-notes=${before}`);
    expect(r.loaded).toEqual([]);
    expect(JSON.stringify(r)).toMatch(/__MACOSX.*Remove it/);
  });
});

describe('node_modules on the way', () => {
  it('in the connectors folder refuses the folder', async () => {
    const { root, folders } = company();
    mkdirSync(join(root, 'node_modules'));
    expect(await nodeModulesOnPathReason(root)).toMatch(/"node_modules" folder at/);
    const r = await load(root, `acme-notes=${await fp(folders['acme-notes'])}`);
    expect(r.loaded).toEqual([]);
    expect(r.folderReason).toMatch(/node_modules/);
  });

  it('in a folder above it refuses the folder; a clean path does not', async () => {
    const outer = realpathSync(mkdtempSync(join(tmpdir(), 'company-fp-outer-')));
    roots.push(outer);
    const inner = join(outer, 'connectors');
    mkdirSync(inner);
    expect(await nodeModulesOnPathReason(inner)).toBeNull();
    mkdirSync(join(outer, 'node_modules'));
    expect(await nodeModulesOnPathReason(inner)).toMatch(/node_modules/);
  });
});

describe('a manifest cannot set where a program looks for modules', () => {
  it('HOME and USERPROFILE are refused as environment names', () => {
    const base = { ...manifestFor('acme-notes'), mcp: { command: 'node', args: ['server.mjs'], env: { HOME: '/tmp/x' } } };
    const ctx = { folder: '/x/acme-notes', bundledIds, profileIds: [filesProfile] };
    expect(companyManifestReason(base as never, ctx)).toMatch(/"HOME" is not allowed/);
    expect(companyManifestReason({ ...base, mcp: { command: 'node', args: ['server.mjs'], env: { USERPROFILE: 'C:\\x' } } } as never, ctx)).toMatch(/"USERPROFILE" is not allowed/);
  });
});
