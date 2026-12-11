import { lockedNotice, type LockedReason } from './locked-notice';
import { deviceKeysEnabled, controlPlaneHasPassword } from './device-decisions';

/** How long to wait before asking the control plane a second time (A3c: it may be starting or busy). */
export const ASK_AGAIN_MS = 300;

/**
 * Does the vault have an unlock password? Asked of the control plane, once more after a short wait when it does not answer.
 * Still no answer: yes. With device keys on the account-key text is never the fallback (approved copy A3c): the gateway is
 * then told as one opened with the unlock password.
 */
async function hasPasswordNow(wait: (ms: number) => Promise<void>): Promise<boolean> {
  const first = await controlPlaneHasPassword();
  if (first !== undefined) return first;
  await wait(ASK_AGAIN_MS);
  const second = await controlPlaneHasPassword();
  return second ?? true;
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** False when no Authority Server is set for this gateway (bin/http.ts says so once at start). */
let asConfigured = true;
export function setAsConfigured(value: boolean): void {
  asConfigured = value;
}

/**
 * The locked notice for the agent, as it is true right now. Device keys on: the unlock password (or Touch ID on a Mac) when one is
 * set, "finish setting it up" when none is set yet; asked of the control plane. Device keys off: the account key, as before, and
 * the control plane is not asked. `asUrl` names the Authority Server in the reconnecting notice.
 */
export async function lockedNoticeNow(
  action: string | undefined,
  reason: LockedReason = 'restart',
  asUrl?: string,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<string> {
  // No Authority Server set: that is the one thing to say, whatever else the lock state is.
  if (!asConfigured) return lockedNotice(action, 'as-not-configured', process.env, false, {});
  const asks = (reason === 'restart' || reason === 'locked') && deviceKeysEnabled();
  const hasPassword = asks ? await hasPasswordNow(wait) : false;
  return lockedNotice(action, reason, process.env, hasPassword, { asUrl });
}
