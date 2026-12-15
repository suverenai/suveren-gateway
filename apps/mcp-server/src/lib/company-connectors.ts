/**
 * Company connectors: a company's own system, put by its IT into one folder that only IT can change.
 *
 * `ConnectorsDir` exists only as IT policy, and only from the system's own policy places (policy.ts). It names a folder with
 * one sub-folder per connector: `<ConnectorsDir>/acme-erp/manifest.json` plus the connector's program. The gateway loads
 * these manifests on top of the bundled ones and treats them like the shipped connectors: the same limits, the same tickets,
 * the same approvals.
 *
 * Every manifest passes every check a shipped one passes (`manifestRefusalReason`), then these:
 *  - the folder, every folder above it, every connector folder and every file is owned by the system (root, or on Windows
 *    Administrators, SYSTEM or TrustedInstaller), and the gateway's own user cannot change any of it (real attempts to create
 *    and to open for writing). The same full check runs again right before each connector starts;
 *  - the id is the folder's name, is not the id of a bundled connector or a built-in tool group (the shipped one wins);
 *  - only profiles the gateway ships, by full id; no sign-in of its own; no report declaration;
 *  - the start command is a file inside the connector's own folder, or `node` plus a script inside it; no program
 *    environment that changes how a program loads (NODE_OPTIONS, LD_PRELOAD, ...);
 *  - no npm package: the program is the folder's, nothing is downloaded;
 *  - every tool has a description of its own (an empty one counts as a read), and a tool marked read whose name does not start
 *    with a reading word (get, list, find, ...) needs a stated reason.
 *
 * What this does not do: check that the manifest is right (a change marked read under a reading name runs without a ticket),
 * that the program is honest, or that it is still the one IT installed.
 */
import { accessSync, closeSync, constants, existsSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { IntegrationManifest } from './manifest-loader';
import { getAllManifests, manifestRefusalReason, registerCompanyManifest } from './manifest-loader';
import { shippedProfileIds } from './profile-loader';
import { readPolicy, windowsSystemRoot } from './policy';
import { BUILTIN_IDS } from './builtins/ids';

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

// ─── Reading names ───────────────────────────────────────────────────────────

/** The words a tool's name may start with to be a read without a stated reason. Everything else marked read needs one. */
export const READING_WORDS = ['get', 'list', 'find', 'search', 'read', 'show', 'count', 'check', 'export'] as const;

/** Words of a tool name: `get_invoice`, `getInvoice` and `get-invoice` all give get, invoice. */
function wordsOf(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

/** Whether the tool's name starts with a reading word (`deleteinvoice` and `get2` do not: the word must stand alone). */
export function startsWithReadingWord(toolName: string): boolean {
  const first = wordsOf(toolName)[0];
  return first !== undefined && (READING_WORDS as readonly string[]).includes(first);
}

// ─── Who owns it, and who can change it ──────────────────────────────────────

/** Windows owners that are IT's: Administrators, SYSTEM, TrustedInstaller (by SID, so every language of Windows). */
const WINDOWS_TRUSTED_SIDS = new Set([
  'S-1-5-32-544',
  'S-1-5-18',
  'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464',
]);

/** Answers, per path, whether its owner is the system's. A string is a reason the answer could not be had (the folder is then refused). */
export type OwnerCheck = (paths: string[]) => Map<string, boolean> | string;

/** On Windows, one PowerShell call for all paths. Not verified on a managed Windows laptop. */
function windowsOwners(paths: string[]): Map<string, boolean> | string {
  let exe: string;
  try { exe = `${windowsSystemRoot()}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`; } catch (e) { return (e as Error).message; }
  const script = "$ErrorActionPreference='Stop'; $p = [Console]::In.ReadToEnd() | ConvertFrom-Json; foreach ($x in $p) { $o = (Get-Acl -LiteralPath $x).GetOwner([System.Security.Principal.SecurityIdentifier]).Value; Write-Output ($o + [char]9 + $x) }";
  const r = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: JSON.stringify(paths), encoding: 'utf8', windowsHide: true, timeout: 120_000, maxBuffer: 256 * 1024 * 1024,
    env: { SystemRoot: windowsSystemRoot() },
  });
  if (r.error || r.status !== 0) return `the owner of the files could not be read (${r.error?.message ?? r.stderr?.trim() ?? `exit ${r.status}`})`;
  const out = new Map<string, boolean>();
  for (const line of r.stdout.split(/\r?\n/)) {
    const i = line.indexOf('\t');
    if (i > 0) out.set(line.slice(i + 1), WINDOWS_TRUSTED_SIDS.has(line.slice(0, i).trim()));
  }
  return out;
}

/** The system's own check: root owns it (macOS, Linux); on Windows Administrators, SYSTEM or TrustedInstaller. */
export const systemOwnerCheck: OwnerCheck = (paths) => {
  if (process.platform === 'win32') return windowsOwners(paths);
  const out = new Map<string, boolean>();
  for (const p of paths) {
    try { out.set(p, lstatSync(p).uid === 0); } catch (e) { return `cannot read "${p}": ${(e as Error).message}`; }
  }
  return out;
};

let ownerCheck: OwnerCheck = systemOwnerCheck;
let checkParents = true;
/** Tests only: whether the folders above the connectors folder are checked (a temp folder is the user's own). */
export function _checkParentsForTests(on: boolean): void { checkParents = on; }
/** Tests only: who counts as the system. */
export function _setOwnerCheckForTests(check: OwnerCheck | null): void { ownerCheck = check ?? systemOwnerCheck; }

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

/** A real attempt to open the file for writing, without changing it. True when the system allowed it. */
function canOpenForWrite(path: string): boolean {
  try { closeSync(openSync(path, 'r+')); return true; } catch { return false; }
}

const WALK_LIMIT = 50_000;
const NOT_IT = 'is not owned by the system (root, or on Windows Administrators or SYSTEM), so the person using this computer could have made it';

/**
 * The reason the folder IT named cannot be trusted, or null. Every folder from the filesystem root down to it must be
 * owned by the system and not changeable by this user: otherwise the folder could be renamed away and replaced.
 */
export function rootFolderReason(dir: string): string | null {
  let real: string;
  try { real = realpathSync(dir); } catch (e) { return `the folder cannot be read: ${(e as Error).message}`; }
  const chain: string[] = [];
  for (let p = real; ; p = dirname(p)) { chain.push(p); if (!checkParents || dirname(p) === p) break; }
  const owners = ownerCheck(chain);
  if (typeof owners === 'string') return owners;
  for (const p of chain) {
    if (owners.get(p) !== true) return `"${p}" ${NOT_IT}`;
    if (canCreateIn(p)) return `this computer's gateway user can change the folder "${p}". The folder and every folder above it must be changeable by IT only.`;
  }
  return null;
}

/**
 * The reason a connector folder cannot be trusted, or null. Walks it without following links: every folder and file is
 * owned by the system, no folder lets this user create a file, no file can be opened for writing, and no link leads out.
 */
export function folderWritableReason(folder: string): string | null {
  let seen = 0;
  const realRoot = realpathSync(folder);
  const dirs: string[] = [];
  const files: string[] = [];
  const stack = [folder];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    dirs.push(dir);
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
      else if (st.isFile()) files.push(path);
    }
  }
  const owners = ownerCheck([...dirs, ...files]);
  if (typeof owners === 'string') return owners;
  for (const d of dirs) {
    if (owners.get(d) !== true) return `"${d}" ${NOT_IT}`;
    if (canCreateIn(d)) return `this computer's gateway user can change the folder "${d}". The folder must be changeable by IT only.`;
  }
  for (const f of files) {
    if (owners.get(f) !== true) return `"${f}" ${NOT_IT}`;
    if (canOpenForWrite(f)) return `this computer's gateway user can change the file "${f}". The files must be changeable by IT only.`;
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
  if (ctx.bundledIds.has(id) || BUILTIN_IDS.includes(id)) {
    return `the id "${id}" is already used by a connector or tool group Suveren ships. Choose another id`;
  }
  if (manifest.npmPackage !== undefined || manifest.npmVersion !== undefined) {
    return '"npmPackage" is not allowed in a company connector: its program is a file in this folder, and nothing is downloaded';
  }
  if (manifest.personalDefault) return '"personalDefault" is not allowed in a company connector: a person switches it on themself';
  if (manifest.replaces && manifest.replaces.length > 0) return '"replaces" is not allowed in a company connector';
  if (manifest.oauth !== null && manifest.oauth !== undefined) {
    return '"oauth" is not allowed in a company connector in this version: a sign-in of its own, or one shared with a shipped connector, is not possible. Use "credentials"';
  }
  if ((manifest as { report?: unknown }).report !== undefined) {
    return '"report" is not allowed in a company connector in this version';
  }
  if (manifest.mcp?.passEnv && manifest.mcp.passEnv.length > 0) {
    return '"mcp.passEnv" is not allowed in a company connector. Put what the program needs under "credentials" so the person enters it';
  }
  const envNames = [...Object.keys(manifest.mcp?.env ?? {}), ...Object.keys(manifest.credentials?.envMapping ?? {})];
  const badEnv = envNames.find((n) => FORBIDDEN_ENV.test(n));
  if (badEnv) {
    return `the environment variable "${badEnv}" is not allowed in a company connector: it changes how a program is loaded or where it looks`;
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
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return `the tool "${tool}" has an empty entry. The gateway treats an empty entry as a read, which runs without a ticket and without limits. Describe the tool: "category": "read" if it only reads, otherwise what it changes`;
    }
    const e = entry as { category?: unknown; readReason?: unknown };
    if (e.category !== 'read') continue;
    if (startsWithReadingWord(tool)) continue;
    if (typeof e.readReason === 'string' && e.readReason.trim() !== '') continue;
    return `the tool "${tool}" is marked as read, but its name does not start with a reading word (${READING_WORDS.join(', ')}). A read runs without a ticket and without limits. If it only reads, add "readReason" to its entry saying why; if it changes something, remove "category": "read" and describe the change`;
  }
  return null;
}

/** Environment names a company manifest may not set: they change how a program loads, or what it trusts. */
const FORBIDDEN_ENV = /^(NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|LD_[A-Z_]*|DYLD_[A-Z_]*|PATH|PATHEXT|BASH_ENV|ENV|IFS|SSL_CERT_FILE|SSL_CERT_DIR|PYTHONPATH|PYTHONSTARTUP|PERL5OPT|PERL5LIB|RUBYOPT|RUBYLIB|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|HAP_[A-Z_]*|SUVEREN_[A-Z_]*)$/i;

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

/** What was loaded from where, so the folder can be checked again right before each start. */
interface LoadedCompany { folder: string; root: string; manifestSha: string }
const loadedCompany = new Map<string, LoadedCompany>();

const sha = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

/**
 * Check one connector folder. On success `manifest` has an absolute start command (what the registry compares with).
 * `loaded` is what is registered already. With `enforceTrust` false (check-manifest, run by whoever is at the keyboard) a
 * folder this user can change or does not own is only noted: the gateway checks as its own user when it starts.
 */
export function checkCompanyConnector(
  folder: string,
  bundledIds: ReadonlySet<string>,
  loaded: IntegrationManifest[],
  opts: { enforceTrust: boolean },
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
    const untrusted = folderWritableReason(folder);
    if (untrusted) {
      if (opts.enforceTrust) return fail(untrusted, name, idText ?? basename(folder));
      notes.push(`${untrusted} (checked as the user running this command; the gateway checks as its own user when it starts)`);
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

/** Every sub-folder of `dir`: a folder without a manifest.json is a refusal too. */
function candidateFolders(dir: string): string[] {
  return readdirSync(dir)
    .filter((n) => !n.startsWith('.'))
    .map((n) => join(dir, n))
    .filter((p) => { try { return statSync(p).isDirectory(); } catch { return false; } })
    .sort();
}

/** Load the company's connectors from `dir`: register what passes, record why the rest does not. */
export function loadCompanyConnectorsFrom(dir: string, opts: { register: boolean; enforceTrust: boolean; bundledIds?: ReadonlySet<string> }): CompanyLoadResult {
  const result: CompanyLoadResult = { dir, loaded: [], refused: [], notes: [] };
  const bundledIds = opts.bundledIds ?? new Set(getAllManifests().map((m) => m.id));

  if (!existsSync(dir)) { result.folderReason = `the folder IT named does not exist: ${dir}`; return result; }
  let st;
  try { st = statSync(dir); } catch (e) { result.folderReason = `the folder IT named cannot be read: ${(e as Error).message}`; return result; }
  if (!st.isDirectory()) { result.folderReason = `the path IT named is not a folder: ${dir}`; return result; }

  let folders: string[];
  try { folders = candidateFolders(dir); } catch (e) { result.folderReason = `the folder IT named cannot be read: ${(e as Error).message}`; return result; }

  // The folder itself and everything above it: it must not be changeable, or owned, by the gateway's user, or a connector
  // could be added, swapped, or the whole folder replaced.
  const rootReason = rootFolderReason(dir);
  if (rootReason) {
    if (opts.enforceTrust) { result.folderReason = rootReason; return result; }
    result.notes.push(`${rootReason} (checked as the user running this command; the gateway checks as its own user when it starts)`);
  }

  const loadedSoFar = [...getAllManifests()];
  for (const folder of folders) {
    if (!existsSync(join(folder, 'manifest.json'))) {
      result.refused.push({ id: basename(folder), folder, reason: 'there is no manifest.json in this folder' });
      continue;
    }
    const r = checkCompanyConnector(folder, bundledIds, loadedSoFar, { enforceTrust: opts.enforceTrust });
    if (!r.ok) { result.refused.push(r.refusal); continue; }
    result.notes.push(...r.notes);
    loadedSoFar.push(r.manifest);
    result.loaded.push(r.manifest.id);
    if (opts.register) {
      registerCompanyManifest(r.manifest);
      loadedCompany.set(r.manifest.id, { folder, root: dir, manifestSha: sha(join(folder, 'manifest.json')) });
    }
  }
  return result;
}

/**
 * Right before a company connector starts: the full check again, as the gateway's own user. The folder was fine when the
 * gateway started; this says so again now, and that its manifest is still the one that was loaded. Null: it may start.
 * Not a company connector: null.
 */
export function companyStartRefusal(id: string): string | null {
  const known = loadedCompany.get(id);
  if (!known) return null;
  try {
    const root = rootFolderReason(known.root);
    if (root) return `${id} was not started: ${root}`;
    const folder = folderWritableReason(known.folder);
    if (folder) return `${id} was not started: ${folder}`;
    if (sha(join(known.folder, 'manifest.json')) !== known.manifestSha) {
      return `${id} was not started: its manifest.json changed since the gateway started. Restart the gateway after IT has checked it`;
    }
  } catch (e) {
    return `${id} was not started: its folder cannot be checked (${(e as Error).message})`;
  }
  return null;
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
  const result = loadCompanyConnectorsFrom(dir, { register: true, enforceTrust: true });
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
export function _resetCompanyConnectorsForTests(): void { lastResult = null; loadedCompany.clear(); }
