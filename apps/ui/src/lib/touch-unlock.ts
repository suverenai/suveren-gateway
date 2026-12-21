/**
 * DEC-92: Touch ID opens the gateway page. On a computer where the native helper can make a Touch ID key, unlock by
 * Touch ID is turned on as part of the set-up, right after the unlock password is set (the password is in hand, the
 * page has its session): one call, and the helper asks for the touch(es) it needs. Never blocks the set-up: a
 * cancelled touch or a computer without Touch ID simply leaves the password as the way in, and Settings offers it later.
 */
import type { DeviceClient } from './device-client';

export type TouchUnlockOutcome = 'on' | 'already-on' | 'unavailable' | 'skipped';

/** The outcome, and for 'skipped' the refusal's code (the words come from textForCode, as in Settings). */
export interface TouchUnlockResult { outcome: TouchUnlockOutcome; code?: string; retryAfterSeconds?: number }

/**
 * `retry`: the person pressed "Try again" on the screen that says it is not on yet. Then nothing is silent any more:
 * a capabilities call that fails (session ended, gateway unreachable) or a helper that is gone stays on the screen
 * with its reason, never goes on as if all were well.
 */
export async function turnOnTouchUnlock(client: Pick<DeviceClient, 'platformCapabilities' | 'enablePlatform'>, password: string, opts: { retry?: boolean } = {}): Promise<TouchUnlockResult> {
  const caps = await client.platformCapabilities();
  if (!caps.ok) return opts.retry ? { outcome: 'skipped', code: caps.code, retryAfterSeconds: caps.retryAfterSeconds } : { outcome: 'unavailable' };
  if (caps.data.available !== true) return opts.retry ? { outcome: 'skipped', code: 'helper_unavailable' } : { outcome: 'unavailable' };
  if (caps.data.unlockEnabled) return { outcome: 'already-on' };
  const r = await client.enablePlatform(password);
  return r.ok ? { outcome: 'on' } : { outcome: 'skipped', code: r.code, retryAfterSeconds: r.retryAfterSeconds };
}

/**
 * After the set-up step: only 'skipped' (this computer has it, turning it on did not succeed) holds the person on the
 * screen with the message. 'unavailable' stays silent; 'on' and 'already-on' carry on.
 */
export function touchNeedsNotice(result: TouchUnlockResult): boolean {
  return result.outcome === 'skipped';
}

/** Codes after which another try cannot work (the limiter, no helper, a session that ended): only Continue is offered. */
const NO_RETRY = new Set(['too_many_attempts', 'rate_limited', 'helper_unavailable', 'no_helper', 'no_biometry', 'key_invalid', 'check_invalid', 'hello_not_deterministic',
  'unauthorized', 'session_idle', 'session_expired', 'session_missing', 'session_invalid', 'locked', 'no_password', 'origin_refused', 'not_local']);
export function retryCanWork(code: string | undefined): boolean {
  return !code || !NO_RETRY.has(code);
}
