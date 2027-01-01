/**
 * What an agent is told when the gateway is running but LOCKED.
 *
 * Four ways to end up here, and they need different explanations:
 *
 *  - **'restart' (default)** — the gateway always boots locked; nothing on
 *    the machine can decrypt the vault without the person. Autostart makes
 *    that state far more common: after a reboot the gateway comes back up,
 *    binds its port, and answers happily, while being unable to read a
 *    single mandate.
 *  - **'expired'** — a session that WAS active ended: the Authority Server's
 *    session lasts 30 days, or was revoked (suspension, deletion, key
 *    change). The gateway locks itself the moment it learns this, exactly
 *    like logout — so the agent must never keep reporting "no authority" in
 *    words that suggest nothing was ever granted.
 *  - **'as-key-mismatch'** — the Authority Server at the configured URL
 *    presented a signing key that does not match the one pinned at pairing
 *    (as-pairing.ts). Telling the agent "your sign-in ended, sign in again"
 *    here would be actively misleading: signing in again is REFUSED (409) —
 *    see auth.ts — until an operator resolves the mismatch.
 *  - **'as-tls-mismatch'** — opt-in TLS pinning (`config set pin-tls on`,
 *    as-tls-pin.ts) is enabled, and a connection to the Authority Server
 *    presented a TLS certificate whose public key does not match the one
 *    pinned at pairing. Caught at the transport layer — before any
 *    application-level signature check — so this can happen even for a call
 *    that would otherwise never reach the key-mismatch case above. Same fix
 *    as key-mismatch: an operator must resolve it; signing in again is
 *    refused until they do.
 *  - **'as-url-changed'** — the resolved Authority Server URL no longer
 *    matches the one this gateway was paired with; re-pairing (a fresh
 *    sign-in against the new server) is exactly what's needed here, unlike
 *    the key-mismatch case.
 *  - **'locked'** — Logout was pressed on the gateway page (control plane
 *    POST /auth/logout). Nothing ended on its own; the person locked it.
 *  - **'reconnecting'** — device keys: the gateway's device session at the
 *    Authority Server ended (a 401, or the token ran out while it could not
 *    renew), but the vault is still OPEN and the gateway signs in again by its
 *    own key. Nothing is locked, so the AI must not send the person to unlock.
 *  - **'device-refused'** — device keys: the vault is open, but the Authority
 *    Server refused this computer's sign-in for good (refused, chain invalid,
 *    device removed) or the sign-in cannot work (key or chain does not fit).
 *    It will not come back by itself; the page shows what to do.
 *  - **'device-alarm'** — device keys: the vault is open, but THIS gateway
 *    refused the Authority Server: the list of the person's devices it showed
 *    is older than the one this gateway verified (rolled back) or another one
 *    (forked). Not a network problem; trying again will not help.
 *  - **'as-not-configured'** — no Authority Server is set for this gateway
 *    (there is no default). Nothing can be signed in to until someone sets
 *    one on the computer; unlocking or signing in would not help.
 *  - **'managed-wrong-team'** — WS4 (work-plan "Added 2026-10-11 — an
 *    account is Personal OR in one team"): IT policy locks this gateway to
 *    one team, and the signed-in account's active workspace is no longer
 *    that team (it left, or was removed, while signed in). Signing in again
 *    is refused for the same reason until the account is back in the team.
 *
 * Before any of these existed, this state was reported as "No authorizations
 * found" — indistinguishable from a correctly configured gateway belonging to
 * someone who has not set anything up. The agent would confidently tell the
 * user they had no authority, and the user would go and create one, when
 * what they needed was to sign in (again). A wrong answer stated confidently,
 * which is worse than an error.
 *
 * Autostart and session expiry both make this QUIETER, not louder: a dead
 * gateway used to produce an obvious connection failure. Now it connects fine
 * and simply has no authority. So the message has to carry the whole
 * explanation and the fix.
 */

import { unlockWith } from '../../../../bundle/lib/unlock-words.mjs';
import { asHostOf as asHostOfUrl, asHostText } from '../../../../bundle/lib/as-host-words.mjs';
import { onOwnServer, offOwnServer } from './own-server-admin';

/** Why the gateway is locked right now. */
export type LockedReason = 'restart' | 'expired' | 'locked' | 'reconnecting' | 'device-refused' | 'device-alarm' | 'as-key-mismatch' | 'as-tls-mismatch' | 'as-url-changed' | 'managed-wrong-team' | 'as-not-configured';

/** Where the notice is read: the OS (for `[unlock]`) and the Authority Server's address (for its host). */
export interface NoticeContext {
  platform?: string;
  asUrl?: string;
}

/** The words for an Authority Server whose address is not known (approved, 2026-12-11). Never a server's name. */
export const NEUTRAL_AS_NAME = 'the Authority Server';

/**
 * The Authority Server's host as the person knows it: its host name (`suveren.ai` for the hosted server however it is
 * written, when that is the one set). Without a usable address: the neutral words, never a server's name.
 */
export function asHostOf(url: string | undefined): string {
  return asHostOfUrl(url) ?? NEUTRAL_AS_NAME;
}

/** A sentence that starts with a host: the neutral words get a capital letter there. */
const sentenceStart = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** The page's port, for a person who cannot find it. The AI never gets the page's address. */
export function uiPort(): string {
  // The page is served by the control plane in an install; under `pnpm dev` Vite serves it on its own port.
  return process.env.SUVEREN_UI_PORT ?? process.env.SUVEREN_CP_PORT ?? '3400';
}

/** How the gateway can be opened, as far as the notice needs it. */
type UnlockWay = 'api-key' | 'password' | 'not-set-up';

const LOCKED_LEAD =
  ` Suveren gateway is running but LOCKED, so it cannot read any ` +
  `mandates or credentials.\n\n` +
  `This is not the same as having no mandates — yours are on disk, ` +
  `encrypted, and unreadable until someone unlocks them.\n\n`;

function bootLockedNotice(what: string, way: UnlockWay, platform: string, host: string | null): string {
  if (way === 'password') {
    // Device keys on: the person unlocks with the unlock password (or Touch ID on a Mac), never the account key.
    return (
      `${what}${LOCKED_LEAD}` +
      `TELL THE USER: open the Suveren Gateway page in your own browser and unlock it with ${unlockWith(platform)}. ` +
      `It starts locked after every restart; only the person can unlock it.`
    );
  }
  if (way === 'not-set-up') {
    // Device keys on, no unlock password yet: the page leads the person through the set-up.
    return `${what}${LOCKED_LEAD}TELL THE USER: open the Suveren Gateway page in your own browser and finish setting it up there.`;
  }
  return (
    `${what}${LOCKED_LEAD}` +
    asHostText(
      `TELL THE USER: open the Suveren Gateway page in your own browser and enter your Suveren API key to unlock ` +
        `the gateway. It boots locked by design after every restart; the key is ` +
        `never stored.`,
      host,
    )
  );
}

function logoutNotice(what: string, platform: string): string {
  return (
    `${what} Suveren gateway is locked because Logout was pressed on its page. Nothing ran and the mandates are safe. ` +
    `TELL THE USER: open the Suveren Gateway page in your own browser and unlock it with ${unlockWith(platform)}.`
  );
}

function reconnectingNotice(what: string, host: string): string {
  return (
    `${what} Suveren gateway cannot reach ${host} right now and is reconnecting by itself. Nothing ran. Try again in a minute. ` +
    `If it still fails, tell the user that Suveren cannot reach ${host} and ask them to check their internet connection. ` +
    `There is nothing to unlock.`
  );
}

function expiredSessionNotice(what: string): string {
  return (
    `${what} Suveren gateway's sign-in has ended (sign-ins last 30 days, or ` +
    `it was revoked), so it is now LOCKED.\n\n` +
    `TELL THE USER: open the Suveren Gateway page in your own browser and sign in again. ` +
    `Your mandates are safe; nothing ran.`
  );
}

// Approved by the owner word for word (review finding 3, 2026-11-30).
function deviceRefusedNotice(action: string | undefined, host: string): string {
  return (
    `${action ? `Cannot ${action}: ${host}` : sentenceStart(host)} no longer accepts this computer's sign-in. Nothing ran. ` +
    `TELL THE USER: open the Suveren Gateway page in your own browser; it shows what to do.`
  );
}

// The gateway refused the device chain the Authority Server showed (rolled back, forked); approved by the owner word for word
// (text round addendum 2, B1, Rec. B, 2026-12-30).
function deviceAlarmNotice(what: string, host: string): string {
  return (
    `${what} Suveren gateway does not trust ${host}'s answer about this person's devices, so it did not sign in. Nothing ran. ` +
    `TELL THE USER: open the Suveren Gateway page in your own browser; it shows what to do.`
  );
}

// The ended sign-in on a gateway with device keys; approved by the owner word for word (review finding 7, 2026-11-30).
function expiredDeviceKeysNotice(what: string, host: string, platform: string): string {
  return (
    `${what} Suveren gateway's sign-in to ${host} has ended. Nothing ran and the mandates are safe. ` +
    `TELL THE USER: open the Suveren Gateway page in your own browser, unlock it with ${unlockWith(platform)}, then press **Connect**.`
  );
}

function asKeyMismatchNotice(what: string): string {
  return (
    `${what} Suveren gateway is LOCKED because the Authority Server it is ` +
    `configured to use presented a signing key that does not match the one ` +
    `pinned when this gateway last signed in. This is NOT an ended sign-in — ` +
    `signing in again will be refused until the mismatch is resolved.\n\n` +
    `TELL THE USER: Nothing ran. The gateway is locked because the Authority Server's key is not the one this computer remembers: ` +
    `the server may have been set up again, or something else is answering at that address.` +
    onOwnServer('Their administrator, who runs the Authority Server, confirms whether the key changed on purpose. Only then is the old pairing cleared on this computer, and they sign in again.') +
    offOwnServer('They should not sign in again. Nothing was signed in, and no credentials were sent.')
  );
}

function asTlsMismatchNotice(what: string): string {
  return (
    `${what} Suveren gateway is LOCKED because a connection to the Authority Server presented a TLS ` +
    `certificate that does not match the one pinned when this gateway last signed in (opt-in pin-tls). ` +
    `This is NOT an ended sign-in — signing in again will be refused until the mismatch is resolved.\n\n` +
    `TELL THE USER: Nothing ran. The gateway is locked because the Authority Server's certificate is not the one this computer remembers: ` +
    `the server may have a new TLS key, or something else is answering at that address.` +
    onOwnServer('Their administrator, who runs the Authority Server, confirms whether the certificate changed on purpose. Only then is the old pairing cleared on this computer, and they sign in again.') +
    offOwnServer('They should not sign in again. Nothing was signed in, and no credentials were sent.')
  );
}

function asUrlChangedNotice(what: string): string {
  return (
    `${what} Suveren gateway is LOCKED because the Authority Server it points ` +
    `at has changed since it last signed in. Cached mandates from the old ` +
    `server were cleared.\n\n` +
    `TELL THE USER: open the Suveren Gateway page in your own browser and sign in again to pair with the new ` +
    `Authority Server.`
  );
}

// Approved wording, 2026-12-11 (no Authority Server set). Never the page's address: the person opens the page themselves.
function asNotConfiguredNotice(what: string): string {
  return (
    `${what} Suveren gateway has no Authority Server set, so it cannot sign in or read any mandates. Nothing ran. ` +
    `This is not a lock: unlocking or signing in will not help.\n\n` +
    `TELL THE USER: the gateway needs the address of the Authority Server it should use. Whoever runs the gateway ` +
    `sets it on this computer, or their IT does. The Suveren Gateway page, opened in their own browser, says how.`
  );
}

function managedWrongTeamNotice(what: string): string {
  return (
    `${what} Suveren gateway is LOCKED because it is set up by IT for one specific team, and the ` +
    `signed-in account is no longer in that team (it left, or was removed). This is NOT an ended ` +
    `sign-in — signing in again will be refused until the account is back in that team.\n\n` +
    `TELL THE USER: ask your IT administrator, or sign in with an account that is in the team this ` +
    `gateway is set up for on the Suveren Gateway page. Nothing ran while unsigned.`
  );
}

/**
 * The notice, addressed to the AGENT but written to be relayed verbatim to the
 * person — the agent is the only thing that can see this state, and the person
 * is the only one who can fix it.
 *
 * `hasPassword`: the vault has an unlock password. With device keys off it changes nothing: an API-key gateway keeps
 * its texts exactly, a Logout included (it says what it said before `locked` existed).
 */
export function lockedNotice(
  action?: string,
  reason: LockedReason = 'restart',
  env: NodeJS.ProcessEnv = process.env,
  hasPassword = false,
  ctx: NoticeContext = {},
): string {
  const what = action ? `Cannot ${action}: the` : 'The';
  const platform = ctx.platform ?? process.platform;
  const way: UnlockWay = env.SUVEREN_DEVICE_KEYS !== 'on' ? 'api-key' : hasPassword ? 'password' : 'not-set-up';
  switch (reason) {
    case 'expired': return way === 'api-key' ? expiredSessionNotice(what) : expiredDeviceKeysNotice(what, asHostOf(ctx.asUrl), platform);
    case 'device-refused': return deviceRefusedNotice(action, asHostOf(ctx.asUrl));
    case 'device-alarm': return deviceAlarmNotice(what, asHostOf(ctx.asUrl));
    case 'locked':
      if (way === 'api-key') return expiredSessionNotice(what);
      return way === 'password' ? logoutNotice(what, platform) : bootLockedNotice(what, way, platform, asHostOfUrl(ctx.asUrl));
    case 'reconnecting': return reconnectingNotice(what, asHostOf(ctx.asUrl));
    case 'as-key-mismatch': return asKeyMismatchNotice(what);
    case 'as-tls-mismatch': return asTlsMismatchNotice(what);
    case 'as-url-changed': return asUrlChangedNotice(what);
    case 'managed-wrong-team': return managedWrongTeamNotice(what);
    case 'as-not-configured': return asNotConfiguredNotice(what);
    default: return bootLockedNotice(what, way, platform, asHostOfUrl(ctx.asUrl));
  }
}
