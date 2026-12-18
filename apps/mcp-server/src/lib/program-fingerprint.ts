/**
 * The program fingerprint of a company connector's folder: one value that changes when a file of the program changes.
 * It detects drift (a file edited, added, removed, renamed, a link repointed). It does not stop an attacker who can
 * also change IT's recorded value, and it does not cover what a program loads from outside its folder.
 *
 * Algorithm v1. The kit (and any other tool) must compute exactly this; docs/program-fingerprint-v1-vectors.json holds
 * test vectors, and apps/mcp-server/test/program-fingerprint.test.ts runs them.
 *
 *  0. Left out entirely, at any depth, because the operating system adds them and nothing loads them as code: plain FILES
 *     named `.DS_Store`, `Thumbs.db` and `desktop.ini` (a folder or link with one of those names is not left out, and what
 *     is in such a folder counts). Nothing else is left out. In particular an entry named `__MACOSX` (a folder, a file or
 *     a link, at any depth) is NOT left out: it refuses the whole folder (step 5), because a program that loads what it
 *     finds in a folder would load it, and the fingerprint would not cover it. Unzip adds one; IT removes it.
 *  1. Walk the folder without following links. Look at files and links only. Folders give no line (an empty folder
 *     changes nothing, so packaging that drops empty folders cannot change the value). File mode and times are left out,
 *     so macOS, Linux and Windows agree.
 *  2. A file gives the line  `F <sha256 of its bytes, 64 lowercase hex> <path>`.
 *  3. A link gives the line  `L <sha256 of its target text as stored (UTF-8), 64 lowercase hex> <path>`. The target is
 *     hashed, so no character in it can be mistaken for part of the line. A link target is not portable between
 *     operating systems: a folder with links has one value per operating system.
 *  4. `<path>` is the path relative to the folder, `/` between parts, exactly the names the file system returns (no
 *     case folding, no Unicode normalisation). It is the rest of the line, so spaces in it are fine.
 *  5. These refuse the whole folder (so two computers can never silently disagree): a path with a line feed, a carriage
 *     return or a NUL; a name that is not valid UTF-8; a name that is not in Unicode normal form C (a decomposed "e" +
 *     accent, as some zip tools and old macOS file systems write it); two paths, or a folder and a path, that differ only in letter case (a folder counts even when empty); a
 *     name that ends in a space or a dot, or is a Windows device name (CON, NUL, COM1, ...); a link whose target is
 *     absolute or has a backslash; anything that is not a plain file, folder or link (a socket, a device, a pipe). A
 *     special file is never opened; an entry named `__MACOSX` (see step 0).
 *  6. Sort the lines by the UTF-8 bytes of the path (byte by byte, a shorter path first when it is a prefix).
 *  7. The fingerprint is `v1:sha256:` plus the lowercase hex of the SHA-256 over every line, each followed by a line
 *     feed (`\n`), in that order.
 *
 * The manifest is a file in the folder and is included. Line endings are not changed: a git checkout that rewrites
 * them on Windows gives a different value.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readlink } from 'node:fs/promises';
import { join } from 'node:path';

export const FINGERPRINT_PREFIX = 'v1:sha256:';

/** The most entries one folder may hold; more is refused (hashing it on every start would be too slow). */
export const FINGERPRINT_ENTRY_LIMIT = 50_000;

/** The most bytes one folder may hold (it is hashed in full at every start, restart and respawn). */
export const FINGERPRINT_BYTES_LIMIT = 1024 * 2 ** 20;

const SYSTEM_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

/** Why an entry named `__MACOSX` (a folder, a file or a link, at any depth; step 0 and 5) refuses the folder, or null when no part of the path has that name. */
export function macosxRefusal(path: string): string | null {
  // DRAFT text (the owner decides the wording).
  return path.split('/').includes('__MACOSX') ? `"${path}" is named __MACOSX, which a zip tool adds when it unpacks. Remove it from the connector folder` : null;
}

/** Whether a name is one of the files the operating system adds. Only plain files are left out, never a folder or a link. */
export function isSystemFileName(name: string): boolean {
  return SYSTEM_FILES.has(name);
}

/** Whether an entry of this kind at this relative path is left out (step 0): a plain file with a system file name. */
export function isSystemEntry(path: string, kind: 'F' | 'L' | 'D'): boolean {
  return kind === 'F' && SYSTEM_FILES.has(path.split('/').pop()!);
}

/** Why a link target cannot be held (it is not the same on another computer), or null. */
export function linkTargetRefusal(path: string, target: string): string | null {
  if (/^([\\/]|[A-Za-z]:)/.test(target) || target.includes('\\')) return `the link "${path}" points to an absolute or backslash path, which is not the same on another computer. Use a relative link with "/" or no link`;
  return null;
}

export type FingerprintResult = { ok: true; fingerprint: string; entries: number } | { ok: false; reason: string };

export interface FingerprintEntry {
  /** F file, L link, D folder (gives no line; it only takes part in the letter-case check, so an empty folder `Lib` next to a file `lib` is refused). */
  kind: 'F' | 'L' | 'D';
  /** SHA-256 of the file's bytes (F) or of the link's target text (L), lowercase hex. Not read for D. */
  hash: string;
  /** For L: the target text as stored, so the pure function can refuse a target that is absolute or has a backslash. */
  target?: string;
  /** Relative path, `/` separators. */
  path: string;
}

/** The fingerprint from entries already read. Pure: this is the part the vectors pin down. Returns the refusal for a bad path. */
export function fingerprintFromEntries(entries: readonly FingerprintEntry[]): FingerprintResult {
  const rows: Array<{ pathBytes: Buffer; line: string }> = [];
  const seen = new Set<string>();
  const folded = new Map<string, string>();
  for (const e of entries) {
    if (e.kind !== 'F' && e.kind !== 'L' && e.kind !== 'D') return { ok: false, reason: `unknown entry kind "${String(e.kind)}"` };
    const macosx = macosxRefusal(e.path);
    if (macosx) return { ok: false, reason: macosx };
    if (isSystemEntry(e.path, e.kind)) continue;
    if (e.kind === 'L' && e.target !== undefined) { const t = linkTargetRefusal(e.path, e.target); if (t) return { ok: false, reason: t }; }
    if (e.kind !== 'D' && !/^[0-9a-f]{64}$/.test(e.hash)) return { ok: false, reason: `the hash of "${e.path}" is not 64 lowercase hex digits` };
    const bad = pathRefusal(e.path);
    if (bad) return { ok: false, reason: bad };
    // Every folder on the way, and the entry itself, counts for the letter-case check: `A/x` and `a/y` name two folders that
    // another file system would merge, as do an empty folder `Lib` and a file `lib`.
    const parts = e.path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join('/');
      const key = prefix.toLowerCase();
      const other = folded.get(key);
      if (other !== undefined && other !== prefix) return { ok: false, reason: `"${prefix}" differs from "${other}" only in letter case, so another file system would merge them. Rename one` };
      folded.set(key, prefix);
    }
    if (e.kind === 'D') continue;
    if (seen.has(e.path)) return { ok: false, reason: `"${e.path}" appears twice` };
    seen.add(e.path);
    rows.push({ pathBytes: Buffer.from(e.path, 'utf8'), line: `${e.kind} ${e.hash} ${e.path}\n` });
  }
  rows.sort((a, b) => Buffer.compare(a.pathBytes, b.pathBytes));
  const h = createHash('sha256');
  for (const r of rows) h.update(r.line, 'utf8');
  return { ok: true, fingerprint: FINGERPRINT_PREFIX + h.digest('hex'), entries: rows.length };
}

const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

function pathRefusal(path: string): string | null {
  if (path === '') return 'an entry has an empty path';
  if (path.normalize('NFC') !== path) return `"${path}" is not in Unicode normal form C (a letter with an accent is stored as two characters). Rename it`;
  for (const part of path.split('/')) {
    if (/[ .]$/.test(part)) return `"${path}" has a name that ends in a space or a dot, which Windows drops. Rename it`;
    if (WINDOWS_DEVICE.test(part)) return `"${path}" has a name that is a Windows device name. Rename it`;
  }
  if (/[\n\r\0]/.test(path)) return `"${JSON.stringify(path).slice(1, -1)}" has a line break or NUL in its path, which the fingerprint cannot hold`;
  if (Buffer.from(path, 'utf8').toString('utf8') !== path) return `"${JSON.stringify(path).slice(1, -1)}" is not a valid Unicode name`;
  return null;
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

/** Walk `folder` (no links followed) and give its v1 fingerprint, or the reason it has none. */
export async function fingerprintFolder(folder: string): Promise<FingerprintResult> {
  const entries: FingerprintEntry[] = [];
  let seen = 0;
  let total = 0;
  const walk = async (dir: string, rel: string): Promise<string | null> => {
    let raw: Buffer[];
    try { raw = await readdir(dir, { encoding: 'buffer' }); } catch (e) { return `cannot read the folder "${dir}": ${(e as Error).message}`; }
    for (const nameBytes of raw) {
      const name = nameBytes.toString('utf8');
      if (!Buffer.from(name, 'utf8').equals(nameBytes)) return `a name in "${rel === '' ? '.' : rel}" is not valid Unicode (UTF-8), which the fingerprint cannot hold`;
      if (++seen > FINGERPRINT_ENTRY_LIMIT) return `the folder holds more than ${FINGERPRINT_ENTRY_LIMIT} entries, which is too many to fingerprint`;
      const relPath = rel === '' ? name : `${rel}/${name}`;
      if (name === '__MACOSX') return macosxRefusal(relPath);
      const full = join(dir, name);
      let st;
      try { st = await lstat(full); } catch (e) { return `cannot read "${relPath}": ${(e as Error).message}`; }
      if (st.isFile() && isSystemFileName(name)) continue;
      if (st.isSymbolicLink()) {
        let target: string;
        try { target = await readlink(full); } catch (e) { return `cannot read the link "${relPath}": ${(e as Error).message}`; }
        const badTarget = linkTargetRefusal(relPath, target);
        if (badTarget) return badTarget;
        entries.push({ kind: 'L', hash: createHash('sha256').update(target, 'utf8').digest('hex'), path: relPath });
      } else if (st.isDirectory()) {
        const bad = pathRefusal(relPath);
        if (bad) return bad;
        entries.push({ kind: 'D', hash: '', path: relPath });
        const inner = await walk(full, relPath);
        if (inner) return inner;
      } else if (st.isFile()) {
        let hash: string;
        total += st.size;
        if (total > FINGERPRINT_BYTES_LIMIT) return `the folder holds more than ${FINGERPRINT_BYTES_LIMIT / 2 ** 20} MiB, which is too much to fingerprint at every start`;
        try { hash = await hashFile(full); } catch (e) { return `cannot read "${relPath}": ${(e as Error).message}`; }
        entries.push({ kind: 'F', hash, path: relPath });
      } else {
        return `"${relPath}" is not a plain file, folder or link, which the fingerprint cannot hold`;
      }
    }
    return null;
  };
  const failed = await walk(folder, '');
  if (failed) return { ok: false, reason: failed };
  return fingerprintFromEntries(entries);
}

/** The ready-made policy value for a set of fingerprints: `id=v1:sha256:...; id=...`, sorted by id. */
export function policyValueFor(byId: ReadonlyMap<string, string>): string {
  return [...byId.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([id, fp]) => `${id}=${fp}`).join('; ');
}
