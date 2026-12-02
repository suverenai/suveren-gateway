/**
 * Atomic file write: a reader (another process, or the sign-in check that
 * looks at every `*.enc.json` store) must never see a half-written file.
 * Writes a temp file in the SAME directory (so the rename stays on one
 * filesystem), writes it completely, fsyncs it, then renames it over the
 * target. The temp name does not end in `.enc.json`, so a crash leaves
 * nothing a store scan would read as a store.
 *
 * - Windows: a rename over a file a virus scanner or indexer holds open can
 *   fail with EPERM/EACCES/EBUSY for a moment, so it is retried a few times
 *   (5 x 75 ms), then thrown; the temp file is removed on final failure.
 * - A crash between write and rename leaves `<store>.enc.json.tmp-*`. The
 *   first write in a folder per process sweeps those older than an hour
 *   (never a younger one: it may be a write in flight in the other process).
 *
 * Keep identical to apps/mcp-server/src/lib/atomic-write.ts (separate
 * packages; a test compares the two files).
 */
import { openSync, writeFileSync, fsyncSync, closeSync, renameSync, unlinkSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

let counter = 0;
const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RETRIES = 5;
const RETRY_WAIT_MS = 75;
export const STALE_TMP_MS = 60 * 60 * 1000;
const TMP_NAME = /\.tmp-\d+-\d+-\d+$/;
const swept = new Set<string>();

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Remove temp files of an interrupted atomic write that are older than `maxAgeMs`. Never throws. */
export function sweepStaleTmp(dir: string, maxAgeMs = STALE_TMP_MS, now = Date.now()): number {
  let removed = 0;
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; }
  for (const n of names) {
    if (!n.includes('.enc.json.tmp-') || !TMP_NAME.test(n)) continue;
    try {
      const p = join(dir, n);
      if (now - statSync(p).mtimeMs < maxAgeMs) continue;
      unlinkSync(p);
      removed++;
    } catch { /* gone or busy: leave it */ }
  }
  return removed;
}

export function writeFileAtomic(path: string, data: string, mode = 0o600): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!swept.has(dir)) { swept.add(dir); sweepStaleTmp(dir); }
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${counter++}`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, 'w', mode);
    writeFileSync(fd, data, 'utf-8'); // loops until everything is written
    try { fsyncSync(fd); } catch { /* not supported everywhere; the rename is the guarantee that matters */ }
    closeSync(fd);
    fd = null;
    for (let attempt = 0; ; attempt++) {
      try { renameSync(tmp, path); break; } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code ?? '';
        if (!RETRY_CODES.has(code) || attempt >= RETRIES) throw err;
        sleepSync(RETRY_WAIT_MS);
      }
    }
  } catch (err) {
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}
