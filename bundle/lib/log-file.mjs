import { chmodSync, constants, existsSync, fchmodSync, lstatSync, openSync } from 'node:fs';
import { join } from 'node:path';

/** The gateway's log beside its data: `<dataDir>/gateway.log`. */
export function logFilePath(dataDir) { return join(dataDir, 'gateway.log'); }

/**
 * The log is readable by its owner only (0600), whoever made it: `start --detach` (opened here), or launchd/systemd (which
 * create it with the umask before the gateway runs; server.js calls this at start). On Windows the mode bits do not apply:
 * the file takes the data folder's access rights (the person's profile).
 */
export function tightenLogFile(dataDir) {
  const p = logFilePath(dataDir);
  if (process.platform === 'win32' || !existsSync(p)) return;
  // Never through a link: chmod would change the file it points to (A7-6).
  try { if (lstatSync(p).isSymbolicLink()) return; chmodSync(p, 0o600); } catch { /* not ours to change: leave it */ }
}

/** Open the log for appending, made owner-only (also when it was there before). */
export function openLogForAppend(dataDir) {
  // O_NOFOLLOW (macOS, Linux): a link in place of the log is refused instead of written through (A7-6).
  const flags = process.platform === 'win32' || constants.O_NOFOLLOW === undefined
    ? 'a'
    : constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;
  const fd = openSync(logFilePath(dataDir), flags, 0o600);
  if (process.platform !== 'win32') { try { fchmodSync(fd, 0o600); } catch { /* not ours to change */ } }
  return fd;
}
