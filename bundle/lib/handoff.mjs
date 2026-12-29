import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * A HAND-OFF file: the way an address with a single-use opener (`#open=TOKEN`) reaches the browser WITHOUT appearing on any
 * command line. On macOS `ps` is setuid root and shows every user's arguments (Linux: /proc/<pid>/cmdline), so another OS
 * user could read the token off `open`, `xdg-open`, `cmd start` or `terminal-notifier` and use it first (review of the
 * touch opener, finding H1). Instead the token goes into a small page in an owner-only folder beside the vault, and only
 * that page's path goes on the command line. The page sends the browser on to the gateway at once.
 *
 * Files are removed once older than their time (next write) and with the openers (lib/touch-browsers.ts clear()).
 */
export const HANDOFF_DIR = 'handoff';
const NAME = /^[0-9a-f]{32}\.html$/;
/** The longest an opener lives (the notification's); no page is removed sooner. */
const PRUNE_AFTER_MS = 10 * 60_000;

function prune(dir, maxAgeMs, now) {
  let names = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (!NAME.test(n)) continue;
    try { if (now - statSync(join(dir, n)).mtimeMs > maxAgeMs) rmSync(join(dir, n), { force: true }); } catch { /* ignore */ }
  }
}

/** `file://` address of a page that goes on to `target` (which carries the opener); null if it cannot be written. */
export function handoffUrl(dataDir, target, ttlMs, now = Date.now()) {
  if (!/^http:\/\/(localhost|127\.0\.0\.1):\d+\/?#open=[A-Za-z0-9_-]{16,64}$/.test(target)) return null;
  try {
    const dir = join(dataDir, HANDOFF_DIR);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // One age for every caller: the notification's page (10 min) must not go when `open` (2 min) writes one.
    prune(dir, Math.max(ttlMs, PRUNE_AFTER_MS), now);
    const file = join(dir, `${randomBytes(16).toString('hex')}.html`);
    const t = JSON.stringify(target);
    writeFileSync(file, `<!DOCTYPE html><meta charset="utf-8"><title>Suveren</title><meta name="referrer" content="no-referrer"><script>location.replace(${t})</script>`, { mode: 0o600, flag: 'wx' });
    return pathToFileURL(file).href;
  } catch { return null; }
}

/** Every hand-off file goes (Touch ID unlock off, the password changed). */
export function removeHandoffs(dataDir) {
  try { rmSync(join(dataDir, HANDOFF_DIR), { recursive: true, force: true }); } catch { /* ignore */ }
}
