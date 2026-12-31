import { useState } from 'react';
import { GiveTouchFooter, S13, giveLabel, type GiveTouchView } from '@suveren/approval-card/mandate-screens';
import { PW } from '../../lib/device-texts';
import { WITH_HELLO, type CheckSecret } from '../../lib/check-secret';
import { PasswordField, usePasswordInput } from './PasswordField';

/**
 * The give footer on a computer WITHOUT Touch ID (its check is the unlock password typed again). Where Touch ID asks for a touch, this
 * asks for the password: the offer has a password field and the give button, the wait is one line, and the later steps (progress, the
 * result stamp) are the shared footer's own. A refusal (`error`, for example a wrong password) stays here, above the field, so the person
 * can type again; the field is cleared after every try.
 *
 * `helloOffered` (Windows, unlock by Windows Hello on; owner decision 2026-11-30): the offer is "Give this mandate with Windows Hello"
 * first, with "Use my unlock password instead" below it; the password field comes only on that choice (and can go back). `onGive`
 * then receives `WITH_HELLO` in place of a password.
 */
export function GivePasswordFooter({ view, disabled, error, hint, onGive, onBack, onClose, helloOffered, seconds }: {
  view: GiveTouchView;
  disabled?: boolean;
  /** The last refusal, in words. */
  error?: string;
  /** What typing the password does here (default: giving the mandate). */
  hint?: string;
  onGive: (secret: CheckSecret) => void;
  onBack: () => void;
  onClose: () => void;
  helloOffered?: boolean;
  /** The duration that will be signed (the checked plan's ttl_seconds): the button names it. Absent: today's words. */
  seconds?: number | null;
}) {
  const pw = usePasswordInput();
  const [usePassword, setUsePassword] = useState(false);
  const hello = helloOffered === true && !usePassword;
  if (view.s === 'offered') {
    if (hello) {
      return (
        <footer className="av3-foot" data-testid="give-hello">
          {error && <p role="alert" data-testid="give-password-error" className="msg-error">{error}</p>}
          <p className="form-hint">{PW.helloHint}</p>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <button type="button" className="btn btn-ghost" onClick={onBack}>Back</button>
            <button type="button" className="btn btn-primary btn-lg" style={{ flex: 1 }} onClick={() => { if (!disabled) onGive(WITH_HELLO); }} disabled={disabled} data-testid="give-hello-button">{giveLabel(S13.giveButton, S13.giveButtonFor, seconds)}</button>
          </div>
          <button type="button" className="btn btn-ghost" style={{ marginTop: '0.25rem' }} onClick={() => setUsePassword(true)} data-testid="give-use-password">{PW.helloUsePassword}</button>
        </footer>
      );
    }
    const go = () => { if (!disabled && pw.value) onGive(pw.take()); };
    return (
      <footer className="av3-foot" data-testid="give-password">
        {error && <p role="alert" data-testid="give-password-error" className="msg-error">{error}</p>}
        <PasswordField id="give-password" value={pw.value} onChange={pw.set} hint={hint ?? PW.giveHint} onEnter={go} />
        <div style={{ display: 'flex', gap: '0.5rem' }}>
          <button type="button" className="btn btn-ghost" onClick={onBack}>Back</button>
          <button type="button" className="btn btn-primary btn-lg" style={{ flex: 1 }} onClick={go} disabled={disabled || !pw.value} data-testid="give-password-button">{giveLabel(PW.giveButton, PW.giveButtonFor, seconds)}</button>
        </div>
        {helloOffered === true && <button type="button" className="btn btn-ghost" style={{ marginTop: '0.25rem' }} onClick={() => setUsePassword(false)} data-testid="give-use-hello">{PW.helloUseHello}</button>}
      </footer>
    );
  }
  if (view.s === 'touch') {
    return (
      <footer className="av3-foot" data-testid="give-password-busy">
        <div className="av3-stamp-wait" role="status" aria-live="polite" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: 44 }}>
          <span className="av3-spin" aria-hidden="true" />{hello ? S13.giveBusy : PW.giveBusy}
        </div>
      </footer>
    );
  }
  return <GiveTouchFooter view={view} onGive={() => {}} onBack={onBack} onClose={onClose} />;
}
