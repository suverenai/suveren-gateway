/**
 * How a connector gets onto the disk: from the lockfile that ships with the gateway, with no install scripts.
 *
 * `npm install pkg@1.2.3` pins only the package. Everything below it was resolved fresh, and any package in the tree
 * could run a script on the person's computer during the install. Now:
 *
 *  - the shipped lock (content/connector-locks/, written from the manifests' pins by scripts/connector-locks.mjs)
 *    names every package, its exact version and its integrity hash;
 *  - `npm ci --ignore-scripts` installs exactly that, and refuses a package whose bytes do not match the hash;
 *  - after it, the installed tree is compared with the lock once more here (what npm wrote in
 *    node_modules/.package-lock.json against what shipped);
 *  - npm runs with the connector environment allowlist (connector-env.ts), never the gateway's secrets.
 *
 * A package with a native part must ship its binary in the package (as better-sqlite3 does); a connector whose
 * dependency needs an install script would not start, and the install says so.
 */
import { existsSync, readFileSync, copyFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { manifestDir } from './manifest-loader';

export function connectorLockDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.SUVEREN_CONNECTOR_LOCK_DIR ? resolve(env.SUVEREN_CONNECTOR_LOCK_DIR) : join(manifestDir(), '..', 'connector-locks');
}

interface LockFile { packages?: Record<string, { version?: string; integrity?: string }> }

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

/** The shipped lock vouches for `npmPackage` at exactly `version`, or this says why not. Null = it does. */
export function lockRefusal(npmPackage: string, version: string, lockDir: string = connectorLockDir()): string | null {
  const lockPath = join(lockDir, 'package-lock.json');
  if (!existsSync(lockPath) || !existsSync(join(lockDir, 'package.json'))) {
    return `no lockfile for connectors ships with this gateway (looked in ${lockDir})`;
  }
  let lock: LockFile;
  try { lock = readJson<LockFile>(lockPath); } catch { return 'the shipped connector lockfile cannot be read'; }
  const entry = lock.packages?.[`node_modules/${npmPackage}`];
  if (!entry) return `the shipped lockfile does not list ${npmPackage}`;
  if (entry.version !== version) return `the shipped lockfile holds ${npmPackage} ${entry.version ?? '(no version)'}, not the pinned ${version}`;
  return null;
}

/** Put the shipped package.json and lock into the install folder, where `npm ci` reads them. */
export function placeLock(installDir: string, lockDir: string = connectorLockDir()): void {
  copyFileSync(join(lockDir, 'package.json'), join(installDir, 'package.json'));
  copyFileSync(join(lockDir, 'package-lock.json'), join(installDir, 'package-lock.json'));
}

/**
 * After `npm ci`: everything npm recorded as installed must be what the shipped lock lists, version and hash.
 * Returns the first difference, or null.
 */
export function installedDiffersFromLock(installDir: string, lockDir: string = connectorLockDir()): string | null {
  const hidden = join(installDir, 'node_modules', '.package-lock.json');
  if (!existsSync(hidden)) return 'npm left no record of what it installed';
  let shipped: LockFile; let installed: LockFile;
  try {
    shipped = readJson<LockFile>(join(lockDir, 'package-lock.json'));
    installed = readJson<LockFile>(hidden);
  } catch { return 'the lock records cannot be read'; }
  for (const [path, got] of Object.entries(installed.packages ?? {})) {
    if (!path) continue;
    const want = shipped.packages?.[path];
    if (!want) return `${path} is installed but not in the shipped lock`;
    if (want.version !== got.version || want.integrity !== got.integrity) return `${path} differs from the shipped lock`;
  }
  return null;
}

export interface RecordEntry {
  version?: string;
  integrity?: string;
  optional?: boolean;
  peer?: boolean;
  dev?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

/** npm's record of what is installed in a tree (`node_modules/.package-lock.json`), or null when there is none or it cannot be read. */
export function installedRecord(treeRoot: string): Record<string, RecordEntry> | null {
  try { return readJson<{ packages?: Record<string, RecordEntry> }>(join(treeRoot, 'node_modules', '.package-lock.json')).packages ?? {}; } catch { return null; }
}

/** The shipped lock's packages, or null when it is missing or cannot be read. */
export function readShippedLock(lockDir: string = connectorLockDir()): Record<string, RecordEntry> | null {
  try { return readJson<{ packages?: Record<string, RecordEntry> }>(join(lockDir, 'package-lock.json')).packages ?? {}; } catch { return null; }
}

/**
 * Whether a tree is the shipped lock as it is now, by npm's record of what it installed there: every installed package is
 * in the lock with the same version and hash (`installedDiffersFromLock`), and every package of the lock is installed,
 * except one the lock marks optional, peer or dev (npm leaves out another platform's binaries). The first difference, or
 * null. The whole tree, not one connector's part: an install from the lock installs all of it, and the shipped-file check
 * looks at all of it too. No record counts as a difference.
 */
export function treeDiffersFromLock(root: string, lockDir: string = connectorLockDir()): string | null {
  const shipped = readShippedLock(lockDir);
  if (shipped === null) return 'the shipped connector lockfile cannot be read';
  const record = installedRecord(root);
  if (record === null) return 'npm left no record of what it installed';
  for (const [key, got] of Object.entries(record)) {
    if (!key) continue;
    const want = shipped[key];
    if (!want) return `${key} ${got.version ?? '(no version)'} is installed but not in the shipped lock`;
    if (want.version !== got.version || want.integrity !== got.integrity) return `${key} is ${got.version ?? '(no version)'}, the shipped lock holds ${want.version ?? '(no version)'}`;
  }
  for (const [key, want] of Object.entries(shipped)) {
    if (!key || record[key] || want.optional || want.peer || want.dev) continue;
    return `${key} ${want.version ?? '(no version)'} is not installed`;
  }
  return null;
}
