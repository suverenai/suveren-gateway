import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeOpener, TOUCH_OPENER_DIR } from '../../../../bundle/lib/first-start-opener.mjs';

/** The start notification may be clicked a while after the gateway starts; its opener lasts this long (still single-use). */
export const NOTIFY_OPENER_TTL_MS = 10 * 60_000;

/**
 * `#open=TOKEN` for the address the start notification opens (also to resume a start), or '' when no code waits. A
 * single-use opener, never the setup code: the address is handed to other programs (terminal-notifier, the browser).
 */
export function firstStartFragment(dataDir: string): string {
  try {
    const code = readFileSync(join(dataDir, 'first-start-claim'), 'utf8').trim();
    if (!/^[A-Za-z0-9-]{4,40}$/.test(code)) return '';
    return `#open=${writeOpener(dataDir, NOTIFY_OPENER_TTL_MS)}`;
  } catch { return ''; }
}

/**
 * `#open=TOKEN` for the "unlock me" notification of a gateway that is set up with Touch ID / Windows Hello unlock on: a
 * single-use opener for ONE touch in the browser it opens, also one that never signed in there with the password (after
 * the update to 0.59 every browser). Without it a person who only ever used Touch ID and forgot the password was locked
 * out. '' if it cannot be written.
 */
export function touchUnlockFragment(dataDir: string): string {
  try { return `#open=${writeOpener(dataDir, NOTIFY_OPENER_TTL_MS, Date.now(), TOUCH_OPENER_DIR)}`; } catch { return ''; }
}
