import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** `#claim=CODE` for the address that opens the first-start page, or '' when no code waits (see first-start.ts CLAIM_FILE). */
export function firstStartFragment(dataDir: string): string {
  try {
    if (existsSync(join(dataDir, 'first-start-claimed.json'))) return '';
    const code = readFileSync(join(dataDir, 'first-start-claim'), 'utf8').trim();
    return /^[A-Za-z0-9-]{4,40}$/.test(code) ? `#claim=${code}` : '';
  } catch { return ''; }
}
