/**
 * Company connectors (src/lib/company-connectors.ts): what is loaded from the folder IT names, and what is refused.
 *
 * Real files in a real temp folder, the real profile catalog, the real checks. The "gateway's user cannot change the
 * folder" cases need a user who really cannot (a normal user on macOS and Linux); on Windows the folder's access list
 * decides and a test folder is always changeable by its creator, so those cases do not run there (docs/connect-your-own-system.md).
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { loadProfiles, shippedProfileIds } from '../src/lib/profile-loader';
import { loadManifests, getAllManifests, getManifest, isCompanyManifest } from '../src/lib/manifest-loader';
import { loadCompanyConnectorsFrom, writeWordIn, companyStartCommand, canCreateIn, unavailableCompanyConnectorsNotice } from '../src/lib/company-connectors';

const POSIX_USER = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
let bundledIds = new Set<string>();
const bundled = () => bundledIds;

let filesProfile = '';
beforeAll(() => {
  loadProfiles();
  loadManifests();
  bundledIds = new Set(getAllManifests().map((m) => m.id));
  filesProfile = shippedProfileIds().filter((p) => /\/files@/.test(p)).pop() ?? '';
  expect(filesProfile, 'the profile catalog (SUVEREN_PROFILES_DIR) has the files profile').not.toBe('');
});

const roots: string[] = [];
function unlock(path: string): void {
  try { chmodSync(path, 0o755); } catch { return; }
  try { if (statSync(path).isDirectory()) for (const e of readdirSync(path)) unlock(join(path, e)); } catch { /* gone */ }
}
afterEach(() => {
  for (const r of roots.splice(0)) { unlock(r); rmSync(r, { recursive: true, force: true }); }
});

function manifestFor(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, name: 'Acme Notes', version: '1.0.0', description: 'The notes of Acme', icon: 'file-text',
    profile: filesProfile,
    mcp: { command: 'node', args: ['server.mjs'] },
    credentials: { fields: [], envMapping: {} },
    oauth: null,
    localOnly: true,
    toolGating: {
      default: { executionMapping: {}, staticExecution: {} },
      overrides: {
        list_notes: { category: 'read', boundField: 'read_access', requiredValue: 'unlimited' },
        save_note: { summary: 'Save a note', executionMapping: {}, staticExecution: { action_type: 'save' }, actionLabel: 'Note saved' },
      },
    },
    ...over,
  };
}

/** A ConnectorsDir with one connector folder; `edit` may change the manifest or add files before it is locked. */
function company(id = 'acme-notes', over: Record<string, unknown> = {}, edit?: (folder: string, root: string) => void): { root: string; folder: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'company-connectors-')));
  roots.push(root);
  const folder = join(root, id);
  mkdirSync(folder);
  writeFileSync(join(folder, 'server.mjs'), 'console.log("hi");\n');
  writeFileSync(join(folder, 'manifest.json'), JSON.stringify(manifestFor(id, over), null, 2));
  edit?.(folder, root);
  return { root, folder };
}

/** Only IT can change it: directories 755 and files 644 owned by someone else cannot be had in a test, so the test user gets none. */
function lock(root: string): void {
  const walk = (p: string) => {
    if (statSync(p).isDirectory()) { for (const e of readdirSync(p)) walk(join(p, e)); chmodSync(p, 0o555); }
    else chmodSync(p, /^prog/.test(basename(p)) ? 0o555 : 0o444);
  };
  walk(root);
}

const check = (root: string, checkFolderWrite = false) =>
  loadCompanyConnectorsFrom(root, { register: false, checkFolderWrite, bundledIds: bundled() });
const reasonOf = (root: string): string => {
  const r = check(root);
  expect(r.loaded).toEqual([]);
  return r.folderReason ?? r.refused[0]?.reason ?? '';
};

describe('a company connector that is in order', () => {
  it('loads, with its start command made absolute and its own Node', () => {
    const { root, folder } = company();
    const r = loadCompanyConnectorsFrom(root, { register: true, checkFolderWrite: false, bundledIds: bundled() });
    expect(r.refused).toEqual([]);
    expect(r.loaded).toEqual(['acme-notes']);
    const m = getManifest('acme-notes')!;
    expect(isCompanyManifest('acme-notes')).toBe(true);
    expect(m.mcp.command).toBe(process.execPath);
    expect(m.mcp.args).toEqual([join(folder, 'server.mjs')]);
    // The bundled connectors are not company connectors.
    expect(isCompanyManifest('files')).toBe(false);
  });

  it('loads a program file inside its folder as the start command', () => {
    const { root, folder } = company('acme-prog', { mcp: { command: './prog', args: ['--x'] } }, (f) => writeFileSync(join(f, 'prog'), '#!/bin/sh\n', { mode: 0o755 }));
    const r = check(root);
    if (process.platform === 'win32') return; // a file is "executable" by its name there; covered by the node case
    expect(r.refused).toEqual([]);
    expect(r.loaded).toEqual(['acme-prog']);
    void folder;
  });

  it('loads a read whose name says it changes something when the manifest states why', () => {
    const over = manifestFor('acme-notes') as { toolGating: { overrides: Record<string, unknown> } };
    over.toolGating.overrides.delete_note_preview = { category: 'read', boundField: 'read_access', requiredValue: 'unlimited', readReason: 'Shows what a delete would remove; it changes nothing.' };
    const { root } = company('acme-notes', { toolGating: over.toolGating });
    expect(check(root).loaded).toEqual(['acme-notes']);
  });
});

describe('what is refused, with the reason', () => {
  it('a manifest.json that is not there', () => {
    const { root } = company('acme-notes', {}, (f) => rmSync(join(f, 'manifest.json')));
    expect(reasonOf(root)).toMatch(/no manifest\.json/);
  });

  it('a manifest.json that is not JSON', () => {
    const { root } = company('acme-notes', {}, (f) => writeFileSync(join(f, 'manifest.json'), '{ nope'));
    expect(reasonOf(root)).toMatch(/not valid JSON/);
  });

  it('an id that is not the folder\'s name', () => {
    const { root } = company('acme-notes', { id: 'other-notes' });
    expect(reasonOf(root)).toMatch(/must be the name of the connector's folder/);
  });

  it('an id a shipped connector has', () => {
    const { root } = company('files');
    expect(reasonOf(root)).toMatch(/already used by a connector Suveren ships/);
  });

  it('an npm package', () => {
    const { root } = company('acme-notes', { npmPackage: '@acme/notes-mcp', npmVersion: '1.0.0' });
    expect(reasonOf(root)).toMatch(/"npmPackage" is not allowed/);
  });

  it('personalDefault, replaces and passEnv', () => {
    expect(reasonOf(company('acme-notes', { personalDefault: true }).root)).toMatch(/personalDefault/);
    expect(reasonOf(company('acme-notes', { replaces: [{ id: 'files' }] }).root)).toMatch(/replaces/);
    expect(reasonOf(company('acme-notes', { mcp: { command: 'node', args: ['server.mjs'], passEnv: ['HOME'] } }).root)).toMatch(/passEnv/);
  });

  it('a profile named by its short name, and says the full id to use', () => {
    const { root } = company('acme-notes', { profile: 'files' });
    const reason = reasonOf(root);
    expect(reason).toMatch(/Name it by its full id/);
    expect(reason).toContain(filesProfile);
  });

  it('a profile the gateway does not ship', () => {
    const { root } = company('acme-notes', { profile: 'github.com/acme/orders@0.1' });
    expect(reasonOf(root)).toMatch(/does not ship/);
  });

  it('a profile in a tool\'s own entry that the gateway does not ship', () => {
    const m = manifestFor('acme-notes') as { toolGating: { overrides: Record<string, Record<string, unknown>> } };
    m.toolGating.overrides.save_note.profile = 'orders';
    expect(reasonOf(company('acme-notes', { toolGating: m.toolGating }).root)).toMatch(/the tool "save_note" names the profile "orders"/);
  });

  it('a start command found on the search path', () => {
    expect(reasonOf(company('acme-notes', { mcp: { command: 'npx', args: ['-y', 'x'] } }).root)).toMatch(/search path is not allowed/);
    expect(reasonOf(company('acme-notes', { mcp: { command: 'python', args: ['x.py'] } }).root)).toMatch(/must be a file inside the connector's folder/);
  });

  it('a start command or script outside the connector\'s folder', () => {
    const outside = company('acme-notes', { mcp: { command: 'node', args: ['../elsewhere.mjs'] } }, (f) => writeFileSync(join(f, '..', 'elsewhere.mjs'), ''));
    expect(reasonOf(outside.root)).toMatch(/lies outside the connector's folder/);
    const program = company('acme-notes', { mcp: { command: '../elsewhere', args: [] } }, (f) => writeFileSync(join(f, '..', 'elsewhere'), '', { mode: 0o755 }));
    expect(reasonOf(program.root)).toMatch(/lies outside the connector's folder/);
  });

  it('a script that links out of the folder', () => {
    const { root } = company('acme-notes', {}, (f, r) => {
      const target = join(r, '..', `outside-${Date.now()}.mjs`);
      writeFileSync(target, '');
      roots.push(target);
      rmSync(join(f, 'server.mjs'));
      try { symlinkSync(target, join(f, 'server.mjs')); } catch { /* no symlinks here */ }
    });
    if (process.platform === 'win32') return;
    expect(reasonOf(root)).toMatch(/lies outside the connector's folder|leads out of the folder/);
  });

  it('node without a script, a script that is not there', () => {
    expect(reasonOf(company('acme-notes', { mcp: { command: 'node', args: [] } }).root)).toMatch(/names no script/);
    expect(reasonOf(company('acme-notes', { mcp: { command: 'node', args: ['gone.mjs'] } }).root)).toMatch(/is not a file in the connector's folder/);
  });

  it('a write marked as read, naming the tool and the way out', () => {
    const m = manifestFor('acme-notes') as { toolGating: { overrides: Record<string, unknown> } };
    m.toolGating.overrides.delete_note = { category: 'read', boundField: 'read_access', requiredValue: 'unlimited' };
    const reason = reasonOf(company('acme-notes', { toolGating: m.toolGating }).root);
    expect(reason).toMatch(/the tool "delete_note" is marked as read, but its name says "delete"/);
    expect(reason).toMatch(/readReason/);
  });

  it('a manifest that fails a check every shipped connector passes too', () => {
    expect(reasonOf(company('acme-notes', { localOnly: 'yes' }).root)).toMatch(/localOnly must be a boolean/);
  });

  it('a second connector does not stop the first', () => {
    const { root } = company('acme-notes');
    mkdirSync(join(root, 'broken'));
    const r = check(root);
    expect(r.loaded).toEqual(['acme-notes']);
    expect(r.refused.map((x) => x.id)).toEqual(['broken']);
  });
});

describe('the folder itself', () => {
  it('a folder that is not there, and a file where a folder should be', () => {
    const { root } = company();
    expect(check(join(root, 'nope')).folderReason).toMatch(/does not exist/);
    writeFileSync(join(root, 'afile'), '');
    expect(check(join(root, 'afile')).folderReason).toMatch(/not a folder/);
  });

  it.skipIf(!POSIX_USER)('is refused when the gateway\'s user can add files to it', () => {
    const { root } = company();
    // Every connector folder and file is locked, the folder IT named is not: a connector could be added or swapped.
    lock(join(root, 'acme-notes'));
    chmodSync(root, 0o755);
    const r = check(root, true);
    expect(r.folderReason).toMatch(/can add files to the folder/);
    expect(r.loaded).toEqual([]);
  });

  it.skipIf(!POSIX_USER)('is refused when a connector folder or a file in it can be changed', () => {
    const a = company();
    lock(a.root);
    chmodSync(a.folder, 0o755);
    expect(check(a.root, true).refused[0]?.reason).toMatch(/can change the folder/);
    const b = company();
    lock(b.root);
    chmodSync(join(b.folder, 'server.mjs'), 0o644);
    expect(check(b.root, true).refused[0]?.reason).toMatch(/can change the file/);
  });

  it.skipIf(!POSIX_USER)('loads when only IT can change it', () => {
    const { root } = company();
    lock(root);
    const r = check(root, true);
    expect(r.folderReason).toBeUndefined();
    expect(r.refused).toEqual([]);
    expect(r.loaded).toEqual(['acme-notes']);
    expect(canCreateIn(root)).toBe(false);
  });

  it('only says so, and still checks the rest, when asked not to refuse for it (check-manifest)', () => {
    const { root } = company();
    const r = check(root, false);
    expect(r.loaded).toEqual(['acme-notes']);
  });
});

describe('write-sounding tool names', () => {
  it.each([
    ['delete_invoice', 'delete'], ['deleteInvoice', 'delete'], ['send-mail', 'send'], ['PayInvoice', 'pay'],
    ['sends_mail', 'sends'], ['create_customer', 'create'], ['issue_refund', 'issue'], ['update', 'update'],
  ])('%s says %s', (name, word) => {
    expect(writeWordIn(name)).toBe(word);
  });
  it.each(['list_notes', 'get_invoice', 'search', 'read_file', 'listPayments', 'status', 'postal_codes_lookup'])('%s does not', (name) => {
    expect(writeWordIn(name)).toBeUndefined();
  });
});

describe('the start command', () => {
  it('"node" becomes the Node that runs the gateway', () => {
    const { folder } = company();
    const r = companyStartCommand({ command: 'node', args: ['server.mjs', '--port', '1'] }, folder, '/the/node');
    expect(r).toEqual({ ok: true, command: '/the/node', args: [join(folder, 'server.mjs'), '--port', '1'] });
  });
  it('a folder copied somewhere else keeps working: nothing in the manifest names where it is', () => {
    const { folder, root } = company();
    const moved = join(root, 'moved', 'acme-notes');
    mkdirSync(join(root, 'moved'));
    cpSync(folder, moved, { recursive: true });
    const r = check(join(root, 'moved'));
    expect(r.loaded).toEqual(['acme-notes']);
  });
});

describe('what the AI is told', () => {
  it('the fact and who fixes it, never the reason, and only plain ids', () => {
    const { root } = company('acme-notes', { npmPackage: '@acme/x', npmVersion: '1.0.0' });
    mkdirSync(join(root, 'Not A Plain Id!'));
    const notice = unavailableCompanyConnectorsNotice(check(root))!;
    expect(notice).toBe("acme-notes is not available. The company's IT has to fix it; nothing the person can do here helps.");
    expect(notice).not.toContain('npm');
    expect(notice).not.toContain('Plain');
  });
  it('nothing when everything loaded or there is no folder', () => {
    expect(unavailableCompanyConnectorsNotice(check(company().root))).toBeNull();
    expect(unavailableCompanyConnectorsNotice(null)).toBeNull();
  });
});
