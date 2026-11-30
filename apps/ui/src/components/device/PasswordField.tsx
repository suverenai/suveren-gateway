import { useState } from 'react';
import { PW } from '../../lib/device-texts';
import { takePassword } from '../../lib/check-modes';

/**
 * The unlock password typed again, where a computer without Touch ID is asked for its check. Held only in the component's state, never
 * logged, never in a URL; the caller takes it with `take()` (which clears the field) and sends it in a request body.
 */
export function usePasswordInput() {
  const [value, setValue] = useState('');
  return { value, set: setValue, take: () => takePassword(value, () => setValue('')) };
}

export function PasswordField({ id, value, onChange, hint, disabled, onEnter, autoFocus, label }: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  /** The line under the field: what typing it does here. */
  hint?: string;
  disabled?: boolean;
  /** Enter in the field. */
  onEnter?: () => void;
  autoFocus?: boolean;
  label?: string;
}) {
  return (
    <div className="form-group" data-testid="password-check-field">
      <label className="form-label" htmlFor={id}>{label ?? PW.fieldLabel}</label>
      <input id={id} className="form-input" type="password" autoComplete="current-password" maxLength={256}
        value={value} onChange={e => onChange(e.target.value)} disabled={disabled} autoFocus={autoFocus}
        onKeyDown={onEnter ? (e => { if (e.key === 'Enter') onEnter(); }) : undefined} />
      {hint && <div className="form-hint">{hint}</div>}
    </div>
  );
}
