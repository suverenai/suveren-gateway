import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * `#claim=CODE` while a first-start code waits (the control plane writes it, owner-only, beside the vault); the page reads it so
 * nobody types it. Empty when the gateway is already claimed or no code waits.
 */
export function claimFragment(dataDir) {
  try {
    if (existsSync(join(dataDir, 'first-start-claimed.json'))) return '';
    const code = readFileSync(join(dataDir, 'first-start-claim'), 'utf8').trim();
    return /^[A-Za-z0-9-]{4,40}$/.test(code) ? `#claim=${code}` : '';
  } catch { return ''; }
}
