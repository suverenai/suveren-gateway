/**
 * Company connectors (src/lib/company-connectors.ts): what is loaded from the folder IT names, and what is refused.
 *
 * Real files in a real temp folder, the real profile catalog, the real checks. The "gateway's user cannot change the
 * folder" cases need a user who really cannot (a normal user on macOS and Linux); on Windows the folder's access list
 * decides and a test folder is always changeable by its creator, so those cases do not run there (docs/connect-your-own-system.md).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { loadProfiles, shippedProfileIds } from '../src/lib/profile-loader';
import { loadManifests, getAllManifests, getManifest, isCompanyManifest } from '../src/lib/manifest-loader';
import { loadCompanyConnectorsFrom, startsWithReadingWord, companyStartCommand, canCreateIn, unavailableCompanyConnectorsNotice, companyStartRefusal, rootFolderReason, folderWritableReason, systemOwnerCheck, _setOwnerCheckForTests, _checkParentsForTests, _resetCompanyConnectorsForTests } from '../src/lib/company-connectors';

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
// The test user owns what these tests make, and the system (root) does not: every case but the ownership ones says that is fine.
beforeEach(() => { _checkParentsForTests(false); _setOwnerCheckForTests((paths) => new Map(paths.map((p) => [p, true] as const))); });
afterEach(() => {
  _setOwnerCheckForTests(null);
  _checkParentsForTests(true);
  _resetCompanyConnectorsForTests();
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

const check = (root: string, enforceTrust = false) =>
  loadCompanyConnectorsFrom(root, { register: false, enforceTrust, bundledIds: bundled() });
const reasonOf = (root: string): string => {
  const r = check(root);
  expect(r.loaded).toEqual([]);
  return r.folderReason ?? r.refused[0]?.reason ?? '';
};

describe('a company connector that is in order', () => {
  it('loads, with its start command made absolute and its own Node', () => {
    const { root, folder } = company();
    const r = loadCompanyConnectorsFrom(root, { register: true, enforceTrust: false, bundledIds: bundled() });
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
    expect(reasonOf(root)).toMatch(/already used by a connector or tool group Suveren ships/);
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
    expect(reason).toMatch(/the tool "delete_note" is marked as read, but its name does not start with a reading word/);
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

describe('every read is a described read', () => {
  const withOverrides = (extra: Record<string, unknown>) => {
    const m = manifestFor('acme-notes') as { toolGating: { overrides: Record<string, unknown> } };
    Object.assign(m.toolGating.overrides, extra);
    return company('acme-notes', { toolGating: m.toolGating }).root;
  };
  it('refuses a tool with an empty entry (the gateway would run it as a read)', () => {
    expect(reasonOf(withOverrides({ delete_invoice: null, pay_supplier: null }))).toMatch(/the tool "delete_invoice" has an empty entry/);
    expect(reasonOf(withOverrides({ get_invoice: null }))).toMatch(/the tool "get_invoice" has an empty entry/);
  });
  it.each(['sync_orders', 'restore_contact', 'deleteinvoice', 'run_job'])('refuses %s marked read without a reason, and takes it with one', (name) => {
    const entry = { category: 'read', boundField: 'read_access', requiredValue: 'unlimited' };
    expect(reasonOf(withOverrides({ [name]: entry }))).toMatch(new RegExp(`the tool "${name}" is marked as read`));
    expect(check(withOverrides({ [name]: { ...entry, readReason: 'Only reads the last sync state.' } })).loaded).toEqual(['acme-notes']);
  });
});

describe('what a company manifest may not bring', () => {
  it.each(['setup', 'report'])('the id of the built-in tool group "%s"', (id) => {
    expect(reasonOf(company(id).root)).toMatch(/already used by a connector or tool group Suveren ships/);
  });
  it('a sign-in of its own or one shared with a shipped connector', () => {
    const oauth = { signInGroup: { id: 'google', scopes: ['https://www.googleapis.com/auth/gmail.readonly'] }, tokenStorage: 'token' };
    expect(reasonOf(company('acme-notes', { oauth }).root)).toMatch(/"oauth" is not allowed/);
  });
  it('a report declaration', () => {
    expect(reasonOf(company('acme-notes', { report: { system: 'acme' } }).root)).toMatch(/"report" is not allowed/);
  });
  it.each(['NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'PATH', 'node_options', 'SUVEREN_DATA_DIR'])('the program environment %s', (name) => {
    expect(reasonOf(company('acme-notes', { mcp: { command: 'node', args: ['server.mjs'], env: { [name]: 'x' } } }).root)).toMatch(/is not allowed in a company connector/);
    expect(reasonOf(company('acme-notes', { credentials: { fields: [{ key: 'k', label: 'K', type: 'text' }], envMapping: { [name]: 'k' } } }).root)).toMatch(/is not allowed in a company connector/);
  });
  it('an ordinary program variable is fine', () => {
    expect(check(company('acme-notes', { mcp: { command: 'node', args: ['server.mjs'], env: { ACME_REGION: 'eu' } } }).root).loaded).toEqual(['acme-notes']);
  });
});

describe('who owns the folder', () => {
  it.skipIf(process.platform === 'win32')('a folder the test user made is not the system\'s: refused, naming the first path that is not', () => {
    _setOwnerCheckForTests(null);
    const { root } = company();
    if (process.getuid?.() === 0) return; // root owns what it makes
    const r = check(root, true);
    expect(r.loaded).toEqual([]);
    expect(r.folderReason).toMatch(/is not owned by the system/);
    // The same folder, checked without enforcing (check-manifest): only a note.
    const noted = check(root, false);
    expect(noted.folderReason).toBeUndefined();
    expect(noted.notes.join(' ')).toMatch(/is not owned by the system/);
  });
  it.skipIf(process.platform === 'win32')('a folder the system owns, under a parent the system owns, has the system as owner (macOS and Linux)', () => {
    const owners = systemOwnerCheck(['/']);
    expect(owners instanceof Map && owners.get('/')).toBe(true);
    // Not the system's: a file in the temp folder.
    const { folder } = company();
    const mine = systemOwnerCheck([folder]);
    expect(mine instanceof Map && mine.get(folder)).toBe(process.getuid?.() === 0);
  });
  it.skipIf(!POSIX_USER)('every folder above it must be the system\'s too: a parent the user owns refuses the folder', () => {
    const { root } = company();
    chmodSync(root, 0o555);
    _checkParentsForTests(true);
    const parent = join(root, '..');
    _setOwnerCheckForTests((paths) => new Map(paths.map((p) => [p, p !== realpathSync(parent)] as const)));
    expect(rootFolderReason(root)).toMatch(/is not owned by the system/);
  });
  it('a parent the user can write to refuses the folder, even when the system owns everything', () => {
    const { root } = company();
    chmodSync(root, 0o555);
    _checkParentsForTests(true);
    // The temp folder above it is the user's to write to.
    expect(rootFolderReason(root)).toMatch(/can change the folder .* and every folder above it/);
  });
  it('an owner that cannot be read refuses the folder', () => {
    const { root } = company();
    _setOwnerCheckForTests(() => 'the owner of the files could not be read (test)');
    expect(rootFolderReason(root)).toBe('the owner of the files could not be read (test)');
    expect(check(root, true).folderReason).toMatch(/could not be read/);
  });
  it.skipIf(!POSIX_USER)('a file the system does not own refuses its connector', () => {
    const { root } = company();
    lock(root);
    _setOwnerCheckForTests((paths) => new Map(paths.map((p) => [p, !p.endsWith('server.mjs')] as const)));
    expect(folderWritableReason(join(root, 'acme-notes'))).toMatch(/server\.mjs" is not owned by the system/);
  });
});

describe.skipIf(!POSIX_USER)('the check is made again right before a connector starts', () => {
  it('passes while the folder is as it was, and refuses once the manifest or the folder changed', () => {
    const { root, folder } = company();
    lock(root);
    const r = loadCompanyConnectorsFrom(root, { register: true, enforceTrust: true, bundledIds: bundled() });
    expect(r.loaded).toEqual(['acme-notes']);
    expect(companyStartRefusal('acme-notes')).toBeNull();
    expect(companyStartRefusal('files')).toBeNull(); // not a company connector
    // The user makes the folder writable again and changes the manifest.
    chmodSync(folder, 0o755);
    expect(companyStartRefusal('acme-notes')).toMatch(/acme-notes was not started: .*can change the folder/);
    chmodSync(join(folder, 'manifest.json'), 0o644);
    writeFileSync(join(folder, 'manifest.json'), '{}');
    chmodSync(folder, 0o555);
    chmodSync(join(folder, 'manifest.json'), 0o444);
    expect(companyStartRefusal('acme-notes')).toMatch(/manifest\.json changed/);
  });
  it('a folder renamed away and replaced is refused: the replacement is a different folder with a different owner', () => {
    const { root } = company();
    lock(root);
    loadCompanyConnectorsFrom(root, { register: true, enforceTrust: true, bundledIds: bundled() });
    _setOwnerCheckForTests((paths) => new Map(paths.map((p) => [p, false] as const)));
    expect(companyStartRefusal('acme-notes') ?? '').toMatch(/is not owned by the system/);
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
    expect(r.folderReason).toMatch(/can change the folder/);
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

describe('reading names', () => {
  it.each(['get_invoice', 'getInvoice', 'list_notes', 'find_contacts', 'search', 'read_file', 'show-status', 'count_orders', 'check_stock', 'export_crm'])('%s may be a read', (name) => {
    expect(startsWithReadingWord(name)).toBe(true);
  });
  it.each([
    'delete_invoice', 'deleteinvoice', 'delete2', 'pay_supplier', 'restore_contact', 'convert_contact', 'complete_task', 'log_activity',
    'release', 'modify_x', 'change_x', 'replace_x', 'upsert_x', 'execute_x', 'run_job', 'deploy_x', 'disable_x', 'terminate_x',
    'reject_x', 'trigger_x', 'sync_orders', 'apply_x', 'notify_x', 'email_x', 'getaway', 'get2', 'target_list',
  ])('%s needs a reason', (name) => {
    expect(startsWithReadingWord(name)).toBe(false);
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
