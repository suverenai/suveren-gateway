/**
 * Company connectors (src/lib/company-connectors.ts): what is loaded from the folder IT names, and what is refused.
 *
 * Real files in a real temp folder, the real profile catalog, the real checks. The "gateway's user cannot change the
 * folder" cases need a user who really cannot (a normal user on macOS and Linux); on Windows the folder's access list
 * decides and a test folder is always changeable by its creator, so those cases do not run there (docs/connect-your-own-system.md).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { loadProfiles, shippedProfileIds } from '../src/lib/profile-loader';
import { _resetPolicyCacheForTests, _setSystemPolicyLocationsForTests } from '../src/lib/policy';
import { loadManifests, getAllManifests, getManifest, isCompanyManifest, MANIFEST_VERSION } from '../src/lib/manifest-loader';
import { loadCompanyConnectorsFrom, startsWithReadingWord, changeWordIn, joiningWordIn, ownerFromSddl, sddlOwnerIsTrusted, pathFromHex, hexFromPath, parseOwnerLines, dropUntrustedSourceEnv, companyStartCommand, canCreateIn, unavailableCompanyConnectorsNotice, companyStartRefusal, rootFolderReason, folderWritableReason, systemOwnerCheck, _setOwnerCheckForTests, _checkParentsForTests, _resetCompanyConnectorsForTests } from '../src/lib/company-connectors';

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
  _setSystemPolicyLocationsForTests(null);
  _resetPolicyCacheForTests();
  _resetCompanyConnectorsForTests();
  for (const r of roots.splice(0)) { unlock(r); rmSync(r, { recursive: true, force: true }); }
});

function manifestFor(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    manifestVersion: '1',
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
const reasonOf = async (root: string): Promise<string> => {
  const r = await check(root);
  expect(r.loaded).toEqual([]);
  return r.folderReason ?? r.refused[0]?.reason ?? '';
};

describe('a company connector that is in order', () => {
  it('loads, with its start command made absolute and its own Node', async () => {
    const { root, folder } = company();
    const r = await loadCompanyConnectorsFrom(root, { register: true, enforceTrust: false, bundledIds: bundled() });
    expect(r.refused).toEqual([]);
    expect(r.loaded).toEqual(['acme-notes']);
    const m = getManifest('acme-notes')!;
    expect(isCompanyManifest('acme-notes')).toBe(true);
    expect(m.mcp.command).toBe(process.execPath);
    expect(m.mcp.args).toEqual([join(folder, 'server.mjs')]);
    // The bundled connectors are not company connectors.
    expect(isCompanyManifest('files')).toBe(false);
  });

  it('loads a program file inside its folder as the start command', async () => {
    const { root, folder } = company('acme-prog', { mcp: { command: './prog', args: ['--x'] } }, (f) => writeFileSync(join(f, 'prog'), '#!/bin/sh\n', { mode: 0o755 }));
    const r = await check(root);
    if (process.platform === 'win32') return; // a file is "executable" by its name there; covered by the node case
    expect(r.refused).toEqual([]);
    expect(r.loaded).toEqual(['acme-prog']);
    void folder;
  });

  it('loads a read whose name says it changes something when the manifest states why', async () => {
    const over = manifestFor('acme-notes') as { toolGating: { overrides: Record<string, unknown> } };
    over.toolGating.overrides.delete_note_preview = { category: 'read', boundField: 'read_access', requiredValue: 'unlimited', readReason: 'Shows what a delete would remove; it changes nothing.' };
    const { root } = company('acme-notes', { toolGating: over.toolGating });
    expect((await check(root)).loaded).toEqual(['acme-notes']);
  });
});

describe('the manifest version', () => {
  it('reads a manifest without manifestVersion as version "1" and loads it', async () => {
    const r = await check(company('acme-notes', { manifestVersion: undefined }).root);
    expect(r.refused).toEqual([]);
    expect(r.loaded).toEqual(['acme-notes']);
    expect(r.versions).toEqual({ 'acme-notes': '1' });
  });

  it.each([[2], [0], [1], [1.5], [null], [true], ['2'], ['1.0'], [''], [['1']]])('refuses manifestVersion %j, naming the versions it reads', async (v) => {
    const reason = await reasonOf(company('acme-notes', { manifestVersion: v }).root);
    expect(reason).toBe(`"manifestVersion" is ${JSON.stringify(v)}, which this gateway does not read. It reads manifest version "1"`);
  });

  it('loads manifestVersion "1"', async () => {
    const r = await check(company('acme-notes', { manifestVersion: '1' }).root);
    expect(r.loaded).toEqual(['acme-notes']);
    expect(r.versions).toEqual({ 'acme-notes': '1' });
  });

  it('is checked before the other rules, so the one fix named is the first one', async () => {
    const reason = await reasonOf(company('acme-notes', { manifestVersion: '2', id: 'other-notes' }).root);
    expect(reason).toMatch(/^"manifestVersion" is "2"/);
  });

  it('every shipped manifest carries the current version', () => {
    const dir = resolve(__dirname, '..', '..', '..', 'content', 'integrations');
    const files = readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'index.json');
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      expect(JSON.parse(readFileSync(join(dir, f), 'utf8')).manifestVersion, f).toBe(MANIFEST_VERSION);
    }
  });
});

describe('what is refused, with the reason', () => {
  it('a manifest.json that is not there', async () => {
    const { root } = company('acme-notes', {}, (f) => rmSync(join(f, 'manifest.json')));
    expect(await reasonOf(root)).toMatch(/no manifest\.json/);
  });

  it('a manifest.json that is not JSON', async () => {
    const { root } = company('acme-notes', {}, (f) => writeFileSync(join(f, 'manifest.json'), '{ nope'));
    expect(await reasonOf(root)).toMatch(/not valid JSON/);
  });

  it('an id that is not the folder\'s name', async () => {
    const { root } = company('acme-notes', { id: 'other-notes' });
    expect(await reasonOf(root)).toMatch(/must be the name of the connector's folder/);
  });

  it('an id a shipped connector has', async () => {
    const { root } = company('files');
    expect(await reasonOf(root)).toMatch(/already used by a connector or tool group Suveren ships/);
  });

  it('an npm package', async () => {
    const { root } = company('acme-notes', { npmPackage: '@acme/notes-mcp', npmVersion: '1.0.0' });
    expect(await reasonOf(root)).toMatch(/"npmPackage" is not allowed/);
  });

  it('personalDefault, replaces and passEnv', async () => {
    expect(await reasonOf(company('acme-notes', { personalDefault: true }).root)).toMatch(/personalDefault/);
    expect(await reasonOf(company('acme-notes', { replaces: [{ id: 'files' }] }).root)).toMatch(/replaces/);
    expect(await reasonOf(company('acme-notes', { mcp: { command: 'node', args: ['server.mjs'], passEnv: ['HOME'] } }).root)).toMatch(/passEnv/);
  });

  it('a profile named by its short name, and says the full id to use', async () => {
    const { root } = company('acme-notes', { profile: 'files' });
    const reason = await reasonOf(root);
    expect(reason).toMatch(/Name it by its full id/);
    expect(reason).toContain(filesProfile);
  });

  it('a profile the gateway does not ship', async () => {
    const { root } = company('acme-notes', { profile: 'github.com/acme/orders@0.1' });
    expect(await reasonOf(root)).toMatch(/does not ship/);
  });

  it('a profile in a tool\'s own entry that the gateway does not ship', async () => {
    const m = manifestFor('acme-notes') as { toolGating: { overrides: Record<string, Record<string, unknown>> } };
    m.toolGating.overrides.save_note.profile = 'orders';
    expect(await reasonOf(company('acme-notes', { toolGating: m.toolGating }).root)).toMatch(/the tool "save_note" names the profile "orders"/);
  });

  it('a start command found on the search path', async () => {
    expect(await reasonOf(company('acme-notes', { mcp: { command: 'npx', args: ['-y', 'x'] } }).root)).toMatch(/search path is not allowed/);
    expect(await reasonOf(company('acme-notes', { mcp: { command: 'python', args: ['x.py'] } }).root)).toMatch(/must be a file inside the connector's folder/);
  });

  it('a start command or script outside the connector\'s folder', async () => {
    const outside = company('acme-notes', { mcp: { command: 'node', args: ['../elsewhere.mjs'] } }, (f) => writeFileSync(join(f, '..', 'elsewhere.mjs'), ''));
    expect(await reasonOf(outside.root)).toMatch(/lies outside the connector's folder/);
    const program = company('acme-notes', { mcp: { command: '../elsewhere', args: [] } }, (f) => writeFileSync(join(f, '..', 'elsewhere'), '', { mode: 0o755 }));
    expect(await reasonOf(program.root)).toMatch(/lies outside the connector's folder/);
  });

  it('a script that links out of the folder', async () => {
    const { root } = company('acme-notes', {}, (f, r) => {
      const target = join(r, '..', `outside-${Date.now()}.mjs`);
      writeFileSync(target, '');
      roots.push(target);
      rmSync(join(f, 'server.mjs'));
      try { symlinkSync(target, join(f, 'server.mjs')); } catch { /* no symlinks here */ }
    });
    if (process.platform === 'win32') return;
    expect(await reasonOf(root)).toMatch(/lies outside the connector's folder|leads out of the folder/);
  });

  it('node without a script, a script that is not there', async () => {
    expect(await reasonOf(company('acme-notes', { mcp: { command: 'node', args: [] } }).root)).toMatch(/names no script/);
    expect(await reasonOf(company('acme-notes', { mcp: { command: 'node', args: ['gone.mjs'] } }).root)).toMatch(/is not a file in the connector's folder/);
  });

  it('a write marked as read, naming the tool and the way out', async () => {
    const m = manifestFor('acme-notes') as { toolGating: { overrides: Record<string, unknown> } };
    m.toolGating.overrides.delete_note = { category: 'read', boundField: 'read_access', requiredValue: 'unlimited' };
    const reason = await reasonOf(company('acme-notes', { toolGating: m.toolGating }).root);
    expect(reason).toMatch(/the tool "delete_note" is marked as read, but its name does not start with a reading word/);
    expect(reason).toMatch(/readReason/);
  });

  it('a manifest that fails a check every shipped connector passes too', async () => {
    expect(await reasonOf(company('acme-notes', { localOnly: 'yes' }).root)).toMatch(/localOnly must be a boolean/);
  });

  it('a second connector does not stop the first', async () => {
    const { root } = company('acme-notes');
    mkdirSync(join(root, 'broken'));
    const r = await check(root);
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
  it('refuses a tool with an empty entry (the gateway would run it as a read)', async () => {
    expect(await reasonOf(withOverrides({ delete_invoice: null, pay_supplier: null }))).toMatch(/the tool "delete_invoice" has an empty entry/);
    expect(await reasonOf(withOverrides({ get_invoice: null }))).toMatch(/the tool "get_invoice" has an empty entry/);
  });
  it.each(['sync_orders', 'restore_contact', 'deleteinvoice', 'run_job'])('refuses %s marked read without a reason, and takes it with one', async (name) => {
    const entry = { category: 'read', boundField: 'read_access', requiredValue: 'unlimited' };
    expect(await reasonOf(withOverrides({ [name]: entry }))).toMatch(new RegExp(`the tool "${name}" is marked as read`));
    expect((await check(withOverrides({ [name]: { ...entry, readReason: 'Only reads the last sync state.' } }))).loaded).toEqual(['acme-notes']);
  });
});

describe('what a company manifest may not bring', () => {
  it.each(['setup', 'report'])('the id of the built-in tool group "%s"', async (id) => {
    expect(await reasonOf(company(id).root)).toMatch(/already used by a connector or tool group Suveren ships/);
  });
  it('A1-1: the id "ai-config", the name of the person\'s AI provider key in the vault', async () => {
    expect(await reasonOf(company('ai-config').root)).toMatch(/a credential the gateway keeps for itself/);
  });
  it('a sign-in of its own or one shared with a shipped connector', async () => {
    const oauth = { signInGroup: { id: 'google', scopes: ['https://www.googleapis.com/auth/gmail.readonly'] }, tokenStorage: 'token' };
    expect(await reasonOf(company('acme-notes', { oauth }).root)).toMatch(/"oauth" is not allowed/);
  });
  it('a report declaration', async () => {
    expect(await reasonOf(company('acme-notes', { report: { system: 'acme' } }).root)).toMatch(/"report" is not allowed/);
  });
  it.each(['NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'PATH', 'node_options', 'SUVEREN_DATA_DIR'])('the program environment %s', async (name) => {
    expect(await reasonOf(company('acme-notes', { mcp: { command: 'node', args: ['server.mjs'], env: { [name]: 'x' } } }).root)).toMatch(/is not allowed in a company connector/);
    expect(await reasonOf(company('acme-notes', { credentials: { fields: [{ key: 'k', label: 'K', type: 'text' }], envMapping: { [name]: 'k' } } }).root)).toMatch(/is not allowed in a company connector/);
  });
  it('an ordinary program variable is fine', async () => {
    expect((await check(company('acme-notes', { mcp: { command: 'node', args: ['server.mjs'], env: { ACME_REGION: 'eu' } } }).root)).loaded).toEqual(['acme-notes']);
  });
});

describe('who owns the folder', () => {
  it.skipIf(process.platform === 'win32')('a folder the test user made is not the system\'s: refused, naming the first path that is not', async () => {
    _setOwnerCheckForTests(null);
    const { root } = company();
    if (process.getuid?.() === 0) return; // root owns what it makes
    const r = await check(root, true);
    expect(r.loaded).toEqual([]);
    expect(r.folderReason).toMatch(/is not owned by the system/);
    // The same folder, checked without enforcing (check-manifest): only a note.
    const noted = await check(root, false);
    expect(noted.folderReason).toBeUndefined();
    expect(noted.notes.join(' ')).toMatch(/is not owned by the system/);
  });
  it.skipIf(process.platform === 'win32')('a folder the system owns, under a parent the system owns, has the system as owner (macOS and Linux)', async () => {
    const owners = await systemOwnerCheck(['/']);
    expect(owners instanceof Map && owners.get('/')).toBe(true);
    // Not the system's: a file in the temp folder.
    const { folder } = company();
    const mine = await systemOwnerCheck([folder]);
    expect(mine instanceof Map && mine.get(folder)).toBe(process.getuid?.() === 0);
  });
  it.skipIf(!POSIX_USER)('every folder above it must be the system\'s too: a parent the user owns refuses the folder', async () => {
    const { root } = company();
    chmodSync(root, 0o555);
    _checkParentsForTests(true);
    const parent = join(root, '..');
    _setOwnerCheckForTests((paths) => new Map(paths.map((p) => [p, p !== realpathSync(parent)] as const)));
    expect(await rootFolderReason(root)).toMatch(/is not owned by the system/);
  });
  it('a parent the user can write to refuses the folder, even when the system owns everything', async () => {
    const { root } = company();
    chmodSync(root, 0o555);
    _checkParentsForTests(true);
    // The temp folder above it is the user's to write to.
    expect(await rootFolderReason(root)).toMatch(/can change the folder .* and every folder above it/);
  });
  it('an owner that cannot be read refuses the folder', async () => {
    const { root } = company();
    _setOwnerCheckForTests(() => 'the owner of the files could not be read (test)');
    expect(await rootFolderReason(root)).toBe('the owner of the files could not be read (test)');
    expect((await check(root, true)).folderReason).toMatch(/could not be read/);
  });
  it.skipIf(!POSIX_USER)('files the operating system adds stay in the owner check', async () => {
    const { root } = company();
    const folder = join(root, 'acme-notes');
    mkdirSync(join(folder, '__MACOSX'));
    writeFileSync(join(folder, '__MACOSX', '._x'), 'x');
    writeFileSync(join(folder, '.DS_Store'), 'x');
    lock(root);
    _setOwnerCheckForTests((paths) => new Map(paths.map((p) => [p, !/\.DS_Store$|\._x$/.test(p)] as const)));
    expect(await folderWritableReason(folder)).toMatch(/(\.DS_Store|\._x)" is not owned by the system/);
  });
  it.skipIf(!POSIX_USER)('a file the system does not own refuses its connector', async () => {
    const { root } = company();
    lock(root);
    _setOwnerCheckForTests((paths) => new Map(paths.map((p) => [p, !p.endsWith('server.mjs')] as const)));
    expect(await folderWritableReason(join(root, 'acme-notes'))).toMatch(/server\.mjs" is not owned by the system/);
  });
});

describe.skipIf(!POSIX_USER)('the check is made again right before a connector starts', () => {
  it('passes while the folder is as it was, and refuses once the manifest or the folder changed', async () => {
    const { root, folder } = company();
    lock(root);
    const r = await loadCompanyConnectorsFrom(root, { register: true, enforceTrust: true, bundledIds: bundled() });
    expect(r.loaded).toEqual(['acme-notes']);
    expect(await companyStartRefusal('acme-notes')).toBeNull();
    expect(await companyStartRefusal('files')).toBeNull(); // not a company connector
    // The user makes the folder writable again and changes the manifest.
    chmodSync(folder, 0o755);
    expect(await companyStartRefusal('acme-notes')).toMatch(/acme-notes was not started: .*can change the folder/);
    chmodSync(join(folder, 'manifest.json'), 0o644);
    writeFileSync(join(folder, 'manifest.json'), '{}');
    chmodSync(folder, 0o555);
    chmodSync(join(folder, 'manifest.json'), 0o444);
    expect(await companyStartRefusal('acme-notes')).toMatch(/manifest\.json changed/);
  });
  it('a folder renamed away and replaced is refused: the replacement is a different folder with a different owner', async () => {
    const { root } = company();
    lock(root);
    await loadCompanyConnectorsFrom(root, { register: true, enforceTrust: true, bundledIds: bundled() });
    _setOwnerCheckForTests((paths) => new Map(paths.map((p) => [p, false] as const)));
    expect(await companyStartRefusal('acme-notes') ?? '').toMatch(/is not owned by the system/);
  });
});

describe('the folder itself', () => {
  it('a folder that is not there, and a file where a folder should be', async () => {
    const { root } = company();
    expect((await check(join(root, 'nope'))).folderReason).toMatch(/does not exist/);
    writeFileSync(join(root, 'afile'), '');
    expect((await check(join(root, 'afile'))).folderReason).toMatch(/not a folder/);
  });

  it.skipIf(!POSIX_USER)('is refused when the gateway\'s user can add files to it', async () => {
    const { root } = company();
    // Every connector folder and file is locked, the folder IT named is not: a connector could be added or swapped.
    lock(join(root, 'acme-notes'));
    chmodSync(root, 0o755);
    const r = await check(root, true);
    expect(r.folderReason).toMatch(/can change the folder/);
    expect(r.loaded).toEqual([]);
  });

  it.skipIf(!POSIX_USER)('is refused when a connector folder or a file in it can be changed', async () => {
    const a = company();
    lock(a.root);
    chmodSync(a.folder, 0o755);
    expect((await check(a.root, true)).refused[0]?.reason).toMatch(/can change the folder/);
    const b = company();
    lock(b.root);
    chmodSync(join(b.folder, 'server.mjs'), 0o644);
    expect((await check(b.root, true)).refused[0]?.reason).toMatch(/can change the file/);
  });

  it.skipIf(!POSIX_USER)('loads when only IT can change it', async () => {
    const { root } = company();
    lock(root);
    const r = await check(root, true);
    expect(r.folderReason).toBeUndefined();
    expect(r.refused).toEqual([]);
    expect(r.loaded).toEqual(['acme-notes']);
    expect(await canCreateIn(root)).toBe(false);
  });

  it('only says so, and still checks the rest, when asked not to refuse for it (check-manifest)', async () => {
    const { root } = company();
    const r = await check(root, false);
    expect(r.loaded).toEqual(['acme-notes']);
  });
});

describe('reading names', () => {
  it.each(['get_invoice', 'getInvoice', 'list_notes', 'find_contacts', 'search', 'read_file', 'show-status', 'count_items', 'check_stock', 'export_crm', 'get.invoice'])('%s may be a read', (name) => {
    expect(startsWithReadingWord(name)).toBe(true);
  });
  it.each([
    'delete_invoice', 'deleteinvoice', 'delete2', 'pay_supplier', 'restore_contact', 'convert_contact', 'complete_task', 'log_activity',
    'release', 'modify_x', 'change_x', 'replace_x', 'upsert_x', 'execute_x', 'run_job', 'deploy_x', 'disable_x', 'terminate_x',
    'reject_x', 'trigger_x', 'sync_orders', 'apply_x', 'notify_x', 'email_x', 'getaway', 'get2', 'target_list',
    // a reading word first, a change word later in the name
    'get_and_delete', 'list-then-pay', 'find_and_replace', 'export_and_send', 'check_out_cart', 'get_or_create_contact',
    'read_then_wipe', 'getDelete', 'showPay', 'get.and.delete', 'findAndReplace',
    // compound names and more change words
    'get_and_exec', 'get_and_mutate', 'get_and_overwrite', 'list_and_truncate', 'get_and_deactivate', 'get_and_unlink', 'get_and_wire',
    'get_and_lock', 'search_and_buy', 'count_and_increment', 'check_in_guest', 'export_to_ftp', 'list_or_else', 'get_then_x', 'getAndExec',
    // not a reading word on its own
    'checkout', 'exporter_send', 'lists', 'count2', 'sync_all',
  ])('%s needs a reason', (name) => {
    expect(startsWithReadingWord(name)).toBe(false);
  });
  it('the refusal says why for a joined name', async () => {
    const m = manifestFor('acme-notes') as { toolGating: { overrides: Record<string, unknown> } };
    m.toolGating.overrides.export_to_ftp = { category: 'read', boundField: 'read_access', requiredValue: 'unlimited' };
    expect(await reasonOf(company('acme-notes', { toolGating: m.toolGating }).root)).toContain('or joins two steps ("to")');
  });
  it('says which change word it found', () => {
    expect(changeWordIn('get_and_delete')).toBe('delete');
    expect(changeWordIn('check_out_cart')).toBe('check out');
    expect(changeWordIn('get_invoice')).toBeUndefined();
    expect(changeWordIn('check_in_guest')).toBe('check in');
    expect(joiningWordIn('export_to_ftp')).toBe('to');
    expect(joiningWordIn('get_invoice')).toBeUndefined();
  });
  it.each(['get_and_exec', 'export_to_ftp', 'check_in_guest', 'get_and_delete', 'list-then-pay', 'find_and_replace', 'export_and_send', 'check_out_cart', 'get_or_create_contact', 'read_then_wipe', 'getDelete', 'showPay'])('%s marked read without a reason is refused by the loader, and loads with one', async (name) => {
    const m = manifestFor('acme-notes') as { toolGating: { overrides: Record<string, unknown> } };
    const entry = { category: 'read', boundField: 'read_access', requiredValue: 'unlimited' };
    m.toolGating.overrides[name] = entry;
    expect(await reasonOf(company('acme-notes', { toolGating: m.toolGating }).root)).toMatch(new RegExp(`the tool "${name}" is marked as read`));
    m.toolGating.overrides[name] = { ...entry, readReason: 'Only reads.' };
    expect((await check(company('acme-notes', { toolGating: m.toolGating }).root)).loaded).toEqual(['acme-notes']);
  });
});

describe('the owner on Windows, from the security descriptor text', () => {
  it.each([
    ['O:BAG:SYD:AI(A;;FA;;;BA)', true], ['O:SYG:SYD:', true], ['O:S-1-5-32-544G:SYD:', true], ['O:S-1-5-18D:', true],
    ['O:S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464G:SY', true],
    ['O:S-1-5-21-111-222-333-1001G:S-1-5-21-111-222-333-513D:', false], ['O:BUG:BUD:', false], ['O:WD', false], ['G:SYD:', false], ['', false],
  ])('%s', (sddl, trusted) => {
    expect(sddlOwnerIsTrusted(sddl)).toBe(trusted);
  });
  it('reads the owner out', () => {
    expect(ownerFromSddl('O:BAG:SYD:AI(A;;FA;;;BA)')).toBe('BA');
    expect(ownerFromSddl('G:SY')).toBeUndefined();
  });
});

describe('paths with characters outside ASCII', () => {
  it.each(['preise-für-kunden.txt', 'C:\\ordner\\übersicht-€.txt', 'データ.json', 'emoji-\u{1F600}.txt', 'plain.txt'])('%s survives the hex form PowerShell writes', (p) => {
    expect(pathFromHex(hexFromPath(p))).toBe(p);
  });
  it('rejects text that is not that form', () => {
    expect(pathFromHex('')).toBeUndefined();
    expect(pathFromHex('abc')).toBeUndefined();
    expect(pathFromHex('00zz')).toBeUndefined();
  });
  it('reads the script\'s lines: an Administrators-owned file with an umlaut is the system\'s, a person-owned one is not', () => {
    const adm = 'C:\\Program Files\\Suveren\\connectors\\acme\\preise-für-kunden.txt';
    const me = 'C:\\Program Files\\Suveren\\connectors\\acme\\meine-datei-ä.txt';
    const map = parseOwnerLines(`O:BAG:SYD:AI(A;;FA;;;BA)|${hexFromPath(adm)}\r\nO:S-1-5-21-1-2-3-1001G:S-1-5-21-1-2-3-513D:|${hexFromPath(me)}\r\nnoise line\r\n`);
    expect(map.get(adm)).toBe(true);
    expect(map.get(me)).toBe(false);
    expect(map.size).toBe(2);
  });
  it('a connector with a non-ASCII file name loads', async () => {
    const { root } = company('acme-notes', {}, (f) => writeFileSync(join(f, 'preise-für-kunden.txt'), 'x'));
    expect((await check(root)).loaded).toEqual(['acme-notes']);
  });
});

describe('links', () => {
  it.skipIf(process.platform === 'win32')('a connector folder that is a link is refused, even when it leads to a good connector', async () => {
    const { root } = company('acme-real');
    symlinkSync(join(root, 'acme-real'), join(root, 'acme-linked'));
    const r = await check(root);
    expect(r.loaded).toEqual(['acme-real']);
    expect(r.refused.find((x) => x.id === 'acme-linked')?.reason).toMatch(/is a link/);
  });
  it.skipIf(process.platform === 'win32')('a connectors folder named through a link is refused (the parent check would run on the target)', async () => {
    const { root } = company();
    const link = join(realpathSync(mkdtempSync(join(tmpdir(), 'company-link-'))), 'via-link');
    roots.push(join(link, '..'));
    symlinkSync(root, link);
    const r = await check(link, true);
    expect(r.folderReason).toMatch(/contains a link/);
    expect(r.loaded).toEqual([]);
  });
});

describe('source folders the environment names, under IT policy', () => {
  it('without a policy nothing is dropped', async () => {
    const env: NodeJS.ProcessEnv = { SUVEREN_PROFILES_DIR: '/somewhere' };
    _setSystemPolicyLocationsForTests({ file: join(tmpdir(), 'no-such-policy-file.json') });
    _resetPolicyCacheForTests();
    expect(await dropUntrustedSourceEnv(env)).toEqual([]);
    expect(env.SUVEREN_PROFILES_DIR).toBe('/somewhere');
  });
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('under a policy a folder that does not pass the trust check is dropped and a trusted one is kept', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'policy-src-')));
    roots.push(dir);
    const file = join(dir, 'policy.json');
    writeFileSync(file, JSON.stringify({ Simulation: false }));
    _setSystemPolicyLocationsForTests({ file });
    _resetPolicyCacheForTests();
    const mine = join(dir, 'profiles');
    mkdirSync(mine);
    writeFileSync(join(mine, 'index.json'), '{}');
    // The test user made it and can change it: dropped.
    const env: NodeJS.ProcessEnv = { SUVEREN_PROFILES_DIR: mine, SUVEREN_GUIDES_DIR: join(dir, 'missing') };
    _setOwnerCheckForTests(null);
    const dropped = await dropUntrustedSourceEnv(env);
    expect(dropped.sort()).toEqual(['SUVEREN_GUIDES_DIR', 'SUVEREN_PROFILES_DIR']);
    expect(env.SUVEREN_PROFILES_DIR).toBeUndefined();
    // Owned by the system (injected), parents not checked, folder not writable: kept.
    _setOwnerCheckForTests((paths) => new Map(paths.map((p) => [p, true] as const)));
    _checkParentsForTests(false);
    chmodSync(join(mine, 'index.json'), 0o444);
    chmodSync(mine, 0o555);
    const env2: NodeJS.ProcessEnv = { SUVEREN_PROFILES_DIR: mine };
    expect(await dropUntrustedSourceEnv(env2)).toEqual([]);
    expect(env2.SUVEREN_PROFILES_DIR).toBe(mine);
  });
});

describe('the start command', () => {
  it('"node" becomes the Node that runs the gateway', async () => {
    const { folder } = company();
    const r = companyStartCommand({ command: 'node', args: ['server.mjs', '--port', '1'] }, folder, '/the/node');
    expect(r).toEqual({ ok: true, command: '/the/node', args: [join(folder, 'server.mjs'), '--port', '1'] });
  });
  it('a folder copied somewhere else keeps working: nothing in the manifest names where it is', async () => {
    const { folder, root } = company();
    const moved = join(root, 'moved', 'acme-notes');
    mkdirSync(join(root, 'moved'));
    cpSync(folder, moved, { recursive: true });
    const r = await check(join(root, 'moved'));
    expect(r.loaded).toEqual(['acme-notes']);
  });
});

describe('what the AI is told', () => {
  it('the fact and who fixes it, never the reason, and only plain ids', async () => {
    const { root } = company('acme-pkg', { npmPackage: '@acme/x', npmVersion: '1.0.0' });
    mkdirSync(join(root, 'Not A Plain Id!'));
    const notice = unavailableCompanyConnectorsNotice(await check(root))!;
    expect(notice).toBe("acme-pkg is switched off by the company's IT. Tell the person that IT has to fix it. Neither the person nor you can change this.");
    expect(notice).not.toContain('npm');
    expect(notice).not.toContain('Plain');
  });
  it('nothing when everything loaded or there is no folder', async () => {
    expect(unavailableCompanyConnectorsNotice(await check(company().root))).toBeNull();
    expect(unavailableCompanyConnectorsNotice(null, [])).toBeNull();
    // IT's policy file was not trusted and named the connectors folder: the AI gets the one fact, no reason, no path.
    const fact = unavailableCompanyConnectorsNotice(null, ['ConnectorsDir'])!;
    expect(fact).toBe("The company's own connectors are switched off by the company's IT. Tell the person that IT has to fix it.");
    expect(unavailableCompanyConnectorsNotice(null, ['ConnectorFingerprints'])).toBeNull();
  });
});
