import { useState } from 'react';
import { PW } from '../../lib/device-texts';
import type { CheckModes } from '../../lib/check-modes';

/**
 * Windows, where unlock by Windows Hello is on (owner decision 2026-11-30): a check that would take the unlock password typed again
 * is given with Windows Hello first; "Use my unlock password instead" brings the password field back, and the person can switch
 * back. `hello` is true while the screen should ask Windows Hello (then the host sends `WITH_HELLO`, lib/check-secret.ts).
 * Decided by what the gateway says (`presenceForPassword`), never by the browser.
 */
export function useHelloChoice(modes: CheckModes | undefined): { offered: boolean; hello: boolean; switchTo: (hello: boolean) => void } {
  const [password, setPassword] = useState(false);
  const offered = modes?.checkWith === 'password' && modes.presenceForPassword === true;
  return { offered, hello: offered && !password, switchTo: (h: boolean) => setPassword(!h) };
}

/** The line under a Windows Hello offer, or under the password field where Windows Hello is offered. */
export function HelloSwitch({ choice, disabled }: { choice: ReturnType<typeof useHelloChoice>; disabled?: boolean }) {
  if (!choice.offered) return null;
  return choice.hello ? (
    <div data-testid="hello-choice">
      <p className="form-hint">{PW.helloHint}</p>
      <button type="button" className="btn btn-ghost" disabled={disabled} onClick={() => choice.switchTo(false)} data-testid="use-password-instead">{PW.helloUsePassword}</button>
    </div>
  ) : (
    <button type="button" className="btn btn-ghost" disabled={disabled} onClick={() => choice.switchTo(true)} data-testid="use-hello-instead">{PW.helloUseHello}</button>
  );
}
