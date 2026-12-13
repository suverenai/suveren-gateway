import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeOpener, OPENER_TTL_MS } from './first-start-opener.mjs';

/**
 * `#claim=CODE` while a first-start code waits (the control plane writes it, owner-only, beside the vault); the page reads it so
 * nobody types it. Empty when no code waits: the control plane removes the file once no start session can open any more
 * (after the unlock password, or on a start that finds the gateway claimed). A gateway claimed by a Connect whose page was
 * closed before the password keeps the code: the same code resumes it.
 */
export function claimFragment(dataDir) {
  try {
    const code = readFileSync(join(dataDir, 'first-start-claim'), 'utf8').trim();
    return /^[A-Za-z0-9-]{4,40}$/.test(code) ? `#claim=${code}` : '';
  } catch { return ''; }
}

/**
 * `#open=TOKEN` for an address handed to ANOTHER program (the browser via open/xdg-open/start): a single-use opener that
 * lasts minutes, never the setup code itself, which must not appear on any command line. '' when no code waits.
 */
export function openerFragment(dataDir, ttlMs = OPENER_TTL_MS) {
  if (!claimFragment(dataDir)) return '';
  try { return `#open=${writeOpener(dataDir, ttlMs)}`; } catch { return ''; }
}
