/**
 * A passkey for the suveren.ai dashboard, approved on one of the person's devices (AS step 17, the device side; plan 6.4 point 3).
 * One implementation for the gateway page and the phone app (DEC-84), in the approval look (DEC-86/88): the whole request on one
 * screen, the decision button pinned at the bottom, "… with your touch" (or the unlock password), one line with the spinner while the touch is asked and
 * while it is sent, then the result stamp. Presentational: the host drives it.
 *
 * What is shown is only what the Authority Server listed for this account: the six-digit code the dashboard shows beside the
 * request (the person compares the two), when the passkey was made, until when it can be approved, and the account. Nothing the
 * dashboard or an AI writes reaches this screen.
 */
import { ResultStamp } from './ResultStamp';
import { liveTexts } from '../lib/as-host';

// Settled in the text round of 2027-01-01, with a neutral Fable check.
export const PASSKEY_TEXT = liveTexts({
  title: 'Add a passkey for your dashboard',
  lead: 'Someone made a passkey for your suveren.ai dashboard. Approve it only if that was you, just now, and the dashboard shows this code:',
  account: 'Account',
  made: 'Made',
  before: 'Approve before',
  // Approved by the owner word for word (2026-11-30).
  what: 'With this passkey you sign in to your suveren.ai dashboard without typing a password. It works as long as the device that approved it stays one of your devices.',
  button: 'Approve with your touch',
  /** The same button on a computer that approves with the typed unlock password (the host passes `byPassword`). */
  buttonPassword: 'Approve with your unlock password',
  waiting: 'Waiting for your touch…',
  /** While a typed unlock password is checked and sent (no touch is asked). */
  waitingPassword: 'Signing…',
  /** While Windows Hello is asked in place of the typed password: the person acts in the window Windows shows (text round 2027-01-01). */
  waitingHello: 'Confirm in the Windows Hello window…',
  sending: 'Sending to suveren.ai…',
  cancel: 'Cancel',
  added: 'Added',
  addedLine: 'You can sign in to your dashboard with it now.',
  close: 'Close',
  noCheck: 'This computer cannot approve passkeys. Approve it on your phone.',
  // The banner/row that leads to the card
  waitingRow: 'A passkey for your dashboard waits for your approval',
  open: 'Look at it',
  // Refusals
  gone: 'This passkey request is no longer waiting. Make the passkey again on the dashboard.',
  touchFailed: 'Approving did not work. Nothing changed. Try again.',
  failed: 'suveren.ai did not add the passkey. Nothing changed. Try again.',
} as const);

export interface PasskeyRequestView {
  code: string;
  email: string;
  /** Epoch seconds. */
  credentialAt: number;
  expiresAt: number;
}

export type PasskeyCardView =
  | { s: 'offered'; error?: string }
  | { s: 'touch' }
  | { s: 'sending' }
  | { s: 'added' };

const time = (sec: number) => new Date(sec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export function DashboardPasskeyCard({ request, view, canApprove, onApprove, onCancel, onClose, buttonLabel, byPassword = false, byHello = false, waitingLabel }: {
  request: PasskeyRequestView;
  view: PasskeyCardView;
  /** False on a device that cannot approve (a computer without a Touch ID key): the button is replaced by the hint. */
  canApprove: boolean;
  onApprove: () => void;
  /** Another label for the approve button (the gateway page, where Windows Hello stands in for the typed password). */
  buttonLabel?: string;
  /** This computer approves with the typed unlock password: no sentence names a touch. */
  byPassword?: boolean;
  /** This computer approves with Windows Hello (in place of the typed password): the wait line says to confirm in its window. */
  byHello?: boolean;
  /** The host's own wait line while its check is asked (the phone: its screen lock, never a "touch" a Face ID phone has not). */
  waitingLabel?: string;
  onCancel: () => void;
  onClose: () => void;
}) {
  if (view.s === 'added') {
    // The shared result stamp, centred in the card above the pinned Close (UI spec §17); it was in the flow at the card's top.
    return (
      <div className="av3-card av3-given-alone" data-testid="passkey-card-added">
        <ResultStamp word={PASSKEY_TEXT.added} line={PASSKEY_TEXT.addedLine} stampTestId="passkey-stamp"
          close={{ label: PASSKEY_TEXT.close, onClose, testId: 'passkey-close' }} />
      </div>
    );
  }
  const busy = view.s === 'touch' || view.s === 'sending';
  return (
    <div className="av3-card" data-testid="passkey-card">
      <div className="av3-scroll">
        <article className="av3-body">
          <h2 className="av3-title">{PASSKEY_TEXT.title}</h2>
          <p>{PASSKEY_TEXT.lead}</p>
          <p data-testid="passkey-card-code" style={{ fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: '2rem', letterSpacing: '0.12em', margin: '0.5rem 0 1rem' }}>
            {request.code.slice(0, 3)} {request.code.slice(3)}
          </p>
          <dl className="info-kv">
            <dt>{PASSKEY_TEXT.account}</dt><dd data-testid="passkey-card-account">{request.email}</dd>
            <dt>{PASSKEY_TEXT.made}</dt><dd>{time(request.credentialAt)}</dd>
            <dt>{PASSKEY_TEXT.before}</dt><dd>{time(request.expiresAt)}</dd>
          </dl>
          <p className="form-hint">{PASSKEY_TEXT.what}</p>
        </article>
      </div>
      {view.s === 'offered' && view.error && <p className="av3-error" role="alert" data-testid="passkey-card-error">{view.error}</p>}
      <footer className="av3-foot" data-testid={busy ? 'passkey-card-busy' : 'passkey-card-foot'}>
        {busy ? (
          <>
            <div className="av3-stamp-wait" role="status" aria-live="polite" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: 44 }}>
              <span className="av3-spin" aria-hidden="true" />{view.s === 'touch' ? waitingLabel ?? (byHello ? PASSKEY_TEXT.waitingHello : byPassword ? PASSKEY_TEXT.waitingPassword : PASSKEY_TEXT.waiting) : PASSKEY_TEXT.sending}
            </div>
            {view.s === 'touch' && (
              <button type="button" className="btn btn-ghost btn-full" style={{ minHeight: 44 }} onClick={onCancel} data-testid="passkey-cancel">{PASSKEY_TEXT.cancel}</button>
            )}
          </>
        ) : canApprove ? (
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <button type="button" className="btn btn-ghost" style={{ minHeight: 44 }} onClick={onClose}>{PASSKEY_TEXT.close}</button>
            <button type="button" className="btn btn-primary btn-lg" style={{ flex: 1 }} onClick={onApprove} data-testid="passkey-approve">{buttonLabel ?? (byPassword ? PASSKEY_TEXT.buttonPassword : PASSKEY_TEXT.button)}</button>
          </div>
        ) : (
          <>
            <p className="form-hint" data-testid="passkey-no-check">{PASSKEY_TEXT.noCheck}</p>
            <button type="button" className="btn btn-ghost btn-full" style={{ minHeight: 44 }} onClick={onClose}>{PASSKEY_TEXT.close}</button>
          </>
        )}
      </footer>
    </div>
  );
}

/** The refusal codes of either device, in words. */
export function passkeyRefusalText(code: string): string {
  if (code === 'passkey_request_gone' || code === 'PASSKEY_REQUEST_EXPIRED' || code === 'PASSKEY_REQUEST_USED' || code === 'NOT_FOUND') return PASSKEY_TEXT.gone;
  if (code === 'check_failed' || code === 'failed' || code === 'cancelled') return PASSKEY_TEXT.touchFailed;
  return PASSKEY_TEXT.failed;
}
