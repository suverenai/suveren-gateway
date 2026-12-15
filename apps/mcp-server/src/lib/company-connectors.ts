/**
 * Company connectors: a company's own system, put by its IT into one folder that only IT can change.
 *
 * `ConnectorsDir` exists only as IT policy (policy.ts). It names a folder with one sub-folder per connector:
 * `<ConnectorsDir>/acme-erp/manifest.json` plus the connector's program. The gateway loads these manifests on top of
 * the bundled ones and treats them like the shipped connectors: the same limits, the same tickets, the same approvals.
 *
 * Every manifest passes every check a shipped one passes (`manifestRefusalReason`), then these:
 *  - the folder, and every connector folder in it, is not writable by the gateway's own user (a real write attempt);
 *  - the id is the folder's name and is not the id of a bundled connector (the bundled one wins);
 *  - only profiles the gateway ships, by full id;
 *  - the start command is a file inside the connector's own folder, or `node` plus a script inside it;
 *  - no npm package: the program is the folder's, nothing is downloaded;
 *  - a tool whose name says it changes something, marked read, needs a stated reason.
 *
 * What this does not do: check that the manifest is right (a change marked read with a harmless name runs without a
 * ticket), that the program is honest, or that it is still the one IT installed.
 */
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import type { IntegrationManifest } from './manifest-loader';
import { getAllManifests, manifestRefusalReason, registerCompanyManifest } from './manifest-loader';
import { shippedProfileIds } from './profile-loader';
import { readPolicy } from './policy';

export interface CompanyRefusal {
  /** The connector's id (its folder's name when the manifest could not be read). */
  id: string;
  /** The connector's name as its manifest gives it, when it could be read. */
  name?: string;
  folder: string;
  reason: string;
}

export interface CompanyLoadResult {
  dir: string;
  /** Why the whole folder is refused (every connector in it is then refused), if it is. */
  folderReason?: string;
  loaded: string[];
  refused: CompanyRefusal[];
  /** Said, not refused: the check ran as a user who may differ from the gateway's. Only for `check-manifest`. */
  notes: string[];
}

/** What the connectors page and the log show when this gateway has a ConnectorsDir. */
let lastResult: CompanyLoadResult | null = null;
export function companyLoadResult(): CompanyLoadResult | null { return lastResult; }

// ─── Write-sounding tool names ───────────────────────────────────────────────

const WRITE_WORDS = new Set([
  'add', 'approve', 'archive', 'book', 'cancel', 'capture', 'charge', 'close', 'commit', 'create', 'delete', 'destroy',
  'drop', 'edit', 'erase', 'grant', 'import', 'insert', 'invite', 'issue', 'merge', 'move', 'order', 'patch', 'pay',
  'post', 'publish', 'purge', 'put', 'refund', 'remove', 'rename', 'reset', 'revoke', 'save', 'send', 'set', 'sign',
  'submit', 'transfer', 'update', 'upload', 'void', 'write',
]);

/** Words of a tool name: `delete_invoice`, `deleteInvoice` and `delete-invoice` all give delete, invoice. */
function wordsOf(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

/** The write word a tool's name contains, if any. */
export function writeWordIn(toolName: string): string | undefined {
  return wordsOf(toolName).find((w) => WRITE_WORDS.has(w) || (w.endsWith('s') && WRITE_WORDS.has(w.slice(0, -1))));
}

// ─── Folder checks ───────────────────────────────────────────────────────────

/** A real attempt to create a file in `dir`, as the user this process runs as. True when it worked (and is removed again). */
export function canCreateIn(dir: string): boolean {
  const probe = join(dir, `.suveren-write-probe-${randomBytes(6).toString('hex')}`);
  try {
    writeFileSync(probe, '', { flag: 'wx' });
  } catch {
    return false;
  }
  try { unlinkSync(probe); } catch { /* a stray empty file: the folder is refused anyway */ }
  return true;
}

function canWriteFile(path: string): boolean {
  // On Windows this checks the read-only attribute only, not the access list: the folder probe is the check there.
  try { accessSync(path, constants.W_OK); return true; } catch { return false; }
}

const WALK_LIMIT = 50_000;

/**
 * The reason a connector folder cannot be trusted, or null. Walks the folder without following links: no directory in
 * it may let this user create a file (a real attempt), no file may be writable (where the system can say), and no link
 * may lead out of it.
 */
export function folderWritableReason(folder: string): string | null {
  let seen = 0;
  const realRoot = realpathSync(folder);
  const stack = [folder];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    if (canCreateIn(dir)) {
      return `this computer's gateway user can change the folder "${dir}". The folder must be changeable by IT only.`;
    }
    for (const entry of readdirSync(dir)) {
      if (++seen > WALK_LIMIT) return `the folder holds more than ${WALK_LIMIT} files, which is too many to check`;
      const path = join(dir, entry);
      const st = lstatSync(path);
      if (st.isSymbolicLink()) {
        let target: string;
        try { target = realpathSync(path); } catch { return `"${path}" is a link to nothing`; }
        const rel = relative(realRoot, target);
        if (rel.startsWith('..') || isAbsolute(rel)) return `"${path}" is a link that leads out of the folder`;
        continue;
      }
      if (st.isDirectory()) stack.push(path);
      else if (st.isFile() && process.platform !== 'win32' && canWriteFile(path)) {
        return `this computer's gateway user can change the file "${path}". The files must be changeable by IT only.`;
      }
    }
  }
  return null;
}

// ─── Manifest checks that only company manifests get ─────────────────────────

export interface CompanyContext {
  /** The connector's own folder (the manifest's folder). */
  folder: string;
  /** Ids of the connectors this gateway ships. */
  bundledIds: ReadonlySet<string>;
  /** Full ids of the profiles this gateway ships. */
  profileIds: readonly string[];
}

function overrideProfiles(manifest: IntegrationManifest): Array<{ at: string; profile: string }> {
  const out = [{ at: '"profile"', profile: manifest.profile }];
  for (const [tool, entry] of Object.entries(manifest.toolGating?.overrides ?? {})) {
    const p = (entry as { profile?: unknown } | null)?.profile;
    if (typeof p === 'string') out.push({ at: `the tool "${tool}"`, profile: p });
  }
  return out;
}

function isInside(folder: string, path: string): boolean {
  let realFolder: string;
  let realPath: string;
  try { realFolder = realpathSync(folder); realPath = realpathSync(path); } catch { return false; }
  const rel = relative(realFolder, realPath);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * The start command for a company connector, made absolute: a file inside the connector's folder, or `node` (the
 * gateway's own Node) and a script inside it. Returns the reason instead when it is neither.
 */
export function companyStartCommand(
  mcp: { command?: unknown; args?: unknown },
  folder: string,
  nodePath: string = process.execPath,
): { ok: true; command: string; args: string[] } | { ok: false; reason: string } {
  if (typeof mcp.command !== 'string' || mcp.command.trim() === '') return { ok: false, reason: '"mcp.command" is missing' };
  if (!Array.isArray(mcp.args) || mcp.args.some((a) => typeof a !== 'string')) return { ok: false, reason: '"mcp.args" must be a list of text' };
  const args = mcp.args as string[];
  const command = mcp.command;

  const insideOrReason = (what: string, value: string): { path: string } | { reason: string } => {
    const path = resolve(folder, value);
    if (!existsSync(path) || !statSync(path).isFile()) {
      return { reason: `${what} "${value}" is not a file in the connector's folder (${folder})` };
    }
    if (!isInside(folder, path)) {
      return { reason: `${what} "${value}" lies outside the connector's folder. The program must be inside ${folder}` };
    }
    return { path };
  };

  if (command === 'node') {
    if (args.length === 0) return { ok: false, reason: '"mcp.command" is "node" but "mcp.args" names no script. The first argument must be the script, inside the connector\'s folder' };
    const script = insideOrReason('the script', args[0]);
    if ('reason' in script) return { ok: false, reason: script.reason };
    return { ok: true, command: nodePath, args: [script.path, ...args.slice(1)] };
  }
  if (!/[\\/]/.test(command)) {
    return { ok: false, reason: `"mcp.command" is "${command}". It must be a file inside the connector's folder (for example "./server"), or "node" with a script inside it. A program found on the computer's search path is not allowed` };
  }
  const program = insideOrReason('the program', command);
  if ('reason' in program) return { ok: false, reason: program.reason };
  if (process.platform !== 'win32') {
    try { accessSync(program.path, constants.X_OK); } catch { return { ok: false, reason: `the program "${command}" is not executable` }; }
  }
  return { ok: true, command: program.path, args };
}

/** The extra checks. Returns the reason, or null; `normalized` carries the manifest with an absolute start command. */
export function companyManifestReason(manifest: IntegrationManifest, ctx: CompanyContext): string | null {
  const id = (manifest as { id?: unknown }).id;
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{1,39}$/.test(id)) {
    return `"id" must be 2 to 40 lowercase letters, digits or dashes, starting with a letter (it is ${JSON.stringify(id)})`;
  }
  if (id !== basename(ctx.folder)) {
    return `the id "${id}" must be the name of the connector's folder, which is "${basename(ctx.folder)}"`;
  }
  if (ctx.bundledIds.has(id)) {
    return `the id "${id}" is already used by a connector Suveren ships. Choose another id`;
  }
  if (manifest.npmPackage !== undefined || manifest.npmVersion !== undefined) {
    return '"npmPackage" is not allowed in a company connector: its program is a file in this folder, and nothing is downloaded';
  }
  if (manifest.personalDefault) return '"personalDefault" is not allowed in a company connector: a person switches it on themself';
  if (manifest.replaces && manifest.replaces.length > 0) return '"replaces" is not allowed in a company connector';
  if (manifest.mcp?.passEnv && manifest.mcp.passEnv.length > 0) {
    return '"mcp.passEnv" is not allowed in a company connector. Put what the program needs under "credentials" so the person enters it';
  }
  for (const { at, profile } of overrideProfiles(manifest)) {
    if (ctx.profileIds.includes(profile)) continue;
    const short = typeof profile === 'string' ? profile.split('/').pop()!.replace(/@.*$/, '') : '';
    const candidates = ctx.profileIds.filter((p) => p.split('/').pop()!.replace(/@.*$/, '') === short);
    return candidates.length > 0
      ? `${at} names the profile "${profile}". Name it by its full id, for example "${candidates[candidates.length - 1]}"`
      : `${at} names the profile "${profile}", which this gateway does not ship. A company connector uses a profile the gateway ships, named by its full id`;
  }
  for (const [tool, entry] of Object.entries(manifest.toolGating?.overrides ?? {})) {
    const e = entry as { category?: unknown; readReason?: unknown } | null;
    if (e?.category !== 'read') continue;
    const word = writeWordIn(tool);
    if (!word) continue;
    if (typeof e.readReason === 'string' && e.readReason.trim() !== '') continue;
    return `the tool "${tool}" is marked as read, but its name says "${word}". A read runs without a ticket and without limits. If it only reads, add "readReason" to its entry saying why; if it changes something, remove "category": "read" and describe the change`;
  }
  return null;
}

// ─── Loading ─────────────────────────────────────────────────────────────────

function readManifestFile(file: string): { manifest: IntegrationManifest } | { reason: string } {
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch (e) { return { reason: `cannot read ${file}: ${(e as Error).message}` }; }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { reason: 'manifest.json is not a JSON object' };
    return { manifest: parsed as IntegrationManifest };
  } catch (e) {
    return { reason: `manifest.json is not valid JSON: ${(e as Error).message}` };
  }
}

/**
 * Check one connector folder. On success `manifest` has an absolute start command (what the registry compares with).
 * `loaded` is what is registered already;  */
export function checkCompanyConnector(
  folder: string,
  bundledIds: ReadonlySet<string>,
  loaded: IntegrationManifest[],
  opts: { checkFolderWrite: boolean },
): { ok: true; manifest: IntegrationManifest; notes: string[] } | { ok: false; refusal: CompanyRefusal } {
  const fail = (reason: string, name?: string, id?: string) => ({
    ok: false as const,
    refusal: { id: id ?? basename(folder), ...(name ? { name } : {}), folder, reason },
  });
  const file = join(folder, 'manifest.json');
  const read = readManifestFile(file);
  if ('reason' in read) return fail(read.reason);
  const manifest = read.manifest;
  const name = typeof manifest.name === 'string' ? manifest.name : undefined;
  const idText = typeof manifest.id === 'string' ? manifest.id : undefined;

  const notes: string[] = [];
  try {
    const writable = folderWritableReason(folder);
    if (writable) {
      if (opts.checkFolderWrite) return fail(writable, name, idText ?? basename(folder));
      notes.push(`${writable} (checked as the user running this command; the gateway checks as its own user when it starts)`);
    }
  } catch (e) {
    return fail(`the folder cannot be checked: ${(e as Error).message}`, name, idText ?? basename(folder));
  }

  const extra = companyManifestReason(manifest, { folder, bundledIds, profileIds: shippedProfileIds() });
  if (extra) return fail(extra, name, idText ?? basename(folder));

  const start = companyStartCommand(manifest.mcp ?? {}, folder);
  if (!start.ok) return fail(start.reason, name, idText);
  const normalized: IntegrationManifest = { ...manifest, mcp: { ...manifest.mcp, command: start.command, args: start.args } };

  const generic = manifestRefusalReason(normalized, loaded);
  if (generic) return fail(generic, name, idText);
  return { ok: true, manifest: normalized, notes };
}

/** Every sub-folder of `dir` that has a manifest.json, or any sub-folder: a folder without one is a refusal too. */
function candidateFolders(dir: string): string[] {
  return readdirSync(dir)
    .filter((n) => !n.startsWith('.'))
    .map((n) => join(dir, n))
    .filter((p) => { try { return statSync(p).isDirectory(); } catch { return false; } })
    .sort();
}

/** Load the company's connectors from `dir`: register what passes, record why the rest does not. */
export function loadCompanyConnectorsFrom(dir: string, opts: { register: boolean; checkFolderWrite: boolean; bundledIds?: ReadonlySet<string> }): CompanyLoadResult {
  const result: CompanyLoadResult = { dir, loaded: [], refused: [], notes: [] };
  const bundledIds = opts.bundledIds ?? new Set(getAllManifests().map((m) => m.id));

  if (!existsSync(dir)) { result.folderReason = `the folder IT named does not exist: ${dir}`; return result; }
  let st;
  try { st = statSync(dir); } catch (e) { result.folderReason = `the folder IT named cannot be read: ${(e as Error).message}`; return result; }
  if (!st.isDirectory()) { result.folderReason = `the path IT named is not a folder: ${dir}`; return result; }

  let folders: string[];
  try { folders = candidateFolders(dir); } catch (e) { result.folderReason = `the folder IT named cannot be read: ${(e as Error).message}`; return result; }

  // The folder itself: it must not be changeable by the gateway's user either, or a connector could be added or swapped.
  if (canCreateIn(dir)) {
    const reason = `this computer's gateway user can add files to the folder "${dir}". The folder must be changeable by IT only.`;
    if (opts.checkFolderWrite) { result.folderReason = reason; return result; }
    result.notes.push(`${reason} (checked as the user running this command; the gateway checks as its own user when it starts)`);
  }

  const loadedSoFar = [...getAllManifests()];
  for (const folder of folders) {
    if (!existsSync(join(folder, 'manifest.json'))) {
      result.refused.push({ id: basename(folder), folder, reason: 'there is no manifest.json in this folder' });
      continue;
    }
    const r = checkCompanyConnector(folder, bundledIds, loadedSoFar, { checkFolderWrite: opts.checkFolderWrite });
    if (!r.ok) { result.refused.push(r.refusal); continue; }
    result.notes.push(...r.notes);
    loadedSoFar.push(r.manifest);
    result.loaded.push(r.manifest.id);
    if (opts.register) registerCompanyManifest(r.manifest);
  }
  return result;
}

/**
 * At start, after the bundled manifests: the company's folder from IT policy, if there is one. Without IT policy
 * (or without the key) there is nothing to load and nothing to show.
 */
export function loadCompanyConnectors(): CompanyLoadResult | null {
  let dir: string | undefined;
  try {
    dir = readPolicy().policy.connectorsDir;
  } catch (e) {
    console.error(`[CompanyConnectors] The policy cannot be read, so no company connectors are loaded: ${(e as Error).message}`);
    return null;
  }
  if (!dir) { lastResult = null; return null; }
  const result = loadCompanyConnectorsFrom(dir, { register: true, checkFolderWrite: true });
  lastResult = result;
  if (result.folderReason) {
    console.error(`[CompanyConnectors] Folder refused (${dir}): ${result.folderReason}`);
  }
  for (const r of result.refused) console.error(`[CompanyConnectors] Refusing ${r.id} (${r.folder}): ${r.reason}`);
  console.error(`[CompanyConnectors] Loaded ${result.loaded.length} company connector(s) from ${dir}${result.loaded.length ? `: ${result.loaded.join(', ')}` : ''}`);
  return result;
}

/**
 * What the AI is told when a company connector was not loaded: the fact and who fixes it, never the technical reason
 * (that is for IT, on the connectors page). Only ids of the plain form are named, so no text from a manifest or a folder
 * name reaches the AI.
 */
export function unavailableCompanyConnectorsNotice(result: CompanyLoadResult | null = lastResult): string | null {
  if (!result) return null;
  const ids = result.refused.map((r) => r.id).filter((id) => /^[a-z][a-z0-9-]{1,39}$/.test(id));
  if (result.folderReason) return "The company's own connectors are not available. The company's IT has to fix that; nothing the person can do here helps.";
  if (ids.length === 0) return null;
  return `${ids.join(', ')} ${ids.length === 1 ? 'is' : 'are'} not available. The company's IT has to fix ${ids.length === 1 ? 'it' : 'them'}; nothing the person can do here helps.`;
}

/** For tests: forget the last load. */
export function _resetCompanyConnectorsForTests(): void { lastResult = null; }
