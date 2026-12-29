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
 *  - `manifestVersion` ("1" when absent) is one this gateway reads (manifestVersionReason);
 *  - the id is the folder's name, is not the id of a bundled connector or a built-in tool group (the shipped one wins);
 *  - only profiles the gateway ships, by full id; no sign-in of its own; no report declaration;
 *  - the start command is a file inside the connector's own folder, or `node` plus a script inside it; no program
 *    environment that changes how a program loads (NODE_OPTIONS, LD_PRELOAD, ...);
 *  - no npm package: the program is the folder's, nothing is downloaded;
 *  - every tool has a description of its own (an empty one counts as a read), and a tool marked read whose name does not start
 *    with a reading word (get, list, find, ...) needs a stated reason.
 *
 * And the program: `ConnectorFingerprints` (IT policy, machine-wide only) records one fingerprint per connector (algorithm v1,
 * program-fingerprint.ts). A connector with no fingerprint, or a different one, is refused, at load and again before every
 * start, restart and respawn. A `node_modules` folder in the connectors folder or above it refuses the folder. A company
 * connector starts with HOME and USERPROFILE set to its own folder, so Node's lookup of `~/.node_modules` and
 * `~/.node_libraries` reads files the fingerprint covers, not the person's.
 *
 * What this does not do: check that the manifest is right (a change marked read under a reading name runs without a ticket),
 * or that the program is honest. The fingerprint detects drift, not an attacker (see connector-fingerprint-texts.ts).
 */
import { isGatewayOwnCredential } from './gateway-own-credentials';
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { lstat, open, readdir, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { IntegrationManifest } from './manifest-loader';
import { getAllManifests, manifestRefusalReason, declaredManifestVersion, manifestVersionReason, registerCompanyManifest } from './manifest-loader';
import { shippedProfileIds } from './profile-loader';
import { powerShellEnv, readPolicy, windowsSystemRoot, writeAttemptRefused, type ConnectorFingerprintsPolicy } from './policy';
import { fingerprintFolder } from './program-fingerprint';
import * as T from './connector-fingerprint-texts';
import { BUILTIN_IDS } from './builtins/ids';
import { bundledPaths } from './bundle-paths';
import { manifestAreas, type GuideManifest } from './guidance';
import { GATEWAY_TOOL_NAMES } from './gateway-tool-names';

export interface CompanyRefusal {
  /** The connector's id (its folder's name when the manifest could not be read). */
  id: string;
  /** The connector's name as its manifest gives it, when it could be read. */
  name?: string;
  folder: string;
  reason: string;
  /** Set only for the one reason the AI is told about: the program's fingerprint differs from IT's recorded value. */
  kind?: 'program-differs';
}

export interface CompanyLoadResult {
  dir: string;
  /** Why the whole folder is refused (every connector in it is then refused), if it is. */
  folderReason?: string;
  loaded: string[];
  /** The `manifestVersion` of each loaded connector, by id (check-manifest prints it). */
  versions?: Record<string, string>;
  /** The program fingerprint of each connector that passed the other checks, by id (check-manifest prints it). */
  fingerprints?: Record<string, string>;
  /** How each of those compares with IT's recorded value (check-manifest prints it). */
  fingerprintStatus?: Record<string, 'matches' | 'differs' | 'not recorded' | 'no policy'>;
  refused: CompanyRefusal[];
  /** Said, not refused: the check ran as a user who may differ from the gateway's. Only for `check-manifest`. */
  notes: string[];
}

/** What the connectors page and the log show when this gateway has a ConnectorsDir. */
let lastResult: CompanyLoadResult | null = null;
export function companyLoadResult(): CompanyLoadResult | null { return lastResult; }

// ─── Reading names ───────────────────────────────────────────────────────────

/** The words a tool's name must START with to be a read without a stated reason. */
export const READING_WORDS = ['get', 'list', 'find', 'search', 'read', 'show', 'count', 'check', 'export'] as const;

/** Words that say something is changed, sent, paid or removed. A read's name may contain none of them, anywhere. */
const CHANGE_WORDS = new Set([
  'add', 'apply', 'approve', 'archive', 'assign', 'book', 'cancel', 'capture', 'change', 'charge', 'clear', 'close', 'commit',
  'complete', 'convert', 'create', 'delete', 'deploy', 'destroy', 'disable', 'drop', 'edit', 'email', 'enable', 'erase', 'execute',
  'forward', 'grant', 'import', 'insert', 'invite', 'issue', 'kill', 'log', 'mark', 'merge', 'modify', 'move', 'notify', 'order',
  'patch', 'pay', 'post', 'publish', 'pull', 'purge', 'push', 'put', 'refund', 'reject', 'release', 'remove', 'rename', 'replace',
  'reply', 'reset', 'restart', 'restore', 'revoke', 'run', 'save', 'send', 'set', 'sign', 'start', 'stop', 'submit', 'sync',
  'terminate', 'toggle', 'transfer', 'trigger', 'unassign', 'update', 'upload', 'upsert', 'void', 'wipe', 'write',
  'buy', 'deactivate', 'exec', 'increment', 'lock', 'mutate', 'overwrite', 'truncate', 'unlink', 'wire',
]);

/** Words that join two steps (`get_and_delete`, `export_to_ftp`): a name with one of them may do more than read. */
const JOINING_WORDS = new Set(['and', 'or', 'then', 'to']);

/** Words of a tool name: `get_invoice`, `getInvoice`, `get-invoice` and `get.invoice` all give get, invoice. */
function wordsOf(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

/** The change word a name contains, if any (`sends` counts as `send`; `check out` is a change too). */
export function changeWordIn(toolName: string): string | undefined {
  const words = wordsOf(toolName);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (CHANGE_WORDS.has(w) || (w.endsWith('s') && CHANGE_WORDS.has(w.slice(0, -1)))) return w;
    if (w === 'check' && (words[i + 1] === 'out' || words[i + 1] === 'in')) return `check ${words[i + 1]}`;
  }
  return undefined;
}

/** The word that joins two steps in a name, if any. */
export function joiningWordIn(toolName: string): string | undefined {
  return wordsOf(toolName).find((w) => JOINING_WORDS.has(w));
}

/**
 * Whether the tool's name may be a read without a stated reason: it starts with a reading word, and no word of it says a
 * change. (`deleteinvoice`, `get2`, `checkout`, `exporter_send` and `sync_all` do not start with a reading word; `get_and_delete`
 * and `find_and_replace` start with one and say a change.)
 */
export function startsWithReadingWord(toolName: string): boolean {
  const words = wordsOf(toolName);
  return words.length > 0 && (READING_WORDS as readonly string[]).includes(words[0]) && changeWordIn(toolName) === undefined && joiningWordIn(toolName) === undefined;
}

// ─── Who owns it, and who can change it ──────────────────────────────────────

/** Windows owners that are IT's: Administrators, SYSTEM, TrustedInstaller (as an SDDL alias or a SID, so every language of Windows). */
const WINDOWS_TRUSTED_OWNERS = new Set([
  'BA', 'SY', 'S-1-5-32-544', 'S-1-5-18',
  'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464',
]);

/** The owner in an SDDL string (`O:BAG:SYD:...`): an alias such as BA, or a SID. Undefined when there is none. */
export function ownerFromSddl(sddl: string): string | undefined {
  const m = /^O:(.*?)(?=G:|D:|S:|$)/.exec(sddl.trim());
  const owner = m?.[1]?.trim();
  return owner ? owner : undefined;
}

/** Whether the owner in this SDDL string is one of IT's. */
export function sddlOwnerIsTrusted(sddl: string): boolean {
  const owner = ownerFromSddl(sddl);
  return owner !== undefined && WINDOWS_TRUSTED_OWNERS.has(owner.toUpperCase());
}

/**
 * Answers, per path, whether its owner is the system's. `paths` are the paths asked about; `tree`, when given, is a folder
 * whose every entry is among them (Windows reads the whole tree in one PowerShell call instead of one call per file). A
 * string is a reason the answer could not be had (the folder is then refused).
 */
export type OwnerCheck = (paths: string[], tree?: string) => Promise<Map<string, boolean> | string> | Map<string, boolean> | string;

/** Run Windows PowerShell on a script that sits in the command line (not stdin): no pipe for the person to feed, nothing from the person's profile. */
function runPowerShell(script: string): Promise<{ ok: true; stdout: string } | { ok: false; reason: string }> {
  return new Promise((resolveRun) => {
    let root: string;
    try { root = windowsSystemRoot(); } catch (e) { resolveRun({ ok: false, reason: (e as Error).message }); return; }
    const exe = `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: powerShellEnv(root, ''),
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill(); resolveRun({ ok: false, reason: 'PowerShell did not answer within 120 seconds' }); }, 120_000);
    child.stdout.on('data', (b) => { stdout += String(b); });
    child.stderr.on('data', (b) => { stderr += String(b).slice(0, 2000); });
    child.on('error', (e) => { clearTimeout(timer); resolveRun({ ok: false, reason: e.message }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun(code === 0 ? { ok: true, stdout } : { ok: false, reason: `PowerShell exit ${code}: ${stderr.trim().slice(0, 300)}` });
    });
  });
}

const psQuote = (p: string): string => `'${p.replace(/'/g, "''")}'`;

/**
 * On Windows: the owner of each path, from the SDDL text of its security descriptor (`Sddl` is a property: no .NET method
 * is called, so it works in Constrained Language mode). The security module is imported by its full path under $PSHOME,
 * and the cmdlet is called by its full name, so nothing in the person's own module folders can stand in for it.
 * Not verified on a managed Windows laptop.
 */
async function windowsOwners(paths: string[], tree?: string): Promise<Map<string, boolean> | string> {
  // Each path comes back as the hex of its UTF-16 code units: PowerShell prints in the console code page, Node reads
  // UTF-8, and a file name such as "preise-für-kunden.txt" would not survive the trip as text. `[int[]][char[]]` and `-f`
  // are plain conversions and operators, allowed in Constrained Language mode.
  const hex = (v: string) => `(([int[]][char[]]${v} | ForEach-Object { '{0:x4}' -f $_ }) -join '')`;
  const explicit = paths.filter((p) => !tree || !(p === tree || p.startsWith(tree + '\\')));
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    "Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1')",
    `foreach ($x in @(${explicit.map(psQuote).join(',')})) { $a = Microsoft.PowerShell.Security\\Get-Acl -LiteralPath $x; $h = ${hex('$x')}; Write-Output (@($a.Sddl, $h) -join '|') }`,
  ];
  if (tree) {
    lines.push(`$a = Microsoft.PowerShell.Security\\Get-Acl -LiteralPath ${psQuote(tree)}; $h = ${hex(psQuote(tree))}; Write-Output (@($a.Sddl, $h) -join '|')`);
    lines.push(`Get-ChildItem -LiteralPath ${psQuote(tree)} -Recurse -Force | ForEach-Object { $a = Microsoft.PowerShell.Security\\Get-Acl -LiteralPath $_.FullName; $h = ${hex('$_.FullName')}; Write-Output (@($a.Sddl, $h) -join '|') }`);
  }
  const r = await runPowerShell(lines.join('\n'));
  if (!r.ok) return `the owner of the files could not be read (${r.reason})`;
  return parseOwnerLines(r.stdout);
}

/** The PowerShell script's output (`<SDDL>|<hex path>` per line) as path -> owner is the system's. */
export function parseOwnerLines(stdout: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const line of stdout.split(/\r?\n/)) {
    const i = line.indexOf('|');
    if (i <= 0) continue;
    const path = pathFromHex(line.slice(i + 1).trim());
    if (path !== undefined) out.set(path, sddlOwnerIsTrusted(line.slice(0, i)));
  }
  return out;
}

/** A path from the hex of its UTF-16 code units (four hex digits each), as the PowerShell script writes it. Undefined if it is not that. */
export function pathFromHex(hexText: string): string | undefined {
  if (hexText === '' || hexText.length % 4 !== 0 || !/^[0-9a-fA-F]+$/.test(hexText)) return undefined;
  const bytes = Buffer.alloc(hexText.length / 2);
  for (let i = 0; i < hexText.length; i += 4) {
    bytes.writeUInt16LE(parseInt(hexText.slice(i, i + 4), 16), i / 2);
  }
  return bytes.toString('utf16le');
}

/** The hex text the script writes for a path (the same conversion, for tests). */
export function hexFromPath(path: string): string {
  let out = '';
  for (let i = 0; i < path.length; i++) out += path.charCodeAt(i).toString(16).padStart(4, '0');
  return out;
}

/** The system's own check: root owns it (macOS, Linux); on Windows Administrators, SYSTEM or TrustedInstaller. */
export const systemOwnerCheck: OwnerCheck = async (paths, tree) => {
  if (process.platform === 'win32') return windowsOwners(paths, tree);
  const out = new Map<string, boolean>();
  for (const p of paths) {
    try { out.set(p, (await lstat(p)).uid === 0); } catch (e) { return `cannot read "${p}": ${(e as Error).message}`; }
  }
  return out;
};

let ownerCheck: OwnerCheck = systemOwnerCheck;
let checkParents = true;
/** Tests only: whether the folders above the connectors folder are checked (a temp folder is the user's own). */
export function _checkParentsForTests(on: boolean): void { checkParents = on; }
/** Tests only: who counts as the system. */
export function _setOwnerCheckForTests(check: OwnerCheck | null): void { ownerCheck = check ?? systemOwnerCheck; }

/** A real attempt to create a file in `dir`, as the user this process runs as. True when it worked (and is removed again), and also when the failure proves nothing about the rights (see writeAttemptRefused: a taken name, a full disk): then the folder is not counted as protected. */
export async function canCreateIn(dir: string): Promise<boolean> {
  const probe = join(dir, `.suveren-write-probe-${randomBytes(6).toString('hex')}`);
  try {
    await writeFile(probe, '', { flag: 'wx' });
  } catch (err) {
    return !writeAttemptRefused(err, dir);
  }
  try { await unlink(probe); } catch { /* a stray empty file: the folder is refused anyway */ }
  return true;
}

/** A real attempt to open the file for writing, without changing it. True when the system allowed it, and also when the failure proves nothing about the rights (see writeAttemptRefused). */
async function canOpenForWrite(path: string): Promise<boolean> {
  try { const h = await open(path, 'r+'); await h.close(); return true; } catch (err) { return !writeAttemptRefused(err, path); }
}

const WALK_LIMIT = 50_000;
const NOT_IT = 'is not owned by the system (root, or on Windows Administrators or SYSTEM), so the person using this computer could have made it';

/** The first link (symbolic link, or a junction on Windows) on the way to `path`, if any. Looked at piece by piece, so short Windows names (RUNNER~1) are no link. */
async function firstLinkOn(path: string): Promise<string | undefined> {
  const full = resolve(path);
  const parts: string[] = [];
  for (let p = full; ; p = dirname(p)) { parts.push(p); if (dirname(p) === p) break; }
  for (const p of parts.reverse()) {
    try { if ((await lstat(p)).isSymbolicLink()) return p; } catch { return undefined; }
  }
  return undefined;
}

/**
 * The reason the folder IT named cannot be trusted, or null. The path must not contain a link (it is its own real path).
 * Every folder from the filesystem root down to it must be owned by the system and not changeable by this user: otherwise
 * the folder could be renamed away and replaced. On Windows "not changeable" is a real attempt to create a file, which is
 * why the documented folder is under C:\Program Files, where standard users cannot create files, and not under C:\ProgramData,
 * where they can.
 */
export async function rootFolderReason(dir: string): Promise<string | null> {
  let real: string;
  try { real = await realpath(dir); } catch (e) { return `the folder cannot be read: ${(e as Error).message}`; }
  const link = await firstLinkOn(dir);
  if (link) return `the path "${dir}" contains a link ("${link}"). Name the folder by its real path`;
  const chain: string[] = [];
  for (let p = real; ; p = dirname(p)) { chain.push(p); if (!checkParents || dirname(p) === p) break; }
  const owners = await ownerCheck(chain);
  if (typeof owners === 'string') return owners;
  for (const p of chain) {
    if (owners.get(p) !== true) return `"${p}" ${NOT_IT}`;
    if (await canCreateIn(p)) return `this computer's gateway user can change the folder "${p}". The folder and every folder above it must be changeable by IT only.`;
  }
  return null;
}

/**
 * Node loads a module a script asks for from `node_modules` folders in every folder above the script. The fingerprint covers
 * the connector's own folder only. So a `node_modules` in the connectors folder itself is refused. One in a folder above it is
 * refused only when it is not the system's (not system-owned, or this user can create files in it): a root-owned
 * /usr/local/lib/node_modules, where a global npm package lives, is IT's and does not stop the folder.
 */
export async function nodeModulesOnPathReason(dir: string): Promise<string | null> {
  const top = resolve(dir);
  for (let p = top; ; p = dirname(p)) {
    const candidate = join(p, 'node_modules');
    let present = true;
    try { await lstat(candidate); } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT' || (e as NodeJS.ErrnoException)?.code === 'ENOTDIR') present = false;
      else return `"${candidate}" cannot be checked: ${(e as Error).message}`;
    }
    if (present) {
      if (p === top) return T.NODE_MODULES_ON_PATH(candidate);
      const owners = await ownerCheck([candidate]);
      if (typeof owners === 'string') return owners;
      if (owners.get(candidate) !== true || await canCreateIn(candidate)) return T.NODE_MODULES_ON_PATH(candidate);
    }
    if (dirname(p) === p) break;
  }
  return null;
}

/**
 * The reason a connector folder cannot be trusted, or null. Walks it without following links: every folder and file is
 * owned by the system, no folder lets this user create a file, no file can be opened for writing, and no link is in it.
 */
export async function folderWritableReason(folder: string): Promise<string | null> {
  let seen = 0;
  const realRoot = await realpath(folder);
  const dirs: string[] = [];
  const files: string[] = [];
  const stack = [folder];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    dirs.push(dir);
    for (const entry of await readdir(dir)) {
      if (++seen > WALK_LIMIT) return `the folder holds more than ${WALK_LIMIT} files, which is too many to check`;
      const path = join(dir, entry);
      const st = await lstat(path);
      if (st.isSymbolicLink()) {
        let target: string;
        try { target = await realpath(path); } catch { return `"${path}" is a link to nothing`; }
        const rel = relative(realRoot, target);
        if (rel.startsWith('..') || isAbsolute(rel)) return `"${path}" is a link that leads out of the folder`;
        continue;
      }
      if (st.isDirectory()) stack.push(path);
      else if (st.isFile()) files.push(path);
    }
  }
  const owners = await ownerCheck([...dirs, ...files], folder);
  if (typeof owners === 'string') return owners;
  for (const d of dirs) {
    if (owners.get(d) !== true) return `"${d}" ${NOT_IT}`;
    if (await canCreateIn(d)) return `this computer's gateway user can change the folder "${d}". The folder must be changeable by IT only.`;
  }
  for (const f of files) {
    if (owners.get(f) !== true) return `"${f}" ${NOT_IT}`;
    if (await canOpenForWrite(f)) return `this computer's gateway user can change the file "${f}". The files must be changeable by IT only.`;
  }
  return null;
}

/**
 * Whether a source folder (profiles, guides, connector locks) the environment names may be used where IT has set a policy: it
 * must pass the same trust check as ConnectorsDir (owned by the system, system-owned parents, not changeable by the gateway's
 * user). Null: it may be used.
 */
export async function trustedSourceFolderReason(dir: string): Promise<string | null> {
  if (!existsSync(dir)) return `the folder "${dir}" does not exist`;
  const root = await rootFolderReason(dir);
  if (root) return root;
  try { return await folderWritableReason(dir); } catch (e) { return `the folder cannot be checked: ${(e as Error).message}`; }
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
  const versionReason = manifestVersionReason(manifest);
  if (versionReason) return versionReason;
  const id = (manifest as { id?: unknown }).id;
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{1,39}$/.test(id)) {
    return `"id" must be 2 to 40 lowercase letters, digits or dashes, starting with a letter (it is ${JSON.stringify(id)})`;
  }
  if (id !== basename(ctx.folder)) {
    return `the id "${id}" must be the name of the connector's folder, which is "${basename(ctx.folder)}"`;
  }
  if (isGatewayOwnCredential(id)) {
    return `the id "${id}" is the name of a credential the gateway keeps for itself. Choose another id`;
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
    return `the tool "${tool}" is marked as read, but its name does not start with a reading word (${READING_WORDS.join(', ')})${changeWordIn(tool) ? ` or says a change ("${changeWordIn(tool)}")` : joiningWordIn(tool) ? ` or joins two steps ("${joiningWordIn(tool)}")` : ''}. A read runs without a ticket and without limits. If it only reads, add "readReason" to its entry saying why; if it changes something, remove "category": "read" and describe the change`;
  }
  return null;
}

/** Environment names a company manifest may not set: they change how a program loads, or what it trusts. */
const FORBIDDEN_ENV = /^(NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|LD_[A-Z_]*|DYLD_[A-Z_]*|HOME|USERPROFILE|PATH|PATHEXT|BASH_ENV|ENV|IFS|SSL_CERT_FILE|SSL_CERT_DIR|PYTHONPATH|PYTHONSTARTUP|PERL5OPT|PERL5LIB|RUBYOPT|RUBYLIB|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|HAP_[A-Z_]*|SUVEREN_[A-Z_]*)$/i;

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
 * Whether a trust refusal is about who can WRITE (it depends on the user who asks: IT, an administrator, may be able to
 * where the gateway's user may not), as against who OWNS it (the same answer for everyone).
 */
export function isWritableReason(reason: string): boolean {
  return /can change the (folder|file)/.test(reason);
}

/**
 * A trust refusal as a note, for check-manifest where it is not applied. It speaks of the user running the command (who
 * may be an administrator), not of the gateway's user, and says which flag it was left out for.
 */
export function trustNote(reason: string, why: '--as-it' | '--manifest-only'): string {
  return `${reason.replace("this computer's gateway user can", 'the user running this command can')} (not applied: ${why})`;
}

/** What was loaded from where, so the folder can be checked again right before each start. */
interface LoadedCompany { folder: string; root: string; manifestSha: string; fingerprint: string }
const loadedCompany = new Map<string, LoadedCompany>();

const sha = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

/**
 * Check one connector folder. On success `manifest` has an absolute start command (what the registry compares with).
 * `loaded` is what is registered already. With `enforceTrust` false (check-manifest, run by whoever is at the keyboard) a
 * folder this user can change or does not own is only noted: the gateway checks as its own user when it starts.
 */
export async function checkCompanyConnector(
  folder: string,
  bundledIds: ReadonlySet<string>,
  loaded: IntegrationManifest[],
  opts: { enforceTrust: boolean; writableIsNote?: boolean; noteWhy?: '--as-it' | '--manifest-only' },
): Promise<{ ok: true; manifest: IntegrationManifest; notes: string[] } | { ok: false; refusal: CompanyRefusal }> {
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
    const untrusted = await folderWritableReason(folder);
    if (untrusted) {
      if (opts.enforceTrust && !(opts.writableIsNote && isWritableReason(untrusted))) return fail(untrusted, name, idText ?? basename(folder));
      notes.push(trustNote(untrusted, opts.noteWhy ?? '--manifest-only'));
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

/** Every sub-folder of `dir`; a link is not a connector folder (it is listed, and refused by the caller). A folder without a manifest.json is a refusal too. */
async function candidateFolders(dir: string): Promise<Array<{ path: string; link: boolean }>> {
  const out: Array<{ path: string; link: boolean }> = [];
  for (const n of (await readdir(dir)).filter((x) => !x.startsWith('.')).sort()) {
    const path = join(dir, n);
    try {
      const st = await lstat(path);
      if (st.isSymbolicLink()) { if ((await stat(path).catch(() => null))?.isDirectory()) out.push({ path, link: true }); }
      else if (st.isDirectory()) out.push({ path, link: false });
    } catch { /* gone */ }
  }
  return out;
}

/** How a made fingerprint compares with what IT recorded. `policy` undefined: IT has not set the key. */
function compareFingerprint(id: string, fingerprint: string, policy: ConnectorFingerprintsPolicy | undefined): 'matches' | 'differs' | 'not recorded' {
  if (!policy || !policy.ok) return 'not recorded';
  const recorded = policy.byId.get(id);
  if (recorded === undefined) return 'not recorded';
  return recorded === fingerprint ? 'matches' : 'differs';
}

/** Load the company's connectors from `dir`: register what passes, record why the rest does not. */
export async function loadCompanyConnectorsFrom(dir: string, opts: {
  register: boolean; enforceTrust: boolean; writableIsNote?: boolean; noteWhy?: '--as-it' | '--manifest-only'; bundledIds?: ReadonlySet<string>;
  /** IT's recorded fingerprints (the policy value). With `enforceFingerprint`, a connector that does not match is refused. */
  fingerprintPolicy?: ConnectorFingerprintsPolicy;
  enforceFingerprint?: boolean;
}): Promise<CompanyLoadResult> {
  const result: CompanyLoadResult = { dir, loaded: [], refused: [], notes: [] };
  const bundledIds = opts.bundledIds ?? new Set(getAllManifests().map((m) => m.id));

  if (!existsSync(dir)) { result.folderReason = `the folder IT named does not exist: ${dir}`; return result; }
  let st;
  try { st = await stat(dir); } catch (e) { result.folderReason = `the folder IT named cannot be read: ${(e as Error).message}`; return result; }
  if (!st.isDirectory()) { result.folderReason = `the path IT named is not a folder: ${dir}`; return result; }

  let folders: Array<{ path: string; link: boolean }>;
  try { folders = await candidateFolders(dir); } catch (e) { result.folderReason = `the folder IT named cannot be read: ${(e as Error).message}`; return result; }

  // The folder itself and everything above it: it must not be changeable, or owned, by the gateway's user, or a connector
  // could be added, swapped, or the whole folder replaced.
  const rootReason = await rootFolderReason(dir);
  if (rootReason) {
    if (opts.enforceTrust && !(opts.writableIsNote && isWritableReason(rootReason))) { result.folderReason = rootReason; return result; }
    result.notes.push(trustNote(rootReason, opts.noteWhy ?? '--manifest-only'));
  }

  // Node's lookup of modules above a script: a node_modules here or above is not covered by any connector's fingerprint.
  if (opts.enforceFingerprint) {
    const nm = await nodeModulesOnPathReason(dir);
    if (nm) { result.folderReason = nm; return result; }
    if (opts.fingerprintPolicy && !opts.fingerprintPolicy.ok) { result.folderReason = T.FINGERPRINT_POLICY_UNUSABLE(opts.fingerprintPolicy.error); return result; }
  }

  const loadedSoFar = [...getAllManifests()];
  for (const { path: folder, link } of folders) {
    if (link) {
      result.refused.push({ id: basename(folder), folder, reason: 'this connector folder is a link. A connector folder must be a real folder inside the connectors folder' });
      continue;
    }
    if (!existsSync(join(folder, 'manifest.json'))) {
      result.refused.push({ id: basename(folder), folder, reason: 'there is no manifest.json in this folder' });
      continue;
    }
    const r = await checkCompanyConnector(folder, bundledIds, loadedSoFar, { enforceTrust: opts.enforceTrust, writableIsNote: opts.writableIsNote, noteWhy: opts.noteWhy });
    if (!r.ok) { result.refused.push(r.refusal); continue; }
    const fp = await fingerprintFolder(folder);
    if (!fp.ok) {
      if (opts.enforceFingerprint) { result.refused.push({ id: r.manifest.id, name: r.manifest.name, folder, reason: T.FINGERPRINT_CANNOT_BE_MADE(fp.reason) }); continue; }
      result.notes.push(`${r.manifest.id}: ${T.FINGERPRINT_CANNOT_BE_MADE(fp.reason)}`);
    } else {
      (result.fingerprints ??= {})[r.manifest.id] = fp.fingerprint;
      const status = opts.fingerprintPolicy ? compareFingerprint(r.manifest.id, fp.fingerprint, opts.fingerprintPolicy) : 'not recorded';
      (result.fingerprintStatus ??= {})[r.manifest.id] = opts.fingerprintPolicy ? status : 'no policy';
      if (opts.enforceFingerprint && status !== 'matches') {
        const reason = status === 'differs' ? T.FINGERPRINT_DIFFERS() : T.NO_FINGERPRINT_RECORDED(r.manifest.id);
        result.refused.push({
          id: r.manifest.id, name: r.manifest.name, folder, reason,
          ...(status === 'differs' ? { kind: 'program-differs' as const } : {}),
        });
        continue;
      }
    }
    result.notes.push(...r.notes);
    loadedSoFar.push(r.manifest);
    result.loaded.push(r.manifest.id);
    (result.versions ??= {})[r.manifest.id] = declaredManifestVersion(r.manifest) as string;
    if (opts.register) {
      registerCompanyManifest(r.manifest);
      loadedCompany.set(r.manifest.id, { folder, root: dir, manifestSha: sha(join(folder, 'manifest.json')), fingerprint: fp.ok ? fp.fingerprint : '' });
    }
  }
  return result;
}

/** Loaded company connectors whose last start was refused, and whether because the program no longer matches what matched at load. */
const startRefused = new Map<string, 'program' | 'other'>();

/**
 * Right before a company connector starts: the full check again, as the gateway's own user. The folder was fine when the
 * gateway started; this says so again now, and that its manifest is still the one that was loaded. Null: it may start.
 * Not a company connector: null.
 */
export async function companyStartRefusal(id: string): Promise<string | null> {
  const known = loadedCompany.get(id);
  if (!known) return null;
  const refuse = (why: string, kind: 'program' | 'other' = 'other'): string => { startRefused.set(id, kind); return why; };
  try {
    const root = await rootFolderReason(known.root);
    if (root) return refuse(`${id} was not started: ${root}`);
    const folder = await folderWritableReason(known.folder);
    if (folder) return refuse(`${id} was not started: ${folder}`);
    if (sha(join(known.folder, 'manifest.json')) !== known.manifestSha) {
      return refuse(`${id} was not started: its manifest.json changed since the gateway started. Restart the gateway after IT has checked it`);
    }
    const nm = await nodeModulesOnPathReason(known.root);
    if (nm) return refuse(`${id} was not started: ${nm}`);
    // The program: the folder as it is now must give the fingerprint that matched IT's recorded value at load.
    const now = await fingerprintFolder(known.folder);
    if (!now.ok) return refuse(`${id} was not started: ${T.FINGERPRINT_CANNOT_BE_MADE(now.reason)}`);
    if (now.fingerprint !== known.fingerprint) return refuse(T.PROGRAM_CHANGED_SINCE_START(id), 'program');
  } catch (e) {
    return refuse(`${id} was not started: its folder cannot be checked (${(e as Error).message})`);
  }
  startRefused.delete(id);
  return null;
}

/**
 * At start, after the bundled manifests: the company's folder from IT policy, if there is one. Without IT policy
 * (or without the key) there is nothing to load and nothing to show.
 */
export async function loadCompanyConnectors(): Promise<CompanyLoadResult | null> {
  let dir: string | undefined;
  try {
    dir = readPolicy().policy.connectorsDir;
  } catch (e) {
    console.error(`[CompanyConnectors] The policy cannot be read, so no company connectors are loaded: ${(e as Error).message}`);
    return null;
  }
  if (!dir) { lastResult = null; return null; }
  const fingerprintPolicy = readPolicy().policy.connectorFingerprints ?? { ok: true as const, byId: new Map<string, string>() };
  const result = await loadCompanyConnectorsFrom(dir, { register: true, enforceTrust: true, fingerprintPolicy, enforceFingerprint: true });
  lastResult = result;
  if (result.folderReason) {
    console.error(`[CompanyConnectors] Folder refused (${dir}): ${result.folderReason}`);
  }
  for (const r of result.refused) console.error(`[CompanyConnectors] Refusing ${r.id} (${r.folder}): ${r.reason}`);
  const unnamed = unnamedRefusalCount(result);
  if (unnamed > 0) console.error(`[CompanyConnectors] ${unnamed} refused folder(s) are not named to the AI (the folder's name is not a plain connector id, or is the id of a connector that exists)`);
  console.error(`[CompanyConnectors] Loaded ${result.loaded.length} company connector(s) from ${dir}${result.loaded.length ? `: ${result.loaded.join(', ')}` : ''}`);
  return result;
}

/** The form of a connector id (a folder's name) that may be named to the AI: single dashes between letters and digits, 2 to 40 characters. */
const PLAIN_ID = /^(?=.{2,40}$)[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** Counted, not named: refused folders whose name may not be named to the AI (see refusedByFolderName). */
export function unnamedRefusalCount(result: CompanyLoadResult | null = lastResult): number {
  return (result?.refused.length ?? 0) - refusedByFolderName(result).size;
}

/**
 * Names a refused folder may never carry in AI text (lowercase), built from what this gateway has loaded: the gateway's own
 * tool names, built-in tool groups, every connector id (shipped and loaded company) and every id a manifest replaces, every
 * area and profile name (the shipped profiles and each loaded manifest's areas, per-tool overrides included).
 */
function reservedNames(): Set<string> {
  const short = (p: string) => p.replace(/@.*$/, '').split('/').pop() ?? p;
  const names = new Set<string>([...GATEWAY_TOOL_NAMES, ...BUILTIN_IDS, ...loadedCompany.keys(), ...shippedProfileIds().map(short)]);
  for (const m of getAllManifests()) {
    names.add(m.id);
    for (const r of m.replaces ?? []) names.add(r.id);
    for (const a of manifestAreas(m as unknown as GuideManifest)) names.add(short(a));
  }
  return new Set([...names].map((n) => n.toLowerCase()));
}

/**
 * The refused connectors the AI may be told about, by the FOLDER's name. A refusal's `id` can come from the unapproved
 * manifest, so it is never used here. A folder is left out (not named at all) when its name is not of the plain form, or is
 * a name this gateway uses (reservedNames): a refusal
 * must never speak for a connector that exists.
 */
function refusedByFolderName(result: CompanyLoadResult | null): Map<string, CompanyRefusal> {
  const out = new Map<string, CompanyRefusal>();
  const taken = reservedNames();
  for (const r of result?.refused ?? []) {
    const name = basename(r.folder);
    if (PLAIN_ID.test(name) && !taken.has(name.toLowerCase()) && !out.has(name)) out.set(name, r);
  }
  return out;
}

/**
 * What the AI is told when a company connector was not loaded: the fact and who fixes it, never the technical reason
 * (that is for IT, on the connectors page). Only ids of the plain form are named, so no text from a manifest or a folder
 * name reaches the AI.
 */
export function unavailableCompanyConnectorsNotice(
  result: CompanyLoadResult | null = lastResult,
  policyFileIgnoredKeys: readonly string[] | undefined = readPolicy().policyFileIgnoredKeys,
): string | null {
  // The whole folder or IT's settings cannot be used (IT's policy file was not trusted and named the connectors folder, so no
  // company connector was even looked for; or the folder is refused as a whole): no connector is named, never a path or a reason.
  if (companyFoldersSwitchedOff(result, policyFileIgnoredKeys)) return T.AI_ALL_SWITCHED_OFF;
  if (!result) return null;
  const lines = [...refusedByFolderName(result).keys()].map((id) => companyConnectorUnavailableText(id, undefined, result)!);
  return lines.length === 0 ? null : lines.join('\n');
}

/** True when no company connector can be used at all: IT's policy file is untrusted, or the connectors folder is refused as a whole. */
export function companyFoldersSwitchedOff(
  result: CompanyLoadResult | null = lastResult,
  policyFileIgnoredKeys: readonly string[] | undefined = readPolicy().policyFileIgnoredKeys,
): boolean {
  if (!result) return !!policyFileIgnoredKeys?.includes('ConnectorsDir');
  return !!result.folderReason;
}

// ─── What the AI is told about a company connector that cannot be used ───────

/** A connector's display name for the AI: one line, no control characters, at most 60 characters. */
function displayNameForAi(name: string | undefined, id: string): string {
  const clean = (name ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return clean || id;
}

/** What the integration manager knows about a connector (optional calls: test doubles predate them). */
export interface RunningFacts {
  isRunning?: (id: string) => boolean;
  isRegistered?: (id: string) => boolean | undefined;
  modeBlock?: (id: string) => unknown;
}

/**
 * The AI-visible state of one company connector, or null when there is nothing to tell (running; not a company connector;
 * never switched on by the person; or refused for a reason that has no approved sentence yet).
 *  - refused at load because its program differs from IT's recorded value, or refused at a start for the same reason:
 *    "switched off by the company's IT";
 *  - loaded, switched on by the person (registered), and not running now (crashed, restarting, stopped): "not running".
 */
export function companyConnectorUnavailableText(id: string, im?: RunningFacts, result: CompanyLoadResult | null = lastResult): string | null {
  // A refused connector's manifest is unapproved: nothing from it reaches the AI, not its name and not its areas. It is
  // named by its id (the folder's name), and only when that is of the plain form.
  const known = loadedCompany.get(id);
  if (!known) {
    const refused = refusedByFolderName(result).get(id);
    return !refused ? null : refused.kind === 'program-differs' ? T.AI_SWITCHED_OFF_BY_IT(id) : T.AI_SWITCHED_OFF_ANY(id);
  }
  if (im?.isRunning?.(id)) return null;
  const name = displayNameForAi(getManifestName(id), id);
  const why = startRefused.get(id);
  if (why === 'program') return T.AI_SWITCHED_OFF_BY_IT(name);
  if (why === 'other') return T.AI_SWITCHED_OFF_ANY(id);
  if (im?.modeBlock?.(id)) return null;
  if (im?.isRegistered?.(id) !== true) return null;
  return T.AI_NOT_RUNNING(name);
}

function getManifestName(id: string): string | undefined {
  return getAllManifests().find((m) => m.id === id)?.name;
}

/** The company connector a tool name belongs to (`<id>__<tool>`), if its id is a company connector this gateway knows of. */
export function companyConnectorOfTool(toolName: string, result: CompanyLoadResult | null = lastResult): string | null {
  const at = toolName.indexOf('__');
  if (at < 1) return null;
  const id = toolName.slice(0, at);
  return loadedCompany.has(id) || refusedByFolderName(result).has(id) ? id : null;
}

/** The text a call to a tool of an unavailable company connector gets, or null (then the call is answered as before). */
export function unavailableToolCallText(toolName: string, im?: RunningFacts): string | null {
  const id = companyConnectorOfTool(toolName);
  return id ? companyConnectorUnavailableText(id, im) : null;
}

/**
 * Every LOADED company connector that serves an area (its manifest passed IT's check), with the AI-visible text of those that
 * cannot be used. A refused connector is never here: its manifest decides nothing (see refusedConnectorText).
 */
export function companyConnectorsServing(
  matches: (area: string) => boolean,
  im?: RunningFacts,
  result: CompanyLoadResult | null = lastResult,
): { ids: Set<string>; unavailable: Array<{ id: string; text: string; loaded: boolean }> } {
  const ids = new Set<string>();
  const unavailable: Array<{ id: string; text: string; loaded: boolean }> = [];
  for (const m of getAllManifests()) {
    if (!loadedCompany.has(m.id)) continue;
    if (!manifestAreas(m as unknown as GuideManifest).some(matches)) continue;
    ids.add(m.id);
    const text = companyConnectorUnavailableText(m.id, im, result);
    if (text) unavailable.push({ id: m.id, text, loaded: true });
  }
  return { ids, unavailable };
}

/** What the AI is told when it asks for a refused connector by its own id (the folder's name); null for any other domain. */
export function refusedConnectorText(domain: string, result: CompanyLoadResult | null = lastResult): string | null {
  const d = domain.toLowerCase();
  for (const id of refusedByFolderName(result).keys()) if (id.toLowerCase() === d) return companyConnectorUnavailableText(id, undefined, result);
  return null;
}

/** Source folders the environment may name when the MCP server is started on its own. Under IT policy each must pass the trust check. */
const SOURCE_ENV = ['SUVEREN_PROFILES_DIR', 'SUVEREN_CONNECTOR_LOCK_DIR', 'SUVEREN_BUILTIN_GUIDES_DIR', 'SUVEREN_GUIDES_DIR'] as const;

/** The install's own folder for a source-folder variable, if this is an installed gateway. */
function bundledFor(name: (typeof SOURCE_ENV)[number], here?: string): string | undefined {
  const b = bundledPaths(here);
  if (!b) return undefined;
  return { SUVEREN_PROFILES_DIR: b.profiles, SUVEREN_CONNECTOR_LOCK_DIR: b.connectorLocks, SUVEREN_BUILTIN_GUIDES_DIR: b.guides, SUVEREN_GUIDES_DIR: undefined }[name];
}

function sameFolder(a: string, b: string | undefined): boolean {
  if (!b) return false;
  try { return realpathSync(a) === realpathSync(b); } catch { return resolve(a) === resolve(b); }
}

/**
 * Where IT has set a policy: remove each source folder the environment names unless it passes the trust check (owned by
 * the system, system-owned parents, not changeable by the gateway's user), and say so. Without a policy nothing changes.
 * (bundle/server.js already removes these names under policy; this is for a MCP server started on its own.)
 */
export async function dropUntrustedSourceEnv(env: NodeJS.ProcessEnv = process.env, here?: string): Promise<string[]> {
  let underPolicy: boolean;
  try { underPolicy = readPolicy().locked.size > 0; } catch { underPolicy = true; }
  const dropped: string[] = [];
  if (!underPolicy) return dropped;
  for (const name of SOURCE_ENV) {
    const value = env[name];
    if (value === undefined || value === '') continue;
    // The install's own folder is always used, whoever owns it (a per-user install is the person's): it needs no say from the environment.
    if (sameFolder(resolve(value), bundledFor(name, here))) continue;
    const reason = await trustedSourceFolderReason(resolve(value));
    if (reason) {
      delete env[name];
      dropped.push(name);
      console.error(`[Suveren MCP] IT has set a policy, so ${name} (${value}) is ignored: ${reason}`);
    }
  }
  return dropped;
}

/** The folder a company connector's program runs with as HOME / USERPROFILE, or undefined when it is not a company connector. */
export function companyHomeFor(id: string): string | undefined {
  return loadedCompany.get(id)?.folder;
}

/** For tests: forget the last load. */
export function _resetCompanyConnectorsForTests(): void { lastResult = null; loadedCompany.clear(); startRefused.clear(); }
