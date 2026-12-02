/**
 * Atomic file write: a reader (another process, or the sign-in check that
 * looks at every `*.enc.json` store) must never see a half-written file.
 * Writes a temp file in the SAME directory (so the rename stays on one
 * filesystem), fsyncs it, then renames it over the target. The temp name does
 * not end in `.enc.json`, so a crash leaves nothing a store scan would read.
 *
 * Keep identical to apps/mcp-server/src/lib/atomic-write.ts (separate packages).
 */
import { openSync, writeSync, fsyncSync, closeSync, renameSync, unlinkSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

let counter = 0;

export function writeFileAtomic(path: string, data: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${counter++}`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, 'w', mode);
    writeSync(fd, data, null, 'utf-8');
    try { fsyncSync(fd); } catch { /* not supported everywhere; the rename is the guarantee that matters */ }
    closeSync(fd);
    fd = null;
    renameSync(tmp, path);
  } catch (err) {
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}
