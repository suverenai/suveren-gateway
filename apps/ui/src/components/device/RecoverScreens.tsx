import { RecoveryCodeBox } from '@suveren/approval-card/components/DeviceFrame';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { DT, PW, T } from '../../lib/device-texts';
import { DeviceClient, deviceClient } from '../../lib/device-client';
import { RecoverDriver, type RecoverState } from '../../lib/recover-driver';
import { useAuth } from '../../contexts/AuthContext';
import { PasswordField, usePasswordInput } from './PasswordField';
import { HelloSwitch, useHelloChoice } from './HelloChoice';
import { WITH_HELLO, type CheckSecret } from '../../lib/check-secret';
import { useCheckModes } from '../../lib/use-check-modes';
import { checkModesOf } from '../../lib/check-modes';
import { CodeInput, DeviceScreen, Notice, PrintScope, useDriver } from './DeviceScreen';

export interface RecoverScreenProps {
  state: RecoverState;
  /** The new code of a replacement, shown once. */
  newCode?: string | null;
  onStart: (code: string, password?: string, withoutCheck?: boolean) => void;
  /** What the recovery makes so that this computer can give mandates: a touch, the unlock password, or nothing possible now. */
  newCheck?: 'touch' | 'password' | null;
  /** A Mac without Touch ID right now: the unlock password is offered; nothing begins before the press. */
  offerPasswordChoice?: boolean;
  onChoosePassword?: () => void;
  /** After a recovery: to the mandates that wait, or first to turning on what this computer confirms with. */
  onNext?: (to: 'mandates' | 'check-key') => void;
  onCancel: () => void;
  onRotateStart: () => void;
  onWritten?: (checked: boolean) => void;
  onWrittenContinue?: () => void;
  onRotateSubmit: (oldCode: string, newCode: string, password?: CheckSecret) => void;
  /** This computer's check is the unlock password: replacing the code asks for it. */
  passwordCheck?: boolean;
  /** Windows, unlock by Windows Hello on: Windows Hello in place of the typed password (the password below it). */
  hello?: ReturnType<typeof useHelloChoice>;
  onBack?: () => void;
  onDone: () => void;
}

/** Recovery with the master code, and replacing the master code. */
export function RecoverScreen(p: RecoverScreenProps) {
  const [code, setCode] = useState('');
  const [typed, setTyped] = useState('');
  const pw = usePasswordInput();
  const byHello = p.passwordCheck === true && p.hello?.hello === true;
  const st = p.state;

  if (st.kind === 'reset') {
    switch (st.step) {
      case 'form':
        return (
          <DeviceScreen title={DT.recoverTitle}>
            <p>{DT.recoverWhy}</p>
            <p data-testid="recover-mandates-stop"><strong>{DT.recoverMandates}</strong></p>
            {st.error && <Notice kind="error">{st.error}</Notice>}
            <div className="form-group" style={{ marginBottom: '1.5rem' }}>
              <label className="form-label" htmlFor="recover-code">{DT.recoverCodeLabel}</label>
              <CodeInput id="recover-code" value={code} onChange={setCode} disabled={st.busy} />
              <div className="form-hint">{T.codeNever}</div>
            </div>
            {p.offerPasswordChoice && p.newCheck !== 'password' && (
              <div style={{ marginBottom: '1.5rem' }}>
                <p data-testid="recover-password-choice-line">{PW.noTouchChoice}</p>
                <button className="btn btn-secondary btn-full" data-testid="recover-password-choice" onClick={p.onChoosePassword} disabled={st.busy}>{PW.noTouchChoiceButton}</button>
              </div>
            )}
            {p.newCheck === 'password' && <PasswordField id="recover-password" value={pw.value} onChange={pw.set} hint={DT.recoverPasswordHint} disabled={st.busy} />}
            {p.newCheck === 'touch' && <p>{DT.recoverTouch}</p>}
            <button className="btn btn-primary btn-full btn-lg" onClick={() => p.onStart(code, p.newCheck === 'password' ? pw.take() : undefined)} disabled={st.busy || !code.trim() || (p.newCheck === 'password' && !pw.value)}>{DT.recoverButton}</button>
            {st.checkFailed && <button className="btn btn-secondary btn-full" data-testid="recover-without-check" onClick={() => p.onStart(code, undefined, true)} disabled={st.busy || !code.trim()}>{DT.recoverWithoutTouch}</button>}
            {st.pending && <button className="btn btn-ghost btn-full" data-testid="recover-pending-cancel" onClick={p.onCancel}>{T.connectCancel}</button>}
            {p.onBack && <button className="btn btn-ghost btn-full" onClick={p.onBack}>{DT.recoverBack}</button>}
          </DeviceScreen>
        );
      case 'waiting':
        return (
          <DeviceScreen title={DT.recoverTitle}>
            {!st.stale && <Notice kind="info">{DT.recoverWaiting}</Notice>}
            {!st.stale && <p>{st.byAdminCode ? DT.recoverAskAdmin : DT.recoverMail}</p>}
            {!st.stale && st.confirmCode && <p>{st.byAdminCode ? DT.recoverAskAdminCompare : DT.recoverCompare} <strong>{st.confirmCode}</strong></p>}
            {st.removes.length > 0 && (
              <>
                <p>{DT.recoverRemoves}</p>
                <ul>{st.removes.map((r, i) => <li key={i}>{r.label}</li>)}</ul>
                <p><strong>{DT.recoverMandates}</strong></p>
              </>
            )}
            {st.hadPendingReset && <Notice kind="info">{DT.recoverPendingClosed}</Notice>}
            {st.error && <Notice kind="error">{st.error}</Notice>}
            <button className="btn btn-ghost btn-full" onClick={p.onCancel}>{T.connectCancel}</button>
          </DeviceScreen>
        );
      case 'finishing':
        return <DeviceScreen title={DT.recoverTitle}><Notice kind="info">{DT.recoverFinishing}</Notice></DeviceScreen>;
      case 'done':
        return (
          <DeviceScreen title={DT.recoverTitle}>
            {st.signedIn ? <Notice kind="success">{DT.recoverDone}</Notice> : <Notice kind="error">{st.error ?? DT.recoverDoneNoSignin}</Notice>}
            {st.signedIn && <p data-testid="recover-next">{st.needsCheckKey ? DT.recoverNoCheck : DT.recoverNext}</p>}
            {st.signedIn && p.onNext
              ? <button className="btn btn-primary btn-full btn-lg" data-testid="recover-next-button" onClick={() => p.onNext!(st.needsCheckKey ? 'check-key' : 'mandates')}>{st.needsCheckKey ? PW.addCheckTitle : DT.recoverNextButton}</button>
              : <button className="btn btn-primary btn-full btn-lg" onClick={p.onDone}>{T.connectedContinue}</button>}
          </DeviceScreen>
        );
    }
  }

  switch (st.step) {
    case 'intro':
      return (
        <DeviceScreen title={DT.rotateTitle}>
          <p>{DT.rotateWhy}</p>
          {st.error && <Notice kind="error">{st.error}</Notice>}
          <button className="btn btn-primary btn-full btn-lg" onClick={p.onRotateStart} disabled={st.busy}>{DT.rotateStart}</button>
          {st.pending && <button className="btn btn-ghost btn-full" data-testid="recover-pending-cancel" onClick={p.onCancel}>{T.connectCancel}</button>}
          {p.onBack && <button className="btn btn-ghost btn-full" onClick={p.onBack}>{DT.recoverBack}</button>}
        </DeviceScreen>
      );
    case 'show':
      return (
        <DeviceScreen title={DT.rotateNewTitle}>
          <PrintScope />
          <p>{T.codeWhy}</p>
          <RecoveryCodeBox code={p.newCode ?? ''} testid="new-recovery-code" />
          <p><strong>{T.codeOnce}</strong></p>
          <p>{T.codePaper}</p>
          <p style={{ fontSize: '0.875rem' }}>{T.codeNever}</p>
          <button className="btn btn-secondary btn-full" onClick={() => window.print()}>{T.codePrint}</button>
          {st.error && <Notice kind="error">{st.error}</Notice>}
          <label className="device-check">
            <input type="checkbox" checked={st.checked} onChange={e => p.onWritten?.(e.target.checked)} />
            <span>{T.codeKeptBox}</span>
          </label>
          <button className="btn btn-primary btn-full btn-lg" onClick={p.onWrittenContinue} disabled={!st.checked}>{T.codeKeptButton}</button>
          <button className="btn btn-ghost btn-full" onClick={p.onCancel}>{T.connectCancel}</button>
        </DeviceScreen>
      );
    case 'enter':
      return (
        <DeviceScreen title={DT.rotateTitle}>
          {st.error && <Notice kind="error">{st.error}</Notice>}
          <div className="form-group">
            <label className="form-label" htmlFor="rotate-old">{DT.rotateOldLabel}</label>
            <CodeInput id="rotate-old" value={code} onChange={setCode} disabled={st.busy} />
          </div>
          <div className="form-group" style={{ marginBottom: '1.5rem' }}>
            <label className="form-label" htmlFor="rotate-new">{DT.rotateNewLabel}</label>
            <CodeInput id="rotate-new" value={typed} onChange={setTyped} disabled={st.busy} />
          </div>
          {p.passwordCheck && !byHello && <PasswordField id="rotate-password" value={pw.value} onChange={pw.set} hint={PW.rotateHint} disabled={st.busy} />}
          {p.passwordCheck && p.hello && <HelloSwitch choice={p.hello} disabled={st.busy} />}
          <button className="btn btn-primary btn-full btn-lg" onClick={() => p.onRotateSubmit(code, typed, p.passwordCheck ? (byHello ? WITH_HELLO : pw.take()) : undefined)} disabled={st.busy || !code.trim() || !typed.trim() || (p.passwordCheck === true && !byHello && !pw.value)}>{DT.rotateSubmit}</button>
          <button className="btn btn-ghost btn-full" onClick={p.onCancel}>{T.connectCancel}</button>
        </DeviceScreen>
      );
    case 'waiting':
      return (
        <DeviceScreen title={DT.rotateTitle}>
          {!st.stale && <Notice kind="info">{DT.recoverWaiting}</Notice>}
          {!st.stale && <p>{st.byAdminCode ? DT.recoverAskAdmin : DT.recoverMail}</p>}
          {!st.stale && st.confirmCode && <p>{st.byAdminCode ? DT.recoverAskAdminCompare : DT.recoverCompare} <strong>{st.confirmCode}</strong></p>}
          {st.error && <Notice kind="error">{st.error}</Notice>}
          <button className="btn btn-ghost btn-full" onClick={p.onCancel}>{T.connectCancel}</button>
        </DeviceScreen>
      );
    case 'finishing':
      return <DeviceScreen title={DT.rotateTitle}><Notice kind="info">{DT.recoverFinishing}</Notice></DeviceScreen>;
    case 'done':
      return (
        <DeviceScreen title={DT.rotateTitle}>
          <Notice kind="success">{DT.rotateDone}</Notice>
          <button className="btn btn-primary btn-full btn-lg" onClick={p.onDone}>{T.connectedContinue}</button>
        </DeviceScreen>
      );
  }
}

export function RecoverPage({ kind, onBack, client = deviceClient }: { kind: 'reset' | 'rotate'; onBack?: () => void; client?: DeviceClient }) {
  const { adoptSessionUser } = useAuth();
  const navigate = useNavigate();
  const modes = useCheckModes(client);
  // The recovery also makes what this computer confirms with, in the same step: asked of the gateway, never guessed.
  const [chosePassword, setChosePassword] = useState(false);
  const newCheck = kind !== 'reset' ? null : chosePassword ? 'password' as const : modes?.newCheckWith ?? null;
  const newCheckRef = useRef<{ check: 'touch' | 'password' | null; chosen: boolean }>({ check: null, chosen: false });
  newCheckRef.current = { check: newCheck, chosen: chosePassword };
  const passwordCheck = kind === 'rotate' && modes?.checkWith === 'password';
  const hello = useHelloChoice(kind === 'rotate' ? modes : undefined);
  // Read when the person submits, so the driver is not rebuilt (and a shown new code not lost) when the answer arrives.
  const passwordCheckRef = useRef(false);
  passwordCheckRef.current = passwordCheck;
  const driver = useMemo(() => new RecoverDriver({
    client,
    get passwordCheck() { return passwordCheckRef.current; },
    open: url => { window.open(url, '_blank', 'noopener'); },
    // A recovery stays on its last screen: the person is taken into the app only when they press on. Adopting them here would put the
    // dashboard in its place, and nobody would say that their mandates have stopped.
    ...(kind === 'rotate' ? { onSignedIn: adoptSessionUser } : {}),
    get newCheck() { return newCheckRef.current.check; },
    get passwordChosen() { return newCheckRef.current.chosen; },
    checkKeyMissing: async () => { const r = await client.platformCapabilities(); if (!r.ok) throw new Error('unknown'); return checkModesOf(r.data).checkWith === null; },
  }, kind), [client, kind, adoptSessionUser]);
  const state = useDriver(driver);
  // Picks up a recovery that is already running (reload, the emailed link's callback). The page waits for the answer, so no start form flashes.
  const [resumed, setResumed] = useState(false);
  const resumeStarted = useRef<RecoverDriver | null>(null);
  useEffect(() => {
    if (!modes) return;
    if (resumeStarted.current === driver) return;
    resumeStarted.current = driver;
    void driver.resume().catch(() => undefined).then(() => setResumed(true));
  }, [driver, kind, modes]);

  useEffect(() => () => driver.dispose(), [driver]);
  useEffect(() => {
    if (state.step !== 'waiting') return;
    const t = setInterval(() => { void driver.poll(); }, 2000);
    return () => clearInterval(t);
  }, [state.step, driver]);

  if (!resumed) return <DeviceScreen title={kind === 'reset' ? DT.recoverTitle : DT.rotateTitle}><Notice kind="info">{DT.loading}</Notice></DeviceScreen>;
  return (
    <RecoverScreen
      state={state}
      newCode={driver.newRecoveryCode()}
      onStart={(c, password, withoutCheck) => void driver.start(c, undefined, password, withoutCheck)}
      newCheck={newCheck}
      offerPasswordChoice={kind === 'reset' && modes?.passwordChoice === true}
      onChoosePassword={() => setChosePassword(true)}
      onNext={to => { void adoptSessionUser().then(ok => navigate(!ok ? '/' : to === 'mandates' ? '/mandates' : '/device-check-key', { replace: true }), () => navigate('/', { replace: true })); }}
      onCancel={() => void driver.cancel()}
      onRotateStart={() => void driver.rotateStart()}
      passwordCheck={passwordCheck}
      hello={hello}
      onRotateSubmit={(o, n, pw) => void driver.rotateSubmit(o, n, pw)}
      onWritten={c => driver.toggleWritten(c)}
      onWrittenContinue={() => driver.writtenDown()}
      onBack={onBack}
      // In the app, not a page load: a load would drop the page session held in memory and sign the person out.
      onDone={() => { void (kind === 'reset' ? adoptSessionUser().catch(() => false) : Promise.resolve(true)).then(() => navigate('/', { replace: true })); }}
    />
  );
}
