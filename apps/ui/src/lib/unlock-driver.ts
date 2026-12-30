/**
 * Unlock the gateway (screen 4) and what follows: the page session, then the sign-in to the account.
 *
 * DEC-66 and DEC-92: Touch ID opens the gateway AND the page (PLATFORM_UNLOCK_OPENS_PAGE_SESSION is true since
 * 2026-11-20); the password stays below it as the fallback, and is the way in where Touch ID is missing. The driver
 * still handles a control plane that answers `sessionOpened: false` (the constant off): then it asks for the password.
 */

import { Driver } from './driver';
import type { DeviceClient } from './device-client';
import { afterUnlock } from './access';
import { hasOpener, takeOpener } from './start-claim';
import { T, textForCode, isSilentCode, touchStartRefusal } from './device-texts';
import { setHelperPlatform } from '@suveren/approval-card/lib/platform-words';

export type UnlockPhase = 'form' | 'signing-in' | 'sign-in-failed' | 'account-key' | 'done';

export interface UnlockState {
  phase: UnlockPhase;
  busy: boolean;
  touchBusy: boolean;
  /** Touch ID unlock is on for this gateway AND this browser may ask for a touch (it signed in here with the password before). */
  touchAvailable: boolean;
  /** The vault is open (a touch worked) but the page has no session: only the password opens it. */
  passwordOnly: boolean;
  /** Touch ID unlock is on for this gateway, but this browser may not ask for a touch (not known here, no opener left):
   *  the screen says how to get it (text round item 23). */
  touchNotHere?: boolean;
  error?: string;
  /** Which button the error answers: it is drawn right above that button (owner, 2026-12-30). Unset: the password's. */
  errorFrom?: 'touch' | 'password';
  /** The reason the last page session ended, shown above the form (items 89 to 91, 88). */
  notice?: string;
  /** DEC-98: the screen knows whether Touch ID is on and why the page is locked. Until then it shows its skeleton, so
   *  the Touch ID button and the reason never pop in after the first paint. */
  ready: boolean;
  /** The gateway was locked while it ran (a Logout, an ended session), not just started: "the gateway is locked", not "the computer restarted". */
  lockedThisRun?: boolean;
}

export interface UnlockDeps {
  client: DeviceClient;
  /** The page has its session token: keep it in memory. */
  onSession: (token: string) => void;
  /** Signed in by the device key: read the person, enter the app. Resolves false when the person could not be read. */
  onIn: () => Promise<boolean>;
  /** No device key on this computer: the account-key sign-in follows inside the page session. */
  onAccountKey: () => void;
}

export class UnlockDriver extends Driver<UnlockState> {
  /** The gateway's `touchHere`: false where this browser never signed in here with the password (an older gateway: unknown). */
  private touchHere: boolean | undefined;
  /**
   * A touch on this screen did not start (the helper could not be used). A single-use opener that press carried is used up by the
   * gateway all the same, so the next press is refused as `touch_not_here`: the screen then keeps saying the touch did not start,
   * never that Touch ID "is not offered in this browser" (owner, 2026-12-30).
   */
  private touchStartFailed = false;
  constructor(private readonly d: UnlockDeps, notice?: string) {
    super({ phase: 'form', busy: false, touchBusy: false, touchAvailable: false, passwordOnly: false, ready: false, ...(notice ? { notice } : {}) });
  }

  async init(): Promise<void> {
    const [r, v] = await Promise.all([this.d.client.platformStatus(), this.d.client.vaultState()]);
    // DEC-95: say the real reason. A session-end notice (idle, 12 h, lock, sleep, user switch) stays as it is. Without
    // one, an OPEN vault means only this page lost its session (a reload, a new tab), never "the computer restarted";
    // a locked vault (or no answer) keeps the restart text.
    const pageOnly = !this.state.notice && v.ok && v.data?.vaultUnlocked === true;
    // Approved copy B3: the restart sentence only when the gateway has not been locked since it started.
    const lockedThisRun = v.ok && v.data?.vaultUnlocked === false && v.data.lockedThisRun === true;
    // The gateway's own OS names the button ("Unlock with Touch ID" or "with Windows Hello"), never the browser's user agent.
    if (r.ok) setHelperPlatform((r.data as { platform?: unknown }).platform);
    this.touchHere = r.ok ? r.data.touchHere : undefined;
    // A browser not known here may still ask for ONE touch with the single-use opener `suveren-gateway open` or the
    // "unlock me" notification put in the address: after the update to 0.59 no browser is known, and a person who only
    // ever used Touch ID must not be locked out of their own page.
    const touchOn = r.ok && r.data.unlockEnabled === true;
    const notHere = touchOn && r.data.touchHere === false && !hasOpener();
    this.set({ ...this.state, ready: true, touchAvailable: touchOn && !notHere, ...(notHere ? { touchNotHere: true } : {}), ...(pageOnly ? { notice: T.pageNeedsUnlock } : {}), ...(lockedThisRun ? { lockedThisRun } : {}) });
  }

  async withPassword(password: string): Promise<void> {
    if (this.state.busy || !password) return;
    this.set({ ...this.state, busy: true, error: undefined });
    const r = await this.d.client.unlock(password);
    if (!r.ok) {
      this.set({ ...this.state, busy: false, error: textForCode(r.code, { screen: 'unlock', retryAfterSeconds: r.retryAfterSeconds }), errorFrom: 'password' });
      return;
    }
    this.d.onSession(r.data.sessionToken);
    this.set({ ...this.state, busy: false, notice: undefined, passwordOnly: false });
    await this.afterSession();
  }

  async withTouch(): Promise<void> {
    if (this.state.touchBusy || this.state.busy) return;
    this.set({ ...this.state, touchBusy: true, error: undefined });
    // The opener only where the browser is not known (it is used up by the gateway, whether or not the touch happens).
    const opener = this.touchHere === false ? takeOpener() ?? undefined : undefined;
    let openerSent = opener !== undefined;
    let r = await this.d.client.unlockPlatform(opener);
    // Forgotten here since the screen was drawn (the password changed elsewhere, 30 days passed): the opener, once.
    if (!r.ok && r.code === 'touch_not_here' && !opener && hasOpener()) { openerSent = true; r = await this.d.client.unlockPlatform(takeOpener() ?? undefined); }
    if (!r.ok) {
      // Not a browser that signed in here with the password (finding 1b): no prompt was shown; the password is the way in.
      if (r.code === 'touch_not_here') {
        // After a touch that did not start, this is the used-up opener, not a browser that never signed in: no second claim.
        if (this.touchStartFailed) { this.set({ ...this.state, touchBusy: false, touchAvailable: false, error: T.touchNotStarted, errorFrom: 'touch' }); return; }
        this.set({ ...this.state, touchBusy: false, touchAvailable: false, touchNotHere: true });
        return;
      }
      // No prompt was shown (no helper, refused, did not start): never silent. The button stays where another press can work (a
      // browser known here); after a press that used up this browser's single-use opener it goes at once (no press could work any
      // more), and the words then sit above the password field.
      if (touchStartRefusal(r)) {
        this.touchStartFailed = true;
        this.set({ ...this.state, touchBusy: false, touchAvailable: this.state.touchAvailable && !openerSent, error: T.touchNotStarted, errorFrom: 'touch' });
        return;
      }
      // The opener is used up by the gateway whether or not the touch happened: after any other refusal of such a press, no touch can
      // work in this browser now. The button goes, and the words never invite another touch (approved item 24: "… Type your password.").
      if (openerSent && !isSilentCode(r.code)) {
        const again = r.code === 'cancelled' || r.code === 'not_recognised' || r.code === 'interaction_required';
        this.set({ ...this.state, touchBusy: false, touchAvailable: false, error: again ? T.touchCannot : textForCode(r.code, { screen: 'unlock', retryAfterSeconds: r.retryAfterSeconds }), errorFrom: 'touch' });
        return;
      }
      if (isSilentCode(r.code)) {
        // No message: the person's way on is the password (the vault may already be open).
        this.set({ ...this.state, touchBusy: false, touchAvailable: r.code === 'already_unlocked' ? false : this.state.touchAvailable, passwordOnly: r.code === 'already_unlocked' ? true : this.state.passwordOnly, notice: r.code === 'already_unlocked' ? T.sessionClosed : this.state.notice });
        return;
      }
      this.set({ ...this.state, touchBusy: false, error: textForCode(r.code, { screen: 'unlock', retryAfterSeconds: r.retryAfterSeconds }), errorFrom: 'touch' });
      return;
    }
    if (r.data.sessionOpened && r.data.sessionToken) {
      this.d.onSession(r.data.sessionToken);
      this.set({ ...this.state, touchBusy: false, notice: undefined, passwordOnly: false });
      await this.afterSession();
      return;
    }
    // The vault is open, the page has no session (PLATFORM_UNLOCK_OPENS_PAGE_SESSION is off): the password opens the page.
    this.set({ ...this.state, touchBusy: false, passwordOnly: true, notice: T.sessionClosed });
  }

  /** After a session exists: sign in to the account by the device key, or hand over to the account-key sign-in. */
  async afterSession(): Promise<void> {
    this.set({ ...this.state, phase: 'signing-in', error: undefined });
    const s = await this.d.client.status();
    if (!s.ok) {
      this.set({ ...this.state, phase: 'sign-in-failed', error: textForCode(s.code, { screen: 'signin' }) });
      return;
    }
    const next = afterUnlock(s.data);
    if (next === 'account-key') { this.set({ ...this.state, phase: 'account-key' }); this.d.onAccountKey(); return; }
    if (next === 'sign-in') {
      const r = await this.d.client.signIn();
      if (!r.ok) {
        this.set({ ...this.state, phase: 'sign-in-failed', error: textForCode(r.code, { screen: 'signin', retryAfterSeconds: r.retryAfterSeconds }) });
        return;
      }
    }
    if (!(await this.d.onIn())) {
      this.set({ ...this.state, phase: 'sign-in-failed', error: T.generic });
      return;
    }
    this.set({ ...this.state, phase: 'done' });
  }

  /** "Try again" after a sign-in that did not work. */
  retry(): Promise<void> {
    return this.afterSession();
  }
}
