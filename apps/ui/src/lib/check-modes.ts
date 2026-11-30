/**
 * How this computer gives a check (owner decision 2026-11-30): with Touch ID (a touch), with the unlock password typed again (a computer
 * without Touch ID), or not at all. The gateway says it at `/auth/platform/capabilities` (`checkWith`, `newCheckWith`); an older gateway
 * sends only `checkKey` / `available`, which read as Touch ID or none. `checkKey` itself keeps its meaning (a Touch ID check key).
 *
 * Pure: no React, no network.
 */
import type { CheckWith, PlatformCapabilities } from './device-client';

export interface CheckModes { checkWith: CheckWith; newCheckWith: CheckWith }

/** What the gateway said, with the older answer read as Touch ID or nothing. */
export function checkModesOf(caps: PlatformCapabilities | null | undefined): CheckModes {
  if (!caps) return { checkWith: null, newCheckWith: null };
  return {
    checkWith: caps.checkWith !== undefined ? caps.checkWith : caps.checkKey === true ? 'touch' : null,
    newCheckWith: caps.newCheckWith !== undefined ? caps.newCheckWith : caps.available === true ? 'touch' : null,
  };
}

/** The "add a check key later" offer: Touch ID where it can be made and none exists (as before), or a password check where none exists yet. */
export function canAddCheckKey(caps: PlatformCapabilities | null | undefined): boolean {
  if (!caps) return false;
  const m = checkModesOf(caps);
  if (m.newCheckWith === 'password') return m.checkWith === null;
  return caps.available === true && caps.checkKey === false;
}

/**
 * Take the typed password out of its field: the value to send, and the field is cleared at once (after a success and after a failure
 * alike), so a password never stays on screen or in state after it was used.
 */
export function takePassword(value: string, clear: () => void): string {
  clear();
  return value;
}
