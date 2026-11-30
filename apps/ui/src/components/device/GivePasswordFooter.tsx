import { GiveTouchFooter, type GiveTouchView } from '@suveren/approval-card/mandate-screens';
import { PW } from '../../lib/device-texts';
import { PasswordField, usePasswordInput } from './PasswordField';

/**
 * The give footer on a computer WITHOUT Touch ID (its check is the unlock password typed again). Where Touch ID asks for a touch, this
 * asks for the password: the offer has a password field and the give button, the wait is one line, and the later steps (progress, the
 * result stamp) are the shared footer's own. A refusal (`error`, for example a wrong password) stays here, above the field, so the person
 * can type again; the field is cleared after every try.
 */
export function GivePasswordFooter({ view, disabled, error, hint, onGive, onBack, onClose }: {
  view: GiveTouchView;
  disabled?: boolean;
  /** The last refusal, in words. */
  error?: string;
  /** What typing the password does here (default: giving the mandate). */
  hint?: string;
  onGive: (password: string) => void;
  onBack: () => void;
  onClose: () => void;
}) {
  const pw = usePasswordInput();
  if (view.s === 'offered') {
    const go = () => { if (!disabled && pw.value) onGive(pw.take()); };
    return (
      <footer className="av3-foot" data-testid="give-password">
        {error && <p role="alert" data-testid="give-password-error" className="msg-error">{error}</p>}
        <PasswordField id="give-password" value={pw.value} onChange={pw.set} hint={hint ?? PW.giveHint} onEnter={go} />
        <div style={{ display: 'flex', gap: '0.5rem' }}>
          <button type="button" className="btn btn-ghost" onClick={onBack}>Back</button>
          <button type="button" className="btn btn-primary btn-lg" style={{ flex: 1 }} onClick={go} disabled={disabled || !pw.value} data-testid="give-password-button">{PW.giveButton}</button>
        </div>
      </footer>
    );
  }
  if (view.s === 'touch') {
    return (
      <footer className="av3-foot" data-testid="give-password-busy">
        <div className="av3-stamp-wait" role="status" aria-live="polite" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: 44 }}>
          <span className="av3-spin" aria-hidden="true" />{PW.giveBusy}
        </div>
      </footer>
    );
  }
  return <GiveTouchFooter view={view} onGive={() => {}} onBack={onBack} onClose={onClose} />;
}
