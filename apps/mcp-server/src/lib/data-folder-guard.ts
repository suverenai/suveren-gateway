/**
 * No connector setting may point into the gateway's data folder (security review A1-2).
 *
 * The data folder holds the vault copy, the pairing files, the execution journal and every connector's database. A
 * connector that is handed a folder by the person (the Files connector's shared folder, an artifact path, ...) would read
 * or write those files on the AI's behalf, and a saved file can leave as a mail attachment. So before a connector starts,
 * every setting value that names an absolute path is compared with the data folder: the same folder, a folder inside
 * it, or a folder that contains it is refused, and the connector does not start.
 *
 * Generic on purpose: it reads the values, never a field name or a connector id. Paths are compared after resolving
 * links (realpath of the longest part that exists), so a link to the data folder is refused too. On Windows and macOS
 * the comparison ignores case, as the file systems do by default.
 */
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** A value that names an absolute path on this computer (`~` counts), or null. */
function asPath(value: string): string | null {
  const v = value.trim();
  if (v === '' || v.includes('\n')) return null;
  if (v === '~' || v.startsWith('~/') || v.startsWith('~\\')) return join(homedir(), v.slice(1));
  if (isAbsolute(v)) return v;
  return null;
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
    if (within(real, data) || within(data, real)) hits.push(name);
  }
  return hits;
}

/** Throws, naming the setting, when a connector setting points at the data folder. */
export function refuseDataFolderPaths(connectorId: string, env: Record<string, string>, dataDir: string): void {
  const hits = pathsTouchingDataFolder(env, dataDir);
  if (hits.length === 0) return;
  throw new Error(
    `${connectorId}: not started. A setting (${hits.join(', ')}) names the gateway's data folder, a folder inside it or a ` +
    `folder that contains it. Choose a folder outside ${dataDir}.`,
  );
}
