/**
 * Set up this computer (device-keys plan step 6; DEC-91: Connect, the master code on one screen, done). The page
 * asks for no name: the gateway names the device after this computer. The master code comes from `setup/start`
 * (the one place the control plane ever sends it); it is made when the set-up begins but kept unseen in memory until
 * Connect worked, and dropped the moment the set-up finishes, is cancelled or the page is left.
 *
 * Order on the wire: start → connect → poll until ready → [code, ticked "written down", on one screen] → finish.
 * `finish` is last so "Cancel set-up. This code stops working." (item 45) is true: until then nothing is stored.
 */

import { Driver } from './driver';
import { DeviceClient, type ConnectAccount, type Result } from './device-client';
import { PW, T, textForCode } from './device-texts';

export type SetupState =
  /** Before the set-up has begun (or after a cancel): the gateway is asked to begin it. */
  | { step: 'start'; busy: boolean; error?: string; /** A computer without Touch ID: the person types the unlock password first; nothing begins before it. */ needsPassword?: boolean; /** An Apple silicon Mac without Touch ID right now: the person first chooses the unlock password; nothing begins before. */ offerPasswordChoice?: boolean }
  /**
   * A set-up was started earlier and its master code is gone (shown once): it can only be cancelled. `restart`: the
   * account is already connected (DEC-93, the page was closed at the master code), so one press cancels it and shows a new code.
   */
  | { step: 'stuck'; busy: boolean; error?: string; restart?: boolean }
  | { step: 'connect'; busy: boolean; error?: string; setupId: string }
  | { step: 'waiting'; setupId: string; error?: string }
  /** The master code, "I have written it down" and the keep-your-AI-away notice on one screen; finish needs the tick. */
  | { step: 'code'; setupId: string; account?: ConnectAccount; checked: boolean; busy: boolean; error?: string }
  | { step: 'connected'; account?: ConnectAccount; signedIn: boolean; error?: string; busy: boolean };

export interface SetupDeps {
  client: DeviceClient;
  /** Opens suveren.ai in the person's browser. */
  open: (url: string) => void;
  /** Whether this computer can make a check key (Touch ID). Asked of the gateway, never guessed; read when Continue is pressed. */
  wantCheckKey?: () => boolean;
  /** Whether the check key made here will be a password check (`newCheckWith === 'password'`): the unlock password is typed first and sent. */
  passwordCheck?: () => boolean;
  /** An Apple silicon Mac without Touch ID right now (`passwordChoice`): the unlock password is offered, begun only by `choosePassword()`. */
  passwordChoice?: () => boolean;
}

export class SetupDriver extends Driver<SetupState> {
  /** The master code of the started set-up. Never in the state, never in a log. */
  private code: string | null = null;
  private polling = false;
  /** DEC-93: Connect already ran in the one-time start access, before the vault existed; set-up goes straight to the code. */
  private preConnected: ConnectAccount | undefined;
  /** The person pressed "Use my unlock password" (an explicit choice; sent as `checkWith: 'password'`). */
  private chose = false;

  constructor(private readonly d: SetupDeps, initial: SetupState = { step: 'start', busy: false }) {
    super(initial);
  }

  /** The code for the one screen that shows it. */
  recoveryCode(): string | null { return this.code; }

  /** Drop the code (the flow ended or the page is left). */
  dispose(): void { this.code = null; }

  private fail<T>(r: Result<T>, screen: 'setup' | 'connect', check?: 'password'): string {
    if (r.ok) return '';
    return textForCode(r.code, { screen, retryAfterSeconds: r.retryAfterSeconds, ...(check ? { check } : {}) });
  }

  /** Mount: a set-up the gateway still holds from before (its code is not recoverable). */
  async resume(): Promise<void> {
    const s = await this.d.client.status();
    if (s.ok) this.preConnected = s.data.preConnected;
    if (s.ok && s.data.setupPending) {
      // The page was closed at the master code after the start access: the account is connected, only the code is lost.
      if (this.preConnected) { this.set({ step: 'stuck', busy: false, restart: true }); return; }
      this.set({ step: 'stuck', busy: false, error: T.setupUnfinished });
      return;
    }
    // Nothing started: begin at once, so the first thing the person sees is Connect (DEC-91).
    if (s.ok && !s.data.setUp) {
      // A computer whose check is the unlock password: ask for it first, begin once it is typed (never on mount).
      if (this.d.passwordChoice?.() && !this.d.passwordCheck?.()) { this.set({ step: 'start', busy: false, offerPasswordChoice: true }); return; }
      if (this.d.passwordCheck?.()) { this.set({ step: 'start', busy: false, needsPassword: true }); return; }
      await this.begin();
    }
  }

  /** The person pressed "Use my unlock password": from here on exactly a password computer (the field first, nothing sent yet). */
  choosePassword(): void {
    const st = this.state;
    if (st.step !== 'start' || st.busy || !st.offerPasswordChoice) return;
    this.chose = true;
    this.set({ step: 'start', busy: false, needsPassword: true });
  }

  /** Begin the set-up: the gateway makes the keys and the master code (kept unseen) and names the device itself. */
  async begin(password?: string): Promise<void> {
    const st = this.state;
    if (st.step !== 'start' || st.busy) return;
    if (st.offerPasswordChoice) return;   // the person has not chosen the unlock password yet: nothing is sent
    const byPassword = this.d.passwordCheck?.() === true || this.chose;
    const needsPassword = byPassword ? { needsPassword: true as const } : {};
    if (byPassword && !password) { this.set({ step: 'start', busy: false, ...needsPassword, error: PW.required }); return; }
    this.set({ step: 'start', busy: true, ...needsPassword });
    // The password goes in this one request body and is not kept here.
    const r = byPassword
      ? (this.chose ? await this.d.client.setupStart(undefined, true, password, 'password') : await this.d.client.setupStart(undefined, true, password))
      : await this.d.client.setupStart(undefined, this.d.wantCheckKey?.() ? true : undefined);
    if (!r.ok) {
      this.set({ step: 'start', busy: false, ...needsPassword, error: this.fail(r, 'setup', byPassword ? 'password' : undefined) });
      return;
    }
    this.code = r.data.recoveryCode;
    if (this.preConnected) {
      // DEC-93: the account is already connected (start access): the code is next, then finish posts the genesis.
      this.set({ step: 'code', setupId: r.data.setupId, account: this.preConnected, checked: false, busy: false });
      return;
    }
    this.set({ step: 'connect', busy: false, setupId: r.data.setupId });
  }

  // Screen 2b: Connect
  async connect(): Promise<void> {
    const st = this.state;
    if (st.step !== 'connect' || st.busy) return;
    this.set({ ...st, busy: true, error: undefined });
    const r = await this.d.client.connectStart(st.setupId);
    if (!r.ok) {
      this.set({ ...st, busy: false, error: this.fail(r, 'connect') });
      return;
    }
    this.d.open(r.data.authorizeUrl);
    this.set({ step: 'waiting', setupId: st.setupId });
  }

  /** One look at the browser step (the component calls this every couple of seconds while waiting). */
  async poll(): Promise<void> {
    const st = this.state;
    if (st.step !== 'waiting' || this.polling) return;
    this.polling = true;
    try {
      const r = await this.d.client.connectStatus(st.setupId);
      if (this.state !== st) return; // the person moved on meanwhile
      if (!r.ok) {
        this.set({ step: 'connect', busy: false, setupId: st.setupId, error: this.fail(r, 'connect') });
        return;
      }
      if (r.data.state === 'waiting') return;
      if (r.data.state === 'ready') {
        this.set({ step: 'code', setupId: st.setupId, account: r.data.account, checked: false, busy: false });
        return;
      }
      const code = r.data.state === 'expired' ? 'connect_timeout' : (r.data.code ?? 'connect_failed');
      this.set({ step: 'connect', busy: false, setupId: st.setupId, error: textForCode(code, { screen: 'connect', asCode: r.data.asCode }) });
    } finally {
      this.polling = false;
    }
  }

  /** Cancel while waiting or at the code screen (items 58, 45): the started set-up is dropped, the code with it. */
  async cancel(): Promise<void> {
    const r = await this.d.client.setupCancel();
    if (!r.ok) {
      // Cancelled only once the gateway says so: otherwise the person stays where they are, with the reason.
      const st = this.state;
      if (st.step === 'connected') return;
      this.set({ ...st, error: this.fail(r, 'setup') } as SetupState);
      return;
    }
    this.code = null;
    this.set({ step: 'start', busy: false, ...(this.d.passwordCheck?.() ? { needsPassword: true } : {}) });
  }

  /**
   * The stuck set-up of a connected account (`restart`): cancel it (its code, shown once, stops working) and begin
   * again at once, so the next screen is the new master code. Where the unlock password is asked first, that screen.
   */
  async restart(): Promise<void> {
    const st = this.state;
    if (st.step !== 'stuck' || st.busy || !st.restart) return;
    this.set({ ...st, busy: true, error: undefined });
    const r = await this.d.client.setupCancel();
    if (!r.ok) { this.set({ ...st, busy: false, error: this.fail(r, 'setup') }); return; }
    this.code = null;
    if (this.d.passwordChoice?.() && !this.d.passwordCheck?.() && !this.chose) { this.set({ step: 'start', busy: false, offerPasswordChoice: true }); return; }
    if (this.d.passwordCheck?.() || this.chose) { this.set({ step: 'start', busy: false, needsPassword: true }); return; }
    this.set({ step: 'start', busy: false });
    await this.begin();
  }

  /**
   * "Other ways to set up this computer" on the stuck set-up of a connected account: the started set-up is dropped first
   * (adding this computer from a device or a recovery refuse to begin while one is started; its code is lost anyway).
   * What the start access left (the enrolment code) is kept: it is cleared only when this computer has its chain.
   * True when the person may go on to the choices.
   */
  async leave(): Promise<boolean> {
    const st = this.state;
    if (st.step !== 'stuck' || st.busy || !st.restart) return false;
    this.set({ ...st, busy: true, error: undefined });
    const r = await this.d.client.setupCancel();
    if (!r.ok) { this.set({ ...st, busy: false, error: this.fail(r, 'setup') }); return false; }
    this.code = null;
    this.set({ ...st, busy: false });
    return true;
  }

  // Screen 3: the code stays on screen; the tick unlocks the finish button.
  toggleKept(checked: boolean): void {
    const st = this.state;
    if (st.step === 'code' && !st.busy) this.set({ ...st, checked });
  }

  /** Finish (only after the tick): the set-up is finished on the gateway (chain stored, signed in). */
  async finish(): Promise<void> {
    const st = this.state;
    if (st.step !== 'code' || st.busy || !st.checked) return;
    this.set({ ...st, busy: true, error: undefined });
    const r = await this.d.client.setupFinish(st.setupId);
    if (!r.ok) {
      this.set({ ...st, busy: false, error: this.fail(r, 'connect') });
      return;
    }
    this.code = null;
    this.set({
      step: 'connected',
      account: r.data.account ?? st.account,
      signedIn: r.data.signedIn,
      busy: false,
      ...(r.data.signedIn ? {} : { error: T.connectedSigninFailed }),
    });
  }

  /** Connected, but signing in did not work: try the sign-in again (item 65). */
  async retrySignIn(): Promise<void> {
    const st = this.state;
    if (st.step !== 'connected' || st.busy) return;
    this.set({ ...st, busy: true, error: undefined });
    const r = await this.d.client.signIn();
    if (r.ok) this.set({ ...st, busy: false, signedIn: true, error: undefined });
    else this.set({ ...st, busy: false, error: textForCode(r.code, { screen: 'signin', retryAfterSeconds: r.retryAfterSeconds }) });
  }
}
