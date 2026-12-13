import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A short-lived, single-use OPENER for the first-start page (lib/first-start.ts in the control plane checks it).
 * `suveren-gateway open` and the start notification put `#open=TOKEN` in the address they hand to the browser, never the
 * setup code itself. The file beside the vault (owner-only) holds only each token's SHA-256 and its end; the control
 * plane removes a token when it is used, and removes the file when no start session can open any more.
 */
export const OPENER_FILE = 'first-start-opener.json';
/** `suveren-gateway open` launches the browser at once. */
export const OPENER_TTL_MS = 2 * 60_000;
const MAX_ENTRIES = 10;

const sha = (t) => createHash('sha256').update(t, 'utf8').digest('hex');

function readEntries(dataDir, now) {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, OPENER_FILE), 'utf8'));
    if (raw?.v !== 1 || !Array.isArray(raw.entries)) return [];
    return raw.entries.filter((e) => typeof e?.h === 'string' && /^[0-9a-f]{64}$/.test(e.h) && Number.isFinite(e.exp) && e.exp > now);
  } catch { return []; }
}

function writeEntries(dataDir, entries) {
  const p = join(dataDir, OPENER_FILE);
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ v: 1, entries }), { mode: 0o600 });
  renameSync(tmp, p);
}

/** Make an opener valid for `ttlMs`; returns the token (for the address only). */
export function writeOpener(dataDir, ttlMs = OPENER_TTL_MS, now = Date.now()) {
  const token = randomBytes(24).toString('base64url');
  const entries = readEntries(dataDir, now).slice(-(MAX_ENTRIES - 1));
  entries.push({ h: sha(token), exp: now + ttlMs });
  writeEntries(dataDir, entries);
  return token;
}

/** Is `token` a valid opener? Used up on the first match, also when it matches. */
export function consumeOpener(dataDir, token, now = Date.now()) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(token)) return false;
  const entries = readEntries(dataDir, now);
  const h = sha(token);
  const i = entries.findIndex((e) => e.h === h);
  if (i < 0) return false;
  entries.splice(i, 1);
  try { writeEntries(dataDir, entries); } catch { return false; } // never accept a token that cannot be used up
  return true;
}
