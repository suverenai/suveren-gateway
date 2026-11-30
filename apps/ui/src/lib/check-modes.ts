/**
 * How this computer gives a check (owner decision 2026-11-30): with Touch ID (a touch), with the unlock password typed again (a computer
 * without Touch ID), or not at all. The gateway says it at `/auth/platform/capabilities` (`checkWith`, `newCheckWith`); an older gateway
 * sends only `checkKey` / `available`, which read as Touch ID or none. `checkKey` itself keeps its meaning (a Touch ID check key).
 *
 * Pure: no React, no network.
 */
import type { CheckWith, PlatformCapabilities } from './device-client';

/**
 * `passwordChoice` is present (true) only where the person may CHOOSE the unlock password; see {@link passwordChoiceOf}.
 * `presenceForPassword` is present (true) where Windows Hello may stand in for typing the unlock password at a check (Windows, with
 * unlock by Windows Hello on); the password stays as the choice below it.
 */
export interface CheckModes { checkWith: CheckWith; newCheckWith: CheckWith; passwordChoice?: true; presenceForPassword?: true }

/** What the gateway said, with the older answer read as Touch ID or nothing. */
export function checkModesOf(caps: PlatformCapabilities | null | undefined): CheckModes {
  if (!caps) return { checkWith: null, newCheckWith: null };
  return {
    checkWith: caps.checkWith !== undefined ? caps.checkWith : caps.checkKey === true ? 'touch' : null,
    newCheckWith: caps.newCheckWith !== undefined ? caps.newCheckWith : caps.available === true ? 'touch' : null,
    ...(passwordChoiceOf(caps) ? { passwordChoice: true as const } : {}),
    // An older gateway does not send it: no Windows Hello offer.
    ...((caps as { presenceForPassword?: unknown }).presenceForPassword === true ? { presenceForPassword: true as const } : {}),
  };
}

/**
 * An Apple silicon Mac whose helper says it has no Touch ID right now: the gateway offers the unlock password as an explicit CHOICE
 * (`passwordChoice`), never by itself. Only the person's press on "Use my unlock password" starts it (`checkWith: 'password'`).
 */
export function passwordChoiceOf(caps: PlatformCapabilities | null | undefined): boolean {
  if (!caps || caps.passwordChoice !== true) return false;
  const newCheckWith = caps.newCheckWith !== undefined ? caps.newCheckWith : caps.available === true ? 'touch' : null;
  return newCheckWith === null;
}

/**
 * The "add a check key later" offer: only where this computer has NO check key of either kind (a computer that has one, a password
 * check key included, is refused by the gateway: `check_key_present`). Then Touch ID where it can be made (as before), or a password
 * check where this computer has no Touch ID.
 */
export function canAddCheckKey(caps: PlatformCapabilities | null | undefined): boolean {
  if (!caps) return false;
  const m = checkModesOf(caps);
  if (m.checkWith !== null) return false;
  if (m.newCheckWith === 'password' || passwordChoiceOf(caps)) return true;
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
