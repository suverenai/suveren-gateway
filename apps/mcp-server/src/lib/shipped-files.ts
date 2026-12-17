/**
 * The file check for the connectors this gateway ships: before a shipped connector starts, every file of it and of the
 * packages it loads is compared with the list that ships with the gateway (content/connector-locks/connector-files.json,
 * written by scripts/connector-locks.mjs from the lock's own tarballs).
 *
 * It detects drift (a file edited, added or removed in the installed tree), not an attacker who can also change the list.
 * Also refused: a link anywhere on the way to a package (Node would load a package's dependencies from beside the link's
 * target), an entry in `node_modules` or `.bin` that the lock does not explain (a planted `node` or `supports-color`), and a
 * `node_modules` folder above the tree or in the home folders Node looks in. The command that is checked is the file that is
 * started: callers get its absolute path and spawn that, never a name looked up on a search path.
 *
 * Not covered: the contents of the `.bin` shims on Windows (cmd files npm writes at install), the files npm keeps in node_modules itself
 * (`.package-lock.json`, which `installedDiffersFromLock` compares), and the node program that runs the script.
 *
 * BEFORE ENFORCEMENT (open): a `.node_modules` or `.node_libraries` folder in the person's home makes the check refuse. Giving
 * shipped connectors another HOME, as company connectors get, is not an option as it stands: connectors read the real home for
 * paths people type with a leading "~" (the ERP connector's settings). Decide first: keep the refusal, only log it, or
 * give the connector its own HOME and a real path for "~".
 *
 * ALSO OPEN BEFORE ENFORCEMENT (found by review; each makes the check refuse a normal install or miss a case):
 *  - a link in the path ABOVE the tree (for example `integrations/trees` itself) is not followed: the search for node_modules
 *    folders above the tree must start from the real path of the tree;
 *  - `<integrations>/node_modules` is accepted as "the flat install of an earlier gateway" at every start, although it is
 *    removed only once at start: after that clean-up has run in this process it must count like any other folder above;
 *  - in the Docker image the gateway's own packages sit in `/app/node_modules`, above `/app/integrations`, so every shipped
 *    connector would be refused there (a `~/node_modules` from a stray install does the same): decide what counts above the tree;
 *  - the Windows installer removes `.d.ts`, `.map` and `.md` files and other platforms' binaries after install, which the list
 *    names: the installer needs its own list made after that, or the check must accept exactly those;
 *  - on the report export path only the bin name is passed, so a package without a shim has no command to refuse; and the
 *    start path checks before the command is replaced by the manifest's own;
 *  - only the connector's own dependency closure is hashed: other top-level packages of the lock are accepted by name;
 *  - a package the person pinned to another version than the lock is reported (see the version rule below): decide what is
 *    allowed for connectors the manifest pins differently;
 *  - the check has to run with enforcement forced on on npm (macOS, Linux), Docker and the Windows installer as CI jobs.
 *
 * ENFORCEMENT IS OFF. The check has to run on clean npm, Docker and Windows-installer trees before it may refuse anything (an
 * unexpected file would stop a shipped connector for every customer; it has run on one macOS npm install only). Until then a
 * difference is only logged as "[ShippedFiles] report-only: would refuse ...", and the connector starts exactly as before
 * (same command, same lookup). The one switch is `ENFORCE_SHIPPED_FILE_CHECK` below.
 */
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, dirname, join, relative, isAbsolute, resolve, sep } from 'node:path';
import { connectorLockDir } from './connector-install';
import * as T from './connector-fingerprint-texts';

/** Internal switch. false: a difference is logged and nothing is refused. Flip only after the check is proven on clean installs. */
export const ENFORCE_SHIPPED_FILE_CHECK = false;

/** Files the operating system adds to a folder that are never loaded as code. */
const SYSTEM_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
/** The most bytes one check reads (every check hashes the whole closure). */
const BYTES_LIMIT = 2 * 1024 * 2 ** 20;

export const FILE_LIST_NAME = 'connector-files.json';
const SUPPORTED_FORMAT = 1;

export interface ShippedFileList {
  formatVersion: number;
  algorithm: string;
  packages: Record<string, { version: string; integrity?: string; files: Record<string, string> }>;
}

interface LockEntry {
  version?: string;
  optional?: boolean;
  peer?: boolean;
  bin?: string | Record<string, string>;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}
interface LockFile { packages?: Record<string, LockEntry> }

function readJson<T>(path: string): T { return JSON.parse(readFileSync(path, 'utf8')) as T; }

/** The shipped list, or why it cannot be used (missing, unreadable, a format this gateway does not know). */
export function loadShippedList(lockDir: string = connectorLockDir()): { ok: true; list: ShippedFileList } | { ok: false; reason: string } {
  const path = join(lockDir, FILE_LIST_NAME);
  if (!existsSync(path)) return { ok: false, reason: `no file list ships with this gateway (looked for ${path})` };
  let list: ShippedFileList;
  try { list = readJson<ShippedFileList>(path); } catch { return { ok: false, reason: 'the shipped file list cannot be read' }; }
  if (list?.formatVersion !== SUPPORTED_FORMAT || list.algorithm !== 'sha256' || typeof list.packages !== 'object' || list.packages === null) {
    return { ok: false, reason: `the shipped file list has a format this gateway does not read (formatVersion ${String(list?.formatVersion)})` };
  }
  return { ok: true, list };
}

/** The lock keys of a package and everything it loads, resolved the way Node resolves a name from the package's folder. */
export function dependencyClosure(lock: LockFile, rootKey: string): string[] {
  const packages = lock.packages ?? {};
  const out = new Set<string>();
  const resolveDep = (from: string, name: string): string | undefined => {
    let base = from;
    for (;;) {
      const candidate = `${base === '' ? '' : `${base}/`}node_modules/${name}`;
      if (packages[candidate]) return candidate;
      if (base === '') return undefined;
      const i = base.lastIndexOf('/node_modules/');
      base = i < 0 ? '' : base.slice(0, i);
    }
  };
  const visit = (key: string): void => {
    if (out.has(key)) return;
    out.add(key);
    const e = packages[key];
    if (!e) return;
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies'] as const) {
      for (const name of Object.keys(e[field] ?? {})) {
        const dep = resolveDep(key, name);
        if (dep) visit(dep);
      }
    }
  };
  visit(rootKey);
  return [...out].sort();
}

function hashFile(path: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const h = createHash('sha256');
    const s = createReadStream(path);
    s.on('error', reject);
    s.on('data', (c) => h.update(c));
    s.on('end', () => resolveHash(h.digest('hex')));
  });
}

/** Every regular file under a package folder (relative, `/`), skipping its own nested node_modules; a link or odd entry is listed as `<rel> (not a plain file)`. */
async function filesOf(dir: string, budget: { left: number }): Promise<{ files: Map<string, string>; nested: string[]; odd: string[] }> {
  const files = new Map<string, string>();
  const odd: string[] = [];
  const nested: string[] = [];
  const walk = async (d: string, rel: string): Promise<void> => {
    for (const name of await readdir(d)) {
      const relPath = rel === '' ? name : `${rel}/${name}`;
      const full = join(d, name);
      const st = await lstat(full);
      if (rel === '' && name === 'node_modules' && st.isDirectory()) {
        for (const n of await readdir(full)) {
          if (n === '.bin' || n === '.package-lock.json' || await isSystemFile(join(full, n), n)) continue;
          if (n.startsWith('@')) { for (const inner of await readdir(join(full, n))) { if (!await isSystemFile(join(full, n, inner), inner)) nested.push(`${n}/${inner}`); } } else nested.push(n);
        }
        continue;
      }
      if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) { odd.push(relPath); continue; } // never opened: a FIFO would block
      if (st.isDirectory()) await walk(full, relPath);
      else if (SYSTEM_FILES.has(name)) continue;
      else {
        budget.left -= st.size;
        if (budget.left < 0) throw new Error('more files than a check may read');
        files.set(relPath, await hashFile(full));
      }
    }
  };
  await walk(dir, '');
  return { files, nested, odd };
}

function binNamesOf(key: string, entry: LockEntry): string[] {
  if (!entry.bin) return [];
  if (typeof entry.bin === 'string') return [key.split('node_modules/').pop()!.split('/').pop()!];
  return Object.keys(entry.bin);
}

/**
 * The reason the installed files of `npmPackage` (and of what it loads) are not the shipped ones, or null.
 * `treeRoot` is the folder whose `node_modules` is in use. A package that is not in the shipped list (a custom connector)
 * is not checked. With `enforce` false the reason is only logged and null is returned.
 */
export interface ShippedCheck {
  /** Why the installed files are not the shipped ones, or null. */
  reason: string | null;
  /** The one file to start: the absolute path of the shim in the checked tree's `.bin` (absent when there is none to name). */
  command?: string;
}

/**
 * The check, with enforcement decided by the caller. `treeRoot` is read ONCE by the caller and used for this check, for the
 * start's PATH and for the command it spawns: reading it again could give another tree (the pointer file may change
 * in between).
 */
export async function checkShippedProgram(
  target: { npmPackage?: string; binName?: string },
  treeRoot: string,
  opts: { lockDir?: string; enforce?: boolean; log?: (line: string) => void; home?: string } = {},
): Promise<ShippedCheck> {
  const enforce = opts.enforce ?? ENFORCE_SHIPPED_FILE_CHECK;
  const log = opts.log ?? ((l: string) => console.error(l));
  const r = await shippedProgramReason(target, treeRoot, opts.lockDir ?? connectorLockDir(), log, opts.home ?? homedir());
  if (enforce) return r;
  // Report-only: nothing changes for the caller. No resolved command either, so the connector starts by the same command and
  // lookup as before the check existed.
  if (r.reason !== null) log(`[ShippedFiles] report-only: would refuse ${target.npmPackage ?? target.binName}: ${r.reason}`);
  return { reason: null };
}

/**
 * What a start or an export calls. Enforced: the check is awaited and its answer decides. Report-only: it runs in the
 * background, every error is caught and only logged, and the caller gets "no reason, no command" at once, so a report can
 * never delay or stop a start (the check reads and hashes every file of the connector, which takes a while on a slow disk).
 * Returns the background run too, for tests.
 */
export function checkShippedProgramForStart(
  target: { npmPackage?: string; binName?: string },
  treeRoot: string,
  opts: { lockDir?: string; enforce?: boolean; log?: (line: string) => void; home?: string } = {},
): Promise<ShippedCheck> & { background?: Promise<void> } {
  const enforce = opts.enforce ?? ENFORCE_SHIPPED_FILE_CHECK;
  if (enforce) return checkShippedProgram(target, treeRoot, opts);
  const log = opts.log ?? ((l: string) => console.error(l));
  const background = (async () => {
    try { await checkShippedProgram(target, treeRoot, { ...opts, log }); } catch (err) {
      try { log(`[ShippedFiles] report-only: the check of ${target.npmPackage ?? target.binName} could not run: ${err instanceof Error ? err.message : String(err)}`); } catch { /* a failing logger must not matter either */ }
    }
  })();
  const result = Promise.resolve({ reason: null } as ShippedCheck) as Promise<ShippedCheck> & { background?: Promise<void> };
  result.background = background;
  return result;
}

/** As above, for callers that only want the refusal. */
export async function shippedProgramRefusal(
  target: { npmPackage?: string; binName?: string },
  treeRoot: string,
  opts: { lockDir?: string; enforce?: boolean; log?: (line: string) => void; home?: string } = {},
): Promise<string | null> {
  return (await checkShippedProgram(target, treeRoot, opts)).reason;
}

/** A plain file with a name the operating system adds (.DS_Store, ...): never loaded as code, never drift. A folder with such a name is not. */
async function isSystemFile(path: string, name: string): Promise<boolean> {
  if (!SYSTEM_FILES.has(name)) return false;
  try { return (await lstat(path)).isFile(); } catch { return false; }
}

async function isLink(path: string): Promise<boolean | 'absent'> {
  try { return (await lstat(path)).isSymbolicLink(); } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return 'absent';
    throw e;
  }
}

/** What the lock explains in `node_modules` at the top, and in `.bin`. */
function allowedTopLevel(packages: Record<string, LockEntry>): { names: Set<string>; bins: Set<string> } {
  const names = new Set<string>();
  const bins = new Set<string>();
  for (const [key, entry] of Object.entries(packages)) {
    if (!key || key.split('node_modules/').length !== 2) continue;
    names.add(key.slice('node_modules/'.length));
    for (const b of binNamesOf(key, entry)) {
      bins.add(b);
      if (process.platform === 'win32') { bins.add(`${b}.cmd`); bins.add(`${b}.ps1`); }
    }
  }
  return { names, bins };
}

async function shippedProgramReason(
  target: { npmPackage?: string; binName?: string },
  treeRoot: string,
  lockDir: string,
  log: (line: string) => void,
  home: string,
): Promise<ShippedCheck> {
  const refuse = (reason: string): ShippedCheck => ({ reason });
  const loaded = loadShippedList(lockDir);
  if (!loaded.ok) return refuse(T.SHIPPED_LIST_MISSING(loaded.reason));
  const { list } = loaded;
  let lock: LockFile;
  try { lock = readJson<LockFile>(join(lockDir, 'package-lock.json')); } catch { return refuse(T.SHIPPED_LIST_MISSING('the shipped connector lockfile cannot be read')); }
  const packages = lock.packages ?? {};

  let rootKey: string | undefined;
  if (target.npmPackage) rootKey = `node_modules/${target.npmPackage}`;
  else if (target.binName) rootKey = Object.keys(packages).find((k) => k.split('node_modules/').length === 2 && packages[k] && binNamesOf(k, packages[k]).includes(target.binName!));
  if (!rootKey || !packages[rootKey] || !list.packages[rootKey]) {
    log(`[ShippedFiles] ${target.npmPackage ?? target.binName} is not in the shipped list: its files are not checked`);
    return { reason: null };
  }

  // A link on the way to the tree or to a package: Node resolves the real path and loads dependencies from beside it.
  try {
    if (await isLink(treeRoot) === true) return refuse(T.SHIPPED_LINK(treeRoot));
    if (await isLink(join(treeRoot, 'node_modules')) === true) return refuse(T.SHIPPED_LINK(join(treeRoot, 'node_modules')));
  } catch (e) { return refuse(T.SHIPPED_LIST_MISSING(`the tree cannot be read: ${(e as Error).message}`)); }

  // Everything in node_modules and .bin must be something the lock explains (a planted package, `node`, `supports-color`).
  const allowed = allowedTopLevel(packages);
  try {
    for (const name of (await readdir(join(treeRoot, 'node_modules'))).sort()) {
      if (name === '.bin' || name === '.package-lock.json' || await isSystemFile(join(treeRoot, 'node_modules', name), name)) continue;
      if (name.startsWith('@')) {
        for (const inner of await readdir(join(treeRoot, 'node_modules', name))) {
          if (await isSystemFile(join(treeRoot, 'node_modules', name, inner), inner)) continue;
          if (!allowed.names.has(`${name}/${inner}`)) return refuse(T.SHIPPED_FILE_EXTRA('node_modules', `${name}/${inner}`));
        }
      } else if (!allowed.names.has(name)) return refuse(T.SHIPPED_FILE_EXTRA('node_modules', name));
    }
    for (const name of (await readdir(join(treeRoot, 'node_modules', '.bin'))).sort()) {
      if (await isSystemFile(join(treeRoot, 'node_modules', '.bin', name), name)) continue;
      if (!allowed.bins.has(name)) return refuse(T.SHIPPED_FILE_EXTRA('.bin', name));
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') return refuse(T.SHIPPED_LIST_MISSING(`the tree cannot be read: ${(e as Error).message}`));
  }

  // Folders Node also looks in: node_modules above the tree, and the home folder's two.
  // The flat install an older gateway made sits at <integrations>/node_modules, above trees/<name>. The gateway removes it at
  // start (removeOldTrees, once a tree is active), so it is the old layout and not a planted folder: it is logged, not refused.
  const resolvedRoot = resolve(treeRoot);
  const flatHome = basename(dirname(resolvedRoot)) === 'trees' ? dirname(dirname(resolvedRoot)) : null;
  for (let p = dirname(resolvedRoot); ; p = dirname(p)) {
    if (p === flatHome && await isLink(join(p, 'node_modules')).catch(() => 'absent') !== 'absent') {
      log(`[ShippedFiles] ${join(p, 'node_modules')} is the flat install of an earlier gateway; it is removed at start and not counted`);
      if (dirname(p) === p) break;
      continue;
    }
    if (await isLink(join(p, 'node_modules')).catch(() => 'absent') !== 'absent') return refuse(T.SHIPPED_ABOVE(join(p, 'node_modules')));
    if (dirname(p) === p) break;
  }
  for (const name of ['.node_modules', '.node_libraries']) {
    if (await isLink(join(home, name)).catch(() => 'absent') !== 'absent') return refuse(T.SHIPPED_ABOVE(join(home, name)));
  }

  const budget = { left: BYTES_LIMIT };
  let command: string | undefined;
  const closure = dependencyClosure(lock, rootKey);
  for (const key of closure) {
    const want = list.packages[key];
    const entry = packages[key];
    const dir = join(treeRoot, ...key.split('/'));
    if (!want) {
      // The lock names it, the list does not: the list was made for another lock.
      return refuse(T.SHIPPED_LIST_MISSING(`the file list does not know ${key}`));
    }
    // No link on the way down: the scope folder, the package folder, any nested node_modules.
    const parts = key.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const piece = join(treeRoot, ...parts.slice(0, i));
      let link: boolean | 'absent';
      try { link = await isLink(piece); } catch (e) { return refuse(T.SHIPPED_LIST_MISSING(`${key} cannot be read: ${(e as Error).message}`)); }
      if (link === true) return refuse(T.SHIPPED_LINK(piece));
      if (link === 'absent') break;
    }
    if (!existsSync(dir)) {
      if (entry?.optional || entry?.peer) continue;
      return refuse(T.SHIPPED_FILE_MISSING(key, '(the whole package)'));
    }
    // The installed version must be the one the lock names.
    let installedVersion: string | undefined;
    try { installedVersion = readJson<{ version?: string }>(join(dir, 'package.json')).version; } catch { /* listed below as missing */ }
    if (installedVersion !== undefined && installedVersion !== want.version) {
      return refuse(T.SHIPPED_VERSION(key, installedVersion, want.version));
    }
    let got;
    try { got = await filesOf(dir, budget); } catch (e) { return refuse(T.SHIPPED_LIST_MISSING(`${key} cannot be read: ${(e as Error).message}`)); }
    const firstOdd = [...got.odd].sort()[0];
    if (firstOdd !== undefined) return refuse(T.SHIPPED_FILE_EXTRA(key, firstOdd));
    for (const rel of [...got.files.keys()].sort()) {
      const expected = want.files[rel];
      if (expected === undefined) return refuse(T.SHIPPED_FILE_EXTRA(key, rel));
      if (expected !== got.files.get(rel)) return refuse(T.SHIPPED_FILE_DIFFERS(key, rel));
    }
    for (const rel of Object.keys(want.files).sort()) {
      if (!got.files.has(rel)) return refuse(T.SHIPPED_FILE_MISSING(key, rel));
    }
    for (const name of got.nested.sort()) {
      if (!packages[`${key}/node_modules/${name}`]) return refuse(T.SHIPPED_FILE_EXTRA(key, `node_modules/${name}`));
    }
    if (key === rootKey && entry) {
      const binDir = join(treeRoot, 'node_modules', '.bin');
      for (const name of binNamesOf(key, entry)) {
        // POSIX: the shim is a link into the package, to a listed file. Windows: npm writes cmd files, whose contents are not
        // covered; the file that is started is still this one, by its full path.
        const shim = join(binDir, process.platform === 'win32' ? `${name}.cmd` : name);
        let st;
        try { st = await lstat(shim); } catch { continue; }
        if (process.platform !== 'win32') {
          if (!st.isSymbolicLink()) return refuse(T.SHIPPED_FILE_DIFFERS('.bin', name));
          let real: string; let pkgReal: string;
          try { real = await realpath(shim); pkgReal = await realpath(dir); } catch { return refuse(T.SHIPPED_FILE_DIFFERS('.bin', name)); }
          const rel = relative(pkgReal, real);
          if (rel.startsWith('..') || isAbsolute(rel) || !(rel.split(sep).join('/') in want.files)) return refuse(T.SHIPPED_FILE_DIFFERS('.bin', name));
        } else if (st.isSymbolicLink() || !st.isFile()) return refuse(T.SHIPPED_FILE_DIFFERS('.bin', name));
        if (target.binName === undefined || target.binName === name) command ??= shim;
      }
    }
  }
  // A bare command that names no shim of the package: it would be looked up on a search path instead.
  if (!command && target.npmPackage && target.binName && !/[\\/]/.test(target.binName)) {
    const mine = packages[rootKey] ? binNamesOf(rootKey, packages[rootKey]) : [];
    if (mine.includes(target.binName)) return refuse(T.SHIPPED_FILE_MISSING('.bin', target.binName));
  }
  return { reason: null, command };
}
