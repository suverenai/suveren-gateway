import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A short-lived, single-use OPENER for the first-start page (lib/first-start.ts in the control plane checks it).
 * `suveren-gateway open` and the start notification put `#open=TOKEN` in the address they hand to the browser, never the
 * setup code itself. The page exchanges it for a start session as soon as it loads.
 *
 * One file per opener, in an owner-only folder beside the vault, named after the token's SHA-256 and holding only its
 * end. Nothing is ever rewritten, so the CLI that makes an opener and the control plane that uses one never race:
 * making is a new file (exclusive create), using is a rename (only one rename of a file can succeed) and then a delete.
 * A used opener's file is gone, so it can never come back. The control plane removes the folder with the code.
 */
export const OPENER_DIR = 'first-start-openers';
/**
 * Openers for a TOUCH in a browser the gateway does not know yet (security review 1b: a touch opens the page only for a
 * browser that signed in with the password, routes/platform.ts). Only this OS user can make one (the data folder is
 * owner-only); another OS user, the case 1b closes, cannot. So after the update, or after 30 days away, a person who only
 * ever used Touch ID is not locked out: `suveren-gateway open` and the "unlock me" notification carry one. Their own
 * folder: a touch opener never opens a first start, and a first-start opener never asks for a touch.
 */
export const TOUCH_OPENER_DIR = 'touch-openers';
/** `suveren-gateway open` launches the browser at once. */
export const OPENER_TTL_MS = 2 * 60_000;

const sha = (t) => createHash('sha256').update(t, 'utf8').digest('hex');
const NAME = /^[0-9a-f]{64}\.json$/;

function readEnd(path) {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    return raw?.v === 1 && Number.isFinite(raw.exp) ? raw.exp : null;
  } catch { return null; }
}

/** Remove openers past their end (best effort; never one that is still valid). */
function prune(dir, now) {
  let names = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (!NAME.test(n)) continue;
    const end = readEnd(join(dir, n));
    if (end !== null && end <= now) { try { rmSync(join(dir, n), { force: true }); } catch { /* ignore */ } }
  }
}

/** Make an opener valid for `ttlMs`; returns the token (for the address only). */
export function writeOpener(dataDir, ttlMs = OPENER_TTL_MS, now = Date.now(), folder = OPENER_DIR) {
  const dir = join(dataDir, folder);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  prune(dir, now);
  const token = randomBytes(24).toString('base64url');
  writeFileSync(join(dir, `${sha(token)}.json`), JSON.stringify({ v: 1, exp: now + ttlMs }), { mode: 0o600, flag: 'wx' });
  return token;
}

/** Is `token` a valid opener right now? Changes nothing (a caller checks before counting an attempt, then consumes). */
export function openerValid(dataDir, token, now = Date.now(), folder = OPENER_DIR) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(token)) return false;
  const end = readEnd(join(dataDir, folder, `${sha(token)}.json`));
  return end !== null && end > now;
}

/** Is `token` a valid opener? Used up by the first caller that asks, whether or not it is still in time. */
export function consumeOpener(dataDir, token, now = Date.now(), folder = OPENER_DIR) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(token)) return false;
  const dir = join(dataDir, folder);
  const file = join(dir, `${sha(token)}.json`);
  const taken = `${file}.used-${process.pid}-${randomBytes(4).toString('hex')}`;
  try { renameSync(file, taken); } catch { return false; } // not there, or another caller took it first
  const end = readEnd(taken);
  try { rmSync(taken, { force: true }); } catch { /* the name no longer matches NAME: never read as an opener again */ }
  return end !== null && end > now;
}

/** Every opener goes (with the code they stand for). */
export function removeOpeners(dataDir, folder = OPENER_DIR) {
  try { rmSync(join(dataDir, folder), { recursive: true, force: true }); } catch { /* ignore */ }
}
