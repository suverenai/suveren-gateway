/**
 * No connector setting may point into the gateway's data folder (security review A1-2).
 *
 * The data folder holds the vault copy, the pairing files, the execution journal and every connector's database. A
 * connector that is handed a folder by the person (the Files connector's shared folder, an artifact path, ...) would read
 * or write those files on the AI's behalf, and a saved file can leave as a mail attachment. So before a connector starts,
 * every setting value that names a path is compared with the data folder: the same folder, a folder inside it, or a
 * folder that contains it is refused, and the connector does not start. An existing file inside it is allowed.
 *
 * Generic on purpose: it reads the values, never a field name or a connector id. Paths are compared after resolving
 * links (realpath of the longest part that exists), so a link to the data folder is refused too. On Windows and macOS
 * the comparison ignores case, as the file systems do by default.
 */
import { realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * A value that names a path on this computer, or null. Absolute paths, `~`, `file:` URLs, and relative paths with a
 * separator or a leading dot (a connector resolves those against its working folder, which is this process's: it is
 * started without a `cwd`). A word with no separator (`dist`, an API key) is not a path.
 */
function asPath(value: string): string | null {
  const v = value.trim();
  if (v === '' || v.includes('\n')) return null;
  if (/^file:/i.test(v)) { try { return fileURLToPath(v); } catch { return null; } }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return null; // another URL
  if (v === '~' || v.startsWith('~/') || v.startsWith('~\\')) return join(homedir(), v.slice(1));
  if (isAbsolute(v)) return v;
  if (v.startsWith('.') || v.includes('/') || v.includes('\\')) return resolve(process.cwd(), v);
  return null;
}

/** Is `p` an existing file (not a folder)? */
function isFile(p: string): boolean {
  try { return statSync(p).isFile(); } catch { return false; }
}

/** realpath of `p`, resolving the longest leading part that exists (a folder the connector would create counts too). */
function realish(p: string): string {
  let head = resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(head), ...tail);
    } catch {
      const up = dirname(head);
      if (up === head) return join(head, ...tail);
      tail.unshift(head.slice(up.length).replace(/^[\\/]+/, ''));
      head = up;
    }
  }
}

const caseless = process.platform === 'win32' || process.platform === 'darwin';
const norm = (p: string) => (caseless ? p.toLowerCase() : p);

/** Is `a` the same as `b` or inside it? */
function within(a: string, b: string): boolean {
  const r = relative(norm(b), norm(a));
  return r === '' || (!isAbsolute(r) && r !== '..' && !r.startsWith(`..${sep}`));
}

/**
 * The env variables of `env` whose value is a path that is, lies in, or contains `dataDir`. Empty when none does.
 */
export function pathsTouchingDataFolder(env: Record<string, string>, dataDir: string): string[] {
  const data = realish(dataDir);
  const hits: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    const p = asPath(value);
    if (!p) continue;
    const real = realish(p);
    // The data folder itself, or a folder that contains it: refused. Inside it: a folder (or a path not there yet, which a
    // connector could make into one) is refused; an existing FILE the person chose (an ERP company file kept there) is not,
    // since only a folder lets a connector reach the gateway's own files.
    if (within(data, real)) hits.push(name);
    else if (within(real, data) && !isFile(real)) hits.push(name);
  }
  return hits;
}

/**
 * Throws when a connector setting points at the data folder. `name` is the connector's own name ("Files"). Approved
 * 2026-12-29 (text round item 25.2 B), worded for Files, the shipped connector with a folder setting; the setting's code
 * name is not said.
 */
export function refuseDataFolderPaths(name: string, env: Record<string, string>, dataDir: string): void {
  const hits = pathsTouchingDataFolder(env, dataDir);
  if (hits.length === 0) return;
  throw new Error(
    `${name} is not started: its shared folder may not be the gateway's own data folder, or inside or around it. ` +
    `Choose a folder outside ${dataDir}.`,
  );
}
