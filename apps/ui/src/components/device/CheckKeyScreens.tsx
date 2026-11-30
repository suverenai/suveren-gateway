import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { DRAFT, PW, T } from '../../lib/device-texts';
import { deviceClient, type DeviceClient } from '../../lib/device-client';
import { CheckKeyDriver, type CheckKeyState } from '../../lib/check-key-driver';
import { CodeInput, DeviceScreen, Notice, useDriver } from './DeviceScreen';
import { ShellSkeleton } from './NextPageSkeleton';
import { useCheckModes } from '../../lib/use-check-modes';
import { usePasswordInput } from './PasswordField';
import { passwordChoiceOf } from '../../lib/check-modes';

export interface CheckKeyScreenProps {
  state: CheckKeyState;
  onSubmit: (code: string, password: string) => void;
  onCancel: () => void;
  onBack: () => void;
  onDone: () => void;
  /** This computer's check is the unlock password typed again (no Touch ID): other words, no touch steps. */
  passwordCheck?: boolean;
  /** An Apple silicon Mac without Touch ID right now: the unlock password is offered; the form waits for the press. */
  offerPasswordChoice?: boolean;
  onChoosePassword?: () => void;
}

/** Turn on Touch ID for approvals on a computer set up without it: master code + unlock password, touch, email link, touch. */
export function CheckKeyScreen(p: CheckKeyScreenProps) {
  const [code, setCode] = useState('');
  const pw = usePasswordInput();
  const st = p.state;
  const byPw = p.passwordCheck === true;
  switch (st.step) {
    case 'form':
      if (p.offerPasswordChoice && !byPw) {
        return (
          <DeviceScreen title={PW.addCheckTitle}>
            <p data-testid="addcheck-password-choice-line">{PW.noTouchChoice}</p>
            <button className="btn btn-primary btn-full btn-lg" data-testid="addcheck-password-choice" onClick={p.onChoosePassword}>{PW.noTouchChoiceButton}</button>
            <button className="btn btn-ghost btn-full" onClick={p.onBack}>{DRAFT.recoverBack}</button>
          </DeviceScreen>
        );
      }
      return (
        <DeviceScreen title={byPw ? PW.addCheckTitle : DRAFT.addCheckTitle}>
          <p>{byPw ? PW.addCheckWhy : DRAFT.addCheckWhy}</p>
          {st.error && <Notice kind="error">{st.error}</Notice>}
          <div className="form-group">
            <label className="form-label" htmlFor="addcheck-code">{DRAFT.recoverCodeLabel}</label>
            <CodeInput id="addcheck-code" value={code} onChange={setCode} disabled={st.busy} />
            <div className="form-hint">{T.codeNever}</div>
          </div>
          <div className="form-group" style={{ marginBottom: '1.5rem' }}>
            <label className="form-label" htmlFor="addcheck-password">{T.passwordLabel}</label>
            <input id="addcheck-password" className="form-input" type="password" autoComplete="current-password"
              value={pw.value} onChange={e => pw.set(e.target.value)} disabled={st.busy} />
            <div className="form-hint">{byPw ? PW.addCheckPasswordHint : DRAFT.addCheckPasswordHint}</div>
          </div>
          <button className="btn btn-primary btn-full btn-lg" data-testid="addcheck-submit"
            onClick={() => p.onSubmit(code, pw.take())} disabled={st.busy || !code.trim() || !pw.value}>{byPw ? PW.addCheckButton : DRAFT.addCheckButton}</button>
          <button className="btn btn-ghost btn-full" onClick={p.onBack}>{DRAFT.recoverBack}</button>
        </DeviceScreen>
      );
    case 'waiting-start':
      return <DeviceScreen title={PW.addCheckTitle}><Notice kind="info">{DRAFT.loading}</Notice></DeviceScreen>;
    case 'touch-key':
      return <DeviceScreen title={DRAFT.addCheckTitle}><Notice kind="info">{DRAFT.touchCheckKeyWaiting}</Notice></DeviceScreen>;
    case 'waiting':
      return (
        <DeviceScreen title={DRAFT.addCheckTitle}>
          <Notice kind="info">{DRAFT.recoverWaiting}</Notice>
          <p>{DRAFT.recoverMail}</p>
          <p>{DRAFT.recoverCompare} <strong data-testid="addcheck-confirm-code">{st.confirmCode}</strong></p>
          {st.error && <Notice kind="error">{st.error}</Notice>}
          <button className="btn btn-ghost btn-full" onClick={p.onCancel}>{T.connectCancel}</button>
        </DeviceScreen>
      );
    case 'finishing':
      // DEC-100: Settings greyed out, the page this step returns to.
      return <ShellSkeleton page="settings" />;
    case 'touch-unlock':
      return <DeviceScreen title={DRAFT.addCheckTitle}><Notice kind="info">{DRAFT.touchSetupWaiting}</Notice></DeviceScreen>;
    case 'done':
      return (
        <DeviceScreen title={DRAFT.addCheckTitle}>
          <Notice kind="success">{byPw ? PW.addCheckDone : st.unlockOn ? DRAFT.addCheckDone : DRAFT.addCheckDoneNoUnlock}</Notice>
          <button className="btn btn-primary btn-full btn-lg" data-testid="addcheck-done" onClick={p.onDone}>{T.connectedContinue}</button>
        </DeviceScreen>
      );
  }
}

export function CheckKeyPage({ client = deviceClient }: { client?: DeviceClient }) {
  const navigate = useNavigate();
  // Asked of the gateway before the form can be used: a password computer's driver sends the password with the code.
  const modes = useCheckModes(client);
  const [chose, setChose] = useState(false);
  const offerPasswordChoice = !!modes && modes.newCheckWith === null && modes.passwordChoice === true;
  const passwordCheck = modes?.newCheckWith === 'password' || (offerPasswordChoice && chose);
  const driver = useMemo(() => new CheckKeyDriver({ client, passwordCheck, chose: offerPasswordChoice && chose, open: url => { window.open(url, '_blank', 'noopener'); } }), [client, passwordCheck, offerPasswordChoice, chose]);
  const state = useDriver(driver);
  useEffect(() => () => driver.dispose(), [driver]);
  useEffect(() => {
    if (state.step !== 'waiting') return;
    const t = setInterval(() => { void driver.poll(); }, 2000);
    return () => clearInterval(t);
  }, [state.step, driver]);
  return (
    <CheckKeyScreen
      state={modes ? state : { step: 'finishing' }}
      passwordCheck={passwordCheck}
      offerPasswordChoice={offerPasswordChoice}
      onChoosePassword={() => setChose(true)}
      onSubmit={(c, pw) => void driver.submit(c, pw)}
      onCancel={() => void driver.cancel()}
      // In the app, not a page load: a load would drop the page session held in memory.
      onBack={() => navigate('/settings', { replace: true })}
      onDone={() => navigate('/settings', { replace: true })}
    />
  );
}
