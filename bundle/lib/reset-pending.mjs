/**
 * Starting a gateway over for another account, in two steps, so nothing is moved while a file is open.
 *
 * The page, once the person confirmed with the unlock password, only WRITES A MARKER (`reset-pending.json`) and the gateway
 * stops. The data is moved at the NEXT START, by the supervisor (bundle/server.js) or the control plane before it opens
 * anything: no SQLite file of a connector is open then, which matters on Windows, where an open file cannot be renamed.
 *
 * The move is all or nothing. Entries go one by one into `reset-<time>/`; if one fails, the ones already moved are put
 * back, the new folder is removed and the marker is removed, so the data folder is exactly as it was and the gateway starts
 * with it. Nothing is ever deleted. Kept in place: the install settings, process id and log files, the connectors'
 * install folder, and earlier `reset-*` folders.
 */
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const RESET_MARKER = 'reset-pending.json';

/**
 * The gateway's settings file. It stays with the gateway on every reset, the page's (below) and the terminal's
 * (`suveren-gateway reset-data`, see keepSettingsAfterMove), because it says which Authority Server this gateway talks
 * to and how it reaches it (asUrl, caFile, proxyUrl, pinTls, pinTlsExpectedFingerprint) and how this install runs
 * (simulation, deviceKeys). None of that is the person's data. The vault, mandates, logins and tickets are; a reset moves
 * them aside, together with the server key recorded at sign-in (as-pairing.json), which the next sign-in records again.
 * Without this file the gateway would quietly fall back to the default Authority Server after a reset.
 */
export const SETTINGS_FILE = 'config.json';
const STAY = new Set([SETTINGS_FILE, 'gateway.pid', 'gateway.pid-start', 'gateway.log', 'integrations', 'install-method.json', RESET_MARKER]);

export function writeResetMarker(dataDir, now = () => new Date()) {
  writeFileSync(join(dataDir, RESET_MARKER), JSON.stringify({ version: 1, at: now().toISOString() }), { mode: 0o600 });
}

/**
 * Do a reset the person asked for, if one waits. Returns { moved: true, to } | { moved: false } | { failed: message }.
 * `rename` is a parameter only so a test can make one rename fail.
 */
export function applyPendingReset(dataDir, { rename = renameSync, now = () => new Date(), log = (m) => console.error(m) } = {}) {
  const marker = join(dataDir, RESET_MARKER);
  if (!existsSync(marker)) return { moved: false };
  const target = join(dataDir, `reset-${now().toISOString().replace(/[:.]/g, '-')}`);
  const done = [];
  try {
    mkdirSync(target, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(dataDir)) {
      if (STAY.has(name) || name.startsWith('reset-')) continue;
      rename(join(dataDir, name), join(target, name));
      done.push(name);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const stuck = [];
    for (const name of done.reverse()) {
      try { rename(join(target, name), join(dataDir, name)); } catch { stuck.push(name); }
    }
    if (stuck.length === 0) {
      try { rmSync(target, { recursive: true, force: true }); } catch { /* an empty folder is harmless */ }
      rmSync(marker, { force: true });
      log(`[suveren-gateway] The reset could not move the data aside (${message}). Nothing was changed.`);
    } else {
      // Could not put everything back: keep the marker, so the next start tries again, and say where the rest is.
      log(`[suveren-gateway] The reset stopped half way (${message}) and could not put back: ${stuck.join(', ')}. They are in ${target}; the reset will be tried again at the next start.`);
    }
    return { failed: message };
  }
  rmSync(marker, { force: true });
  log(`[suveren-gateway] The data was moved aside to ${target}; starting empty.`);
  return { moved: true, to: target };
}

/**
 * The terminal reset moves the WHOLE data folder to `movedDir`. This puts a copy of the settings file (SETTINGS_FILE)
 * back into a new, empty `dataDir`, so the gateway keeps its Authority Server. The moved folder keeps its own copy, so
 * nothing is lost. Copied as it is, byte for byte: a hand-broken file stays broken, and the gateway then refuses to start
 * with its own message instead of using the default server. Returns whether there was a settings file to keep.
 * `copy` is a parameter only so a test can make the copy fail.
 */
export function keepSettingsAfterMove(movedDir, dataDir, { copy = copyFileSync } = {}) {
  const from = join(movedDir, SETTINGS_FILE);
  if (!existsSync(from)) return false;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const to = join(dataDir, SETTINGS_FILE);
  copy(from, to, constants.COPYFILE_EXCL);
  chmodSync(to, 0o600);
  return true;
}
