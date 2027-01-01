/**
 * Turn on Touch ID for approvals on a computer that was set up without it (device-keys plan 3.2, DEC-15, DEC-92, DEC-94).
 * The master code signs a root-signed `set` that names this computer and a NEW Touch ID key; touch 1 makes that key and
 * checks the entry; the person confirms by the email link in the same browser (like replacing the master code); then
 * touch 2 turns on unlocking with Touch ID with the unlock password. The codes are sent once and never kept here.
 */
import { Driver } from './driver';
import type { DeviceClient, HandoffStarted, Result } from './device-client';
import { cancelRefusedText, textForCode } from './device-texts';

export type CheckKeyState =
  | { step: 'form'; busy: boolean; error?: string; /** The error is `recovery_pending`: a Cancel button goes with it. */ pending?: boolean }
  | { step: 'touch-key' }
  /** A password check: the request is on its way (no touch to wait for). */
  | { step: 'waiting-start' }
  | { step: 'waiting'; recoveryId: string; confirmCode: string; byAdminCode?: boolean; error?: string; /** No hand-off known (the gateway restarted): nothing to poll, only Cancel. */ stale?: boolean }
  | { step: 'finishing' }
  /** After a resumed flow: the unlock password was never held, so it is asked for here, then used once. */
  | { step: 'unlock-password'; busy: boolean; error?: string }
  | { step: 'touch-unlock' }
  | { step: 'done'; unlockOn: boolean };

export interface CheckKeyDeps {
  client: Pick<DeviceClient, 'status' | 'checkKeySubmit' | 'checkKeyStatus' | 'checkKeyFinish' | 'recoverCancel' | 'platformCapabilities' | 'enablePlatform'>;
  open: (url: string) => void;
  /** The check made here is the unlock password typed again (`newCheckWith === 'password'`): it is sent with the master code, and no Touch ID unlock follows. */
  passwordCheck?: boolean;
  /** The person chose the unlock password on a Mac without Touch ID (`passwordChoice`): sent as `checkWith: 'password'`. Implies `passwordCheck`. */
  chose?: boolean;
}

export class CheckKeyDriver extends Driver<CheckKeyState> {
  /** The unlock password, held only from the form to the second touch, then dropped. */
  private password: string | null = null;
  private polling = false;

  constructor(private readonly d: CheckKeyDeps) {
    super({ step: 'form', busy: false });
  }

  dispose(): void { this.password = null; }

  private text(r: Result<unknown>): string {
    return r.ok ? '' : textForCode(r.code, { screen: 'recover', retryAfterSeconds: r.retryAfterSeconds, ...(this.d.passwordCheck ? { check: 'password' as const } : {}) });
  }

  async submit(code: string, password: string): Promise<void> {
    const st = this.state;
    if (st.step !== 'form' || st.busy || !code.trim() || !password) return;
    // Only the Touch ID path needs the password later (turning on Touch ID unlock after the email link). A password check sends it
    // with the code below and never keeps it through the email-link wait.
    if (!this.d.passwordCheck) this.password = password;
    this.set({ step: this.d.passwordCheck ? 'waiting-start' : 'touch-key' });
    // The password check carries the password in this one request; the Touch ID path sends the code alone, as before.
    const r = this.d.passwordCheck ? (this.d.chose ? await this.d.client.checkKeySubmit(code.trim(), password, 'password') : await this.d.client.checkKeySubmit(code.trim(), password)) : await this.d.client.checkKeySubmit(code.trim());
    if (!r.ok) { this.password = null; this.set({ step: 'form', busy: false, error: this.text(r), ...(r.code === 'recovery_pending' ? { pending: true } : {}) }); return; }
    this.handedOff(r.data);
  }

  private handedOff(h: HandoffStarted): void {
    this.d.open(h.pageUrl);
    this.set({ step: 'waiting', recoveryId: h.recoveryId, confirmCode: h.confirmCode, ...(h.byAdminCode ? { byAdminCode: true } : {}) });
  }

  /**
   * On mount (reload, the emailed link's callback, opening the screen from Settings): go to where a running check-key flow stands.
   * Another kind of recovery running shows the form with its error and a Cancel. No password is needed to resume.
   */
  async resume(): Promise<void> {
    const st = this.state;
    if (st.step !== 'form' || st.busy) return;
    const s = await this.d.client.status();
    const rec = s.ok ? s.data.recovery : undefined;
    if (!rec || !rec.recoveryPending || this.state !== st) return;
    if (rec.kind !== 'set') { this.set({ step: 'form', busy: false, error: textForCode('recovery_pending', { screen: 'recover' }), pending: true }); return; }
    const id = rec.recoveryId;
    if (rec.handoff === 'authorised' && id) { await this.finish(id); return; }
    if (rec.handoff === 'expired' || rec.handoff === 'failed') {
      await this.d.client.recoverCancel();
      this.set({ step: 'form', busy: false, error: textForCode(rec.handoff === 'expired' ? 'handoff_timeout' : 'handoff_failed', { screen: 'recover' }) });
      return;
    }
    if (rec.handoff === 'waiting' && id) { this.set({ step: 'waiting', recoveryId: id, confirmCode: rec.confirmCode ?? '', ...(rec.byAdminCode ? { byAdminCode: true } : {}) }); return; }
    this.set({ step: 'waiting', recoveryId: '', confirmCode: '', stale: true, error: textForCode('handoff_not_started', { screen: 'recover' }) });
  }

  async cancel(): Promise<void> {
    const st = this.state;
    const r = await this.d.client.recoverCancel();
    if (!r.ok && (st.step === 'waiting' || (st.step === 'form' && st.pending))) { this.set({ ...st, error: cancelRefusedText(r.code, r.retryAfterSeconds) }); return; }
    this.password = null;
    this.set({ step: 'form', busy: false });
  }

  async poll(): Promise<void> {
    const st = this.state;
    if (st.step !== 'waiting' || st.stale || this.polling) return;
    this.polling = true;
    try {
      const r = await this.d.client.checkKeyStatus(st.recoveryId);
      if (this.state !== st) return;
      if (!r.ok) { this.set({ ...st, error: this.text(r) }); return; }
      if (r.data.state === 'waiting') return;
      if (r.data.state === 'authorised') { await this.finish(st.recoveryId); return; }
      const code = r.data.state === 'expired' ? 'handoff_timeout' : (r.data.code ?? 'handoff_failed');
      await this.d.client.recoverCancel();
      this.password = null;
      this.set({ step: 'form', busy: false, error: textForCode(code, { screen: 'recover' }) });
    } finally {
      this.polling = false;
    }
  }

  private async finish(recoveryId: string): Promise<void> {
    this.set({ step: 'finishing' });
    const r = await this.d.client.checkKeyFinish(recoveryId);
    if (!r.ok) { this.password = null; this.set({ step: 'form', busy: false, error: this.text(r) }); return; }
    // Touch 2: unlocking with Touch ID, with the unlock password typed at the start (DEC-92). Never blocks: approvals are on.
    const password = this.password;
    this.password = null;
    let unlockOn = false;
    if (!this.d.passwordCheck) {
      const caps = await this.d.client.platformCapabilities();
      if (caps.ok && caps.data.unlockEnabled) unlockOn = true;
      // The key just stored is the password check key (a Mac without Touch ID that chose it, resumed after the link: the choice is
      // not in the status): no Touch ID unlock step.
      else if (caps.ok && caps.data.checkWith === 'password') unlockOn = false;
      else if (caps.ok && caps.data.available === true) {
        // Resumed after the email link: the password was never held across the wait, so it is asked for now.
        if (!password) { this.set({ step: 'unlock-password', busy: false }); return; }
        this.set({ step: 'touch-unlock' });
        const e = await this.d.client.enablePlatform(password);
        unlockOn = e.ok;
      }
    }
    this.set({ step: 'done', unlockOn });
  }

  /** The unlock password typed on the resumed path: used once for the second touch, then dropped. */
  async unlockSubmit(password: string): Promise<void> {
    const st = this.state;
    if (st.step !== 'unlock-password' || st.busy || !password) return;
    this.set({ step: 'touch-unlock' });
    const e = await this.d.client.enablePlatform(password);
    // A wrong password can be typed again; the check key is already added, so the person may also leave.
    if (!e.ok) { this.set({ step: 'unlock-password', busy: false, error: textForCode(e.code, { screen: 'recover', retryAfterSeconds: e.retryAfterSeconds }) }); return; }
    this.set({ step: 'done', unlockOn: true });
  }
}
