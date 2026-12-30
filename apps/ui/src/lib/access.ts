/**
 * How this page gets in, decided from what the gateway says about itself (device-keys plan 7).
 *
 *  - `legacy`: SUVEREN_DEVICE_KEYS is off, or the vault has no unlock password. The page is exactly what it
 *    was: sign in with the account key (X-API-Key), no session header, EventSource for /events.
 *  - `password`: the vault has an unlock password. The page signs in with the password (or Touch ID) and holds a
 *    page-session token in memory; the account key is no credential for the gateway's own routes.
 *
 * Pure: the probe is passed in.
 */

import type { Result, PasswordStatus } from './device-client';
import { T, textForCode } from './device-texts';

/** What the page says when the gateway's sign-in ended (30 days, revoked) or it restarted, with device keys off (unchanged). */
export const SIGN_IN_ENDED = 'Your sign-in ended after 30 days or was revoked. Sign in again.';
export const RESTARTED_OR_ENDED = 'The gateway restarted or your sign-in ended. Sign in to unlock it.';

/**
 * The line on the sign-in page after the gateway locked itself. With device keys on there is no sign-in step: the
 * existing `T.locked` (approved copy B4) replaces the sign-in-ended sentences. Any other reason (a key or TLS mismatch, a
 * team change) keeps the gateway's own message; with device keys off everything stays as it was.
 */
export function sessionLockedText(deviceKeysOn: boolean, message: string | undefined, reason?: string): string {
  const signInEnded = !message || reason === 'expired' || message === SIGN_IN_ENDED || message === RESTARTED_OR_ENDED;
  if (deviceKeysOn && signInEnded) return T.locked;
  return message ?? SIGN_IN_ENDED;
}

export type Access = 'legacy' | 'password';

export interface AccessState {
  access: Access;
  /** The control plane runs with SUVEREN_DEVICE_KEYS=on (its password routes answer). */
  switchOn: boolean;
  passwordSet: boolean;
}

/** The state before the probe answered, and after one that failed: today's page. */
export const LEGACY: AccessState = { access: 'legacy', switchOn: false, passwordSet: false };

/** A 404 (switch off), a network failure or an unreadable answer all mean today's page: never a guess towards a password. */
export function accessFromProbe(probe: Result<PasswordStatus>): AccessState {
  if (!probe.ok) return LEGACY;
  // With the switch off the gateway's single-page fallback answers 200 with index.html for this path: the switch is
  // on only when the answer is JSON with a boolean `passwordSet`. Anything else is today's page.
  const passwordSet = (probe.data as { passwordSet?: unknown } | null)?.passwordSet;
  if (typeof passwordSet !== 'boolean') return LEGACY;
  return { access: passwordSet ? 'password' : 'legacy', switchOn: true, passwordSet };
}

/** After an unlock, what the page does next from the device status. */
export type AfterUnlock = 'in' | 'sign-in' | 'account-key';

export function afterUnlock(status: { setUp: boolean; signedIn: boolean }): AfterUnlock {
  if (!status.setUp) return 'account-key';
  return status.signedIn ? 'in' : 'sign-in';
}

/** Why the page session ended, as the sentence on the unlock screen (items 89 to 91, 88). */
export function sessionEndText(code: string | null | undefined): string | null {
  if (!code) return null;
  return textForCode(code, { screen: 'unlock' });
}

/** Whether the page offers the unlock password now (AppRoutes and AuthGuard). */
export function offerSetUp(state: AccessState, signedInByAccountKey: boolean): boolean {
  // A gateway with the switch on but no password offers the password once, after a sign-in; never forced, never in other modes.
  // "Not now" on the offer (text round item 5) keeps the account-key sign-in until the next sign-in.
  return state.switchOn && !state.passwordSet && signedInByAccountKey && !offerDeclined;
}

/** Set by "Not now" on the unlock-password offer; only in this tab's memory, cleared at sign-out so the next sign-in offers again. */
let offerDeclined = false;
export function declineSetUpOffer(): void { offerDeclined = true; }
export function resetSetUpOffer(): void { offerDeclined = false; }
