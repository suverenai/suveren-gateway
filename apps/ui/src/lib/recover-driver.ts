/**
 * Recovery with the master code, and replacing the master code (device-keys plan 10 / 3.2, gateway side of
 * step 7). Both hand the person to suveren.ai in the SAME browser: the page opens the address, the person opens
 * the link we email, the control plane's callback ends the hand-off, and the page finishes with its own session.
 * The codes the person types are sent once and never kept here: the driver holds no code after the call.
 */

import { Driver } from './driver';
import type { CheckSecret } from './check-secret';
import type { DeviceClient, HandoffStarted, RecoveryStatus, Result } from './device-client';
import { DT, PW, cancelRefusedText, textForCode } from './device-texts';

export type RecoverState =
  | { kind: 'reset'; step: 'form'; busy: boolean; error?: string; /** The error is `recovery_pending`: a Cancel button goes with it. */ pending?: boolean; /** The touch or password of this step did not work: going on without it is offered, so it can never block the last way back. */ checkFailed?: boolean }
  | { kind: 'reset'; step: 'waiting'; recoveryId: string; confirmCode: string; byAdminCode?: boolean; removes: Array<{ label: string; kind: string }>; hadPendingReset: boolean; error?: string; /** Picked up after a reload with no hand-off known (the gateway restarted): nothing to poll, only Cancel. */ stale?: boolean }
  | { kind: 'reset'; step: 'finishing' }
  | { kind: 'reset'; step: 'done'; signedIn: boolean; error?: string; /** This computer still cannot give mandates: the person is led there next. */ needsCheckKey?: boolean }
  | { kind: 'rotate'; step: 'intro'; busy: boolean; error?: string; pending?: boolean }
  | { kind: 'rotate'; step: 'show'; rotateId: string; checked: boolean; error?: string }
  | { kind: 'rotate'; step: 'enter'; rotateId: string; busy: boolean; error?: string; pending?: boolean }
  | { kind: 'rotate'; step: 'waiting'; recoveryId: string; confirmCode: string; byAdminCode?: boolean; error?: string; stale?: boolean }
  | { kind: 'rotate'; step: 'finishing' }
  | { kind: 'rotate'; step: 'done' };

export interface RecoverDeps {
  client: DeviceClient;
  open: (url: string) => void;
  /** After a recovery that signed in: read the person and enter the app. */
  onSignedIn?: () => Promise<boolean>;
  /** This computer's check is the unlock password typed again: replacing the master code carries it. */
  passwordCheck?: boolean;
  /**
   * How this computer will confirm from now on, made in the SAME step as the recovery (one master code, one email link): a touch, the unlock
   * password, or null where neither is possible now. Without it a recovered computer could not give a single mandate.
   */
  newCheck?: 'touch' | 'password' | null;
  /** The person chose the password on a Mac without Touch ID: the gateway is told it is a choice. */
  passwordChosen?: boolean;
  /** After a recovery: does this computer still have nothing to confirm with? */
  checkKeyMissing?: () => Promise<boolean>;
}

/** Refusals that have nothing to do with the touch: going on without it would not help. */
const BEFORE_THE_TOUCH: ReadonlySet<string | undefined> = new Set(['recovery_code_invalid', 'recovery_code_unknown', 'recovery_code_wrong', 'already_set_up', 'setup_pending', 'setup_busy', 'recovery_pending',
  'as_unreachable', 'as_error', 'as_key_mismatch', 'as_tls_mismatch', 'as_answer_invalid', 'chain_invalid', 'head_mismatch', 'device_key_in_chain', 'root_key_taken', 'mail_failed', 'rate_limited', 'recovery_refused',
  'locked', 'unauthorized', 'password_required', 'rekey_pending', 'connect_loopback_unsupported', 'connect_port_unsupported']);

export class RecoverDriver extends Driver<RecoverState> {
  /** The NEW code of a replacement: kept only for the screen that shows it. */
  private newCode: string | null = null;
  private polling = false;
  private sentCheck = false;

  constructor(private readonly d: RecoverDeps, kind: 'reset' | 'rotate') {
    super(kind === 'reset' ? { kind: 'reset', step: 'form', busy: false } : { kind: 'rotate', step: 'intro', busy: false });
  }

  /** The new code, only while the screen that shows it is up: it is hidden before the person is asked to type it again. */
  newRecoveryCode(): string | null { return this.state.kind === 'rotate' && this.state.step === 'show' ? this.newCode : null; }
  dispose(): void { this.newCode = null; }

  private text(r: Result<unknown>): string {
    return r.ok ? '' : textForCode(r.code, { screen: 'recover', retryAfterSeconds: r.retryAfterSeconds, ...(this.d.passwordCheck || this.d.newCheck === 'password' ? { check: 'password' as const } : {}) });
  }

  /**
   * On mount (reload, the emailed link's callback, opening the screen from Settings): when the gateway has a live recovery of THIS
   * kind, go straight to where it stands; a live one of another kind shows the start form with its error and a Cancel.
   * Nothing secret is needed: the status carries the hand-off state and the confirm code, never a password or a code.
   */
  async resume(): Promise<void> {
    const st = this.state;
    if (!(st.step === 'form' || st.step === 'intro') || st.busy) return;
    const s = await this.d.client.status();
    const rec: RecoveryStatus | undefined = s.ok ? s.data.recovery : undefined;
    if (!rec || !rec.recoveryPending || this.state !== st) return;
    const mine = rec.kind === this.state.kind;
    if (!mine) {
      const error = textForCode('recovery_pending', { screen: 'recover' });
      this.set(st.kind === 'reset' ? { kind: 'reset', step: 'form', busy: false, error, pending: true } : { kind: 'rotate', step: 'intro', busy: false, error, pending: true });
      return;
    }
    const id = rec.recoveryId;
    if (rec.handoff === 'authorised' && id) {
      if (st.kind === 'reset') await this.finishReset(id); else await this.finishRotate(id);
      return;
    }
    if (rec.handoff === 'expired' || rec.handoff === 'failed') {
      const code = rec.handoff === 'expired' ? 'handoff_timeout' : 'handoff_failed';
      await this.d.client.recoverCancel();
      const error = textForCode(code, { screen: 'recover' });
      this.set(st.kind === 'reset' ? { kind: 'reset', step: 'form', busy: false, error } : { kind: 'rotate', step: 'intro', busy: false, error });
      return;
    }
    if (rec.handoff === 'waiting' && id) {
      this.set(st.kind === 'reset'
        ? { kind: 'reset', step: 'waiting', recoveryId: id, confirmCode: rec.confirmCode ?? '', removes: [], hadPendingReset: false, ...(rec.byAdminCode ? { byAdminCode: true } : {}) }
        : { kind: 'rotate', step: 'waiting', recoveryId: id, confirmCode: rec.confirmCode ?? '', ...(rec.byAdminCode ? { byAdminCode: true } : {}) });
      return;
    }
    // No hand-off known (the gateway restarted since the flow began): the link can no longer be used. Only Cancel.
    const error = textForCode('handoff_not_started', { screen: 'recover' });
    this.set(st.kind === 'reset'
      ? { kind: 'reset', step: 'waiting', recoveryId: '', confirmCode: '', removes: [], hadPendingReset: false, stale: true, error }
      : { kind: 'rotate', step: 'waiting', recoveryId: '', confirmCode: '', stale: true, error });
  }

  // ─── Recovery with the code ───────────────────────────────────────────────

  async start(code: string, label?: string, password?: string, withoutCheck = false): Promise<void> {
    const st = this.state;
    if (st.kind !== 'reset' || st.step !== 'form' || st.busy || !code.trim()) return;
    const check = withoutCheck ? null : this.d.newCheck ?? null;
    this.sentCheck = check !== null;
    if (check === 'password' && !password) { this.set({ kind: 'reset', step: 'form', busy: false, error: PW.required }); return; }
    this.set({ kind: 'reset', step: 'form', busy: true });
    const r = await this.d.client.recoverStart(code.trim(), label?.trim() || undefined, check ? true : undefined, check === 'password' ? password : undefined, check === 'password' && this.d.passwordChosen ? 'password' : undefined);
    if (!r.ok) { this.set({ kind: 'reset', step: 'form', busy: false, error: this.text(r), ...(r.code === 'recovery_pending' ? { pending: true } : {}), ...(check === 'touch' && !BEFORE_THE_TOUCH.has(r.code) ? { checkFailed: true } : {}) }); return; }
    if (r.data.adopted) { await this.finishReset(r.data.recoveryId); return; }
    this.handedOff(r.data);
  }

  private handedOff(h: HandoffStarted): void {
    this.d.open(h.pageUrl);
    if (this.state.kind === 'reset') {
      this.set({ kind: 'reset', step: 'waiting', recoveryId: h.recoveryId, confirmCode: h.confirmCode, removes: h.removes ?? [], hadPendingReset: Boolean(h.pendingIdentityReset), ...(h.byAdminCode ? { byAdminCode: true } : {}) });
    } else {
      this.set({ kind: 'rotate', step: 'waiting', recoveryId: h.recoveryId, confirmCode: h.confirmCode, ...(h.byAdminCode ? { byAdminCode: true } : {}) });
    }
  }

  async cancel(): Promise<void> {
    // The one cancel route drops a started recovery and a prepared replacement alike. Cancelled only once the gateway says so.
    const r = await this.d.client.recoverCancel();
    const st = this.state;
    if (!r.ok) {
      const shown = st.step === 'waiting' || st.step === 'show' || st.step === 'enter' || ((st.step === 'form' || st.step === 'intro') && st.pending);
      if (shown) this.set({ ...st, error: cancelRefusedText(r.code, r.retryAfterSeconds) } as RecoverState);
      return;
    }
    const completed = (r.data as { completed?: { signedIn?: boolean } }).completed;
    if (completed && st.kind === 'reset') {
      // The Authority Server already held the entry: the recovery is completed instead of dropped.
      let signedIn = completed.signedIn === true;
      const needsCheckKey = signedIn ? await this.d.checkKeyMissing?.().catch(() => !this.sentCheck) : false;
      if (signedIn && this.d.onSignedIn) signedIn = await this.d.onSignedIn();
      this.set({ kind: 'reset', step: 'done', signedIn, ...(signedIn ? {} : { error: DT.recoverDoneNoSignin }), ...(needsCheckKey ? { needsCheckKey: true } : {}) });
      return;
    }
    this.newCode = null;
    this.set(st.kind === 'reset' ? { kind: 'reset', step: 'form', busy: false } : { kind: 'rotate', step: 'intro', busy: false });
  }

  async poll(): Promise<void> {
    const st = this.state;
    if (st.step !== 'waiting' || st.stale || this.polling) return;
    this.polling = true;
    try {
      const r = st.kind === 'reset' ? await this.d.client.recoverStatus(st.recoveryId) : await this.d.client.rotateStatus(st.recoveryId);
      if (this.state !== st) return;
      if (!r.ok) { this.set({ ...st, error: this.text(r) }); return; }
      if (r.data.state === 'waiting') return;
      if (r.data.state === 'authorised') {
        if (st.kind === 'reset') await this.finishReset(st.recoveryId); else await this.finishRotate(st.recoveryId);
        return;
      }
      const code = r.data.state === 'expired' ? 'handoff_timeout' : (r.data.code ?? 'handoff_failed');
      await this.d.client.recoverCancel();
      this.set(st.kind === 'reset'
        ? { kind: 'reset', step: 'form', busy: false, error: textForCode(code, { screen: 'recover' }) }
        : { kind: 'rotate', step: 'intro', busy: false, error: textForCode(code, { screen: 'recover' }) });
    } finally {
      this.polling = false;
    }
  }

  private async finishReset(recoveryId: string): Promise<void> {
    this.set({ kind: 'reset', step: 'finishing' });
    const r = await this.d.client.recoverFinish(recoveryId);
    if (!r.ok) { this.set({ kind: 'reset', step: 'form', busy: false, error: this.text(r) }); return; }
    let signedIn = r.data.signedIn;
    const needsCheckKey = signedIn ? await this.d.checkKeyMissing?.().catch(() => !this.sentCheck) : false;
    if (signedIn && this.d.onSignedIn) signedIn = await this.d.onSignedIn();
    this.set({ kind: 'reset', step: 'done', signedIn, ...(signedIn ? {} : { error: DT.recoverDoneNoSignin }), ...(needsCheckKey ? { needsCheckKey: true } : {}) });
  }

  // ─── Replacing the master code ──────────────────────────────────────────

  async rotateStart(): Promise<void> {
    const st = this.state;
    if (st.kind !== 'rotate' || st.step !== 'intro' || st.busy) return;
    this.set({ kind: 'rotate', step: 'intro', busy: true });
    const r = await this.d.client.rotateStart();
    if (!r.ok) { this.set({ kind: 'rotate', step: 'intro', busy: false, error: this.text(r), ...(r.code === 'recovery_pending' ? { pending: true } : {}) }); return; }
    this.newCode = r.data.recoveryCode;
    this.set({ kind: 'rotate', step: 'show', rotateId: r.data.rotateId, checked: false });
  }

  toggleWritten(checked: boolean): void {
    const st = this.state;
    if (st.kind === 'rotate' && st.step === 'show') this.set({ ...st, checked });
  }

  /** "I wrote it down": the code is hidden, then the person is asked to type it again. */
  writtenDown(): void {
    const st = this.state;
    if (st.kind !== 'rotate' || st.step !== 'show' || !st.checked) return;
    this.newCode = null;
    this.set({ kind: 'rotate', step: 'enter', rotateId: st.rotateId, busy: false });
  }

  async rotateSubmit(oldCode: string, newCodeTyped: string, password?: CheckSecret): Promise<void> {
    const st = this.state;
    if (st.kind !== 'rotate' || st.step !== 'enter' || st.busy || !oldCode.trim() || !newCodeTyped.trim()) return;
    if (this.d.passwordCheck && !password) { this.set({ ...st, error: PW.required }); return; }
    this.set({ ...st, busy: true, error: undefined });
    // The password goes in this one request body; a wrong one keeps this step so it can be typed again.
    const r = this.d.passwordCheck
      ? await this.d.client.rotateSubmit(st.rotateId, oldCode.trim(), newCodeTyped.trim(), password)
      : await this.d.client.rotateSubmit(st.rotateId, oldCode.trim(), newCodeTyped.trim());
    if (!r.ok) {
      // A prepared code that ran out or is unknown cannot be tried again: back to the start.
      if (r.code === 'rotate_expired' || r.code === 'rotate_unknown') { this.newCode = null; this.set({ kind: 'rotate', step: 'intro', busy: false, error: this.text(r) }); return; }
      this.set({ ...st, busy: false, error: this.text(r), ...(r.code === 'recovery_pending' ? { pending: true } : {}) });
      return;
    }
    this.newCode = null;
    this.handedOff(r.data);
  }

  private async finishRotate(recoveryId: string): Promise<void> {
    this.set({ kind: 'rotate', step: 'finishing' });
    const r = await this.d.client.rotateFinish(recoveryId);
    if (!r.ok) { this.set({ kind: 'rotate', step: 'intro', busy: false, error: this.text(r) }); return; }
    this.set({ kind: 'rotate', step: 'done' });
  }
}
