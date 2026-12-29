/**
 * Rate limit for the places the unlock password is tried. One instance for the
 * unlock, change and confirmation; the password check that signs approvals has
 * its own (device-keys-mount.ts, A2-2). Not one per address: every caller
 * arrives from this machine, so an address means nothing.
 *
 * What it cannot stop: POST /unlock needs no page session, so any local program
 * can keep this limiter locked (one wrong try at each expiry renews the wait and
 * the fade never starts). It then blocks unlock by password, password changes,
 * password confirmations, the Touch ID / Windows Hello switch and starting over;
 * never Touch ID unlock or an approval in a session already open.
 *
 * An attempt is counted BEFORE the password is checked (scrypt is slow, and
 * parallel guesses must not all be free), and forgiven on success. After
 * FREE_ATTEMPTS failures in a row the next attempts are refused without being
 * checked at all, for a time that doubles with each further failure.
 */

export const FREE_ATTEMPTS = 5;
export const BASE_LOCKOUT_MS = 30_000;
export const MAX_LOCKOUT_MS = 15 * 60_000;
/** A quiet period this long, with no failure, forgets earlier failures. */
export const DECAY_MS = 30 * 60_000;

export type AttemptResult =
  | { allowed: true; forgive: () => void }
  | { allowed: false; retryAfterSeconds: number };

export class UnlockLimiter {
  private failures = 0;
  private blockedUntil = 0;
  private lastFailureAt = 0;
  /** Counts every begin() and succeed(): a forgiven attempt can tell whether anything else happened since. */
  private epoch = 0;
  /** The epoch of the last succeed(): an attempt that began before it must not touch what was counted after it. */
  private successEpoch = 0;
  private readonly now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
  }

  /** Call before checking a password. */
  begin(): AttemptResult {
    const t = this.now();
    if (t < this.blockedUntil) return { allowed: false, retryAfterSeconds: Math.ceil((this.blockedUntil - t) / 1000) };
    const before = { failures: this.failures, blockedUntil: this.blockedUntil, lastFailureAt: this.lastFailureAt };
    // Failures fade after a quiet period, so a stray wrong password last week
    // does not count against the person today (and a local process that provokes
    // failures can only ever cost the wait, never lock the owner out for good).
    if (this.failures > 0 && t - this.lastFailureAt >= DECAY_MS) this.failures = 0;
    this.lastFailureAt = t;
    // Counted as a failure until it succeeds, so parallel guesses all count.
    this.failures++;
    // The FREE_ATTEMPTS-th attempt is still allowed; the next one is not.
    if (this.failures >= FREE_ATTEMPTS) {
      const wait = Math.min(BASE_LOCKOUT_MS * 2 ** (this.failures - FREE_ATTEMPTS), MAX_LOCKOUT_MS);
      this.blockedUntil = t + wait;
    }
    const mine = ++this.epoch;
    let done = false;
    return { allowed: true, forgive: () => { if (!done) { done = true; this.undo(mine, before); } } };
  }

  /**
   * This attempt never reached a password check (the request was refused first: a step already running, a re-key
   * unfinished, ...): leave the limiter as if it had never happened. Nothing else began or succeeded since: the state
   * from before it is put back exactly (count, wait, and the clock that makes old failures fade). Something did: only
   * this one attempt is taken back, so failures counted by other requests are never lowered.
   */
  private undo(mine: number, before: { failures: number; blockedUntil: number; lastFailureAt: number }): void {
    if (this.epoch === mine) {
      this.failures = before.failures;
      this.blockedUntil = before.blockedUntil;
      this.lastFailureAt = before.lastFailureAt;
      return;
    }
    if (this.successEpoch > mine) return;   // a success since forgot everything this attempt belonged to
    if (this.failures === 0) return;
    this.failures--;
    this.blockedUntil = this.failures >= FREE_ATTEMPTS
      ? this.lastFailureAt + Math.min(BASE_LOCKOUT_MS * 2 ** (this.failures - FREE_ATTEMPTS), MAX_LOCKOUT_MS)
      : 0;
  }

  /** The password was right. */
  succeed(): void {
    this.successEpoch = ++this.epoch;
    this.failures = 0;
    this.blockedUntil = 0;
  }
}
