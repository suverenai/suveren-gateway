import { RecoveryCodeBox } from '@suveren/approval-card/components/DeviceFrame';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { DRAFT, PW, T } from '../../lib/device-texts';
import { DeviceClient, deviceClient } from '../../lib/device-client';
import { RecoverDriver, type RecoverState } from '../../lib/recover-driver';
import { useAuth } from '../../contexts/AuthContext';
import { PasswordField, usePasswordInput } from './PasswordField';
import { HelloSwitch, useHelloChoice } from './HelloChoice';
import { WITH_HELLO, type CheckSecret } from '../../lib/check-secret';
import { useCheckModes } from '../../lib/use-check-modes';
import { CodeInput, DeviceScreen, Notice, PrintScope, useDriver } from './DeviceScreen';

export interface RecoverScreenProps {
  state: RecoverState;
  /** The new code of a replacement, shown once. */
  newCode?: string | null;
  onStart: (code: string) => void;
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
          <DeviceScreen title={DRAFT.recoverTitle}>
            <p>{DRAFT.recoverWhy}</p>
            {st.error && <Notice kind="error">{st.error}</Notice>}
            <div className="form-group" style={{ marginBottom: '1.5rem' }}>
              <label className="form-label" htmlFor="recover-code">{DRAFT.recoverCodeLabel}</label>
              <CodeInput id="recover-code" value={code} onChange={setCode} disabled={st.busy} />
              <div className="form-hint">{T.codeNever}</div>
            </div>
            <button className="btn btn-primary btn-full btn-lg" onClick={() => p.onStart(code)} disabled={st.busy || !code.trim()}>{DRAFT.recoverButton}</button>
            {st.pending && <button className="btn btn-ghost btn-full" data-testid="recover-pending-cancel" onClick={p.onCancel}>{T.connectCancel}</button>}
            {p.onBack && <button className="btn btn-ghost btn-full" onClick={p.onBack}>{DRAFT.recoverBack}</button>}
          </DeviceScreen>
        );
      case 'waiting':
        return (
          <DeviceScreen title={DRAFT.recoverTitle}>
            {!st.stale && <Notice kind="info">{DRAFT.recoverWaiting}</Notice>}
            {!st.stale && <p>{DRAFT.recoverMail}</p>}
            {!st.stale && st.confirmCode && <p>{DRAFT.recoverCompare} <strong>{st.confirmCode}</strong></p>}
            {st.removes.length > 0 && (
              <>
                <p>{DRAFT.recoverRemoves}</p>
                <ul>{st.removes.map((r, i) => <li key={i}>{r.label}</li>)}</ul>
              </>
            )}
            {st.hadPendingReset && <Notice kind="info">{DRAFT.recoverPendingClosed}</Notice>}
            {st.error && <Notice kind="error">{st.error}</Notice>}
            <button className="btn btn-ghost btn-full" onClick={p.onCancel}>{T.connectCancel}</button>
          </DeviceScreen>
        );
      case 'finishing':
        return <DeviceScreen title={DRAFT.recoverTitle}><Notice kind="info">{DRAFT.recoverFinishing}</Notice></DeviceScreen>;
      case 'done':
        return (
          <DeviceScreen title={DRAFT.recoverTitle}>
            {st.signedIn ? <Notice kind="success">{DRAFT.recoverDone}</Notice> : <Notice kind="error">{st.error ?? DRAFT.recoverDoneNoSignin}</Notice>}
            <button className="btn btn-primary btn-full btn-lg" onClick={p.onDone}>{T.connectedContinue}</button>
          </DeviceScreen>
        );
    }
  }

  switch (st.step) {
    case 'intro':
      return (
        <DeviceScreen title={DRAFT.rotateTitle}>
          <p>{DRAFT.rotateWhy}</p>
          {st.error && <Notice kind="error">{st.error}</Notice>}
          <button className="btn btn-primary btn-full btn-lg" onClick={p.onRotateStart} disabled={st.busy}>{DRAFT.rotateStart}</button>
          {st.pending && <button className="btn btn-ghost btn-full" data-testid="recover-pending-cancel" onClick={p.onCancel}>{T.connectCancel}</button>}
          {p.onBack && <button className="btn btn-ghost btn-full" onClick={p.onBack}>{DRAFT.recoverBack}</button>}
        </DeviceScreen>
      );
    case 'show':
      return (
        <DeviceScreen title={DRAFT.rotateNewTitle}>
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
        <DeviceScreen title={DRAFT.rotateTitle}>
          {st.error && <Notice kind="error">{st.error}</Notice>}
          <div className="form-group">
            <label className="form-label" htmlFor="rotate-old">{DRAFT.rotateOldLabel}</label>
            <CodeInput id="rotate-old" value={code} onChange={setCode} disabled={st.busy} />
          </div>
          <div className="form-group" style={{ marginBottom: '1.5rem' }}>
            <label className="form-label" htmlFor="rotate-new">{DRAFT.rotateNewLabel}</label>
            <CodeInput id="rotate-new" value={typed} onChange={setTyped} disabled={st.busy} />
          </div>
          {p.passwordCheck && !byHello && <PasswordField id="rotate-password" value={pw.value} onChange={pw.set} hint={PW.rotateHint} disabled={st.busy} />}
          {p.passwordCheck && p.hello && <HelloSwitch choice={p.hello} disabled={st.busy} />}
          <button className="btn btn-primary btn-full btn-lg" onClick={() => p.onRotateSubmit(code, typed, p.passwordCheck ? (byHello ? WITH_HELLO : pw.take()) : undefined)} disabled={st.busy || !code.trim() || !typed.trim() || (p.passwordCheck === true && !byHello && !pw.value)}>{DRAFT.rotateSubmit}</button>
          <button className="btn btn-ghost btn-full" onClick={p.onCancel}>{T.connectCancel}</button>
        </DeviceScreen>
      );
    case 'waiting':
      return (
        <DeviceScreen title={DRAFT.rotateTitle}>
          {!st.stale && <Notice kind="info">{DRAFT.recoverWaiting}</Notice>}
          {!st.stale && <p>{DRAFT.recoverMail}</p>}
          {!st.stale && st.confirmCode && <p>{DRAFT.recoverCompare} <strong>{st.confirmCode}</strong></p>}
          {st.error && <Notice kind="error">{st.error}</Notice>}
          <button className="btn btn-ghost btn-full" onClick={p.onCancel}>{T.connectCancel}</button>
        </DeviceScreen>
      );
    case 'finishing':
      return <DeviceScreen title={DRAFT.rotateTitle}><Notice kind="info">{DRAFT.recoverFinishing}</Notice></DeviceScreen>;
    case 'done':
      return (
        <DeviceScreen title={DRAFT.rotateTitle}>
          <Notice kind="success">{DRAFT.rotateDone}</Notice>
          <button className="btn btn-primary btn-full btn-lg" onClick={p.onDone}>{T.connectedContinue}</button>
        </DeviceScreen>
      );
  }
}

export function RecoverPage({ kind, onBack, client = deviceClient }: { kind: 'reset' | 'rotate'; onBack?: () => void; client?: DeviceClient }) {
  const { adoptSessionUser } = useAuth();
  const navigate = useNavigate();
  const modes = useCheckModes(client, kind === 'rotate');
  const passwordCheck = kind === 'rotate' && modes?.checkWith === 'password';
  const hello = useHelloChoice(kind === 'rotate' ? modes : undefined);
  // Read when the person submits, so the driver is not rebuilt (and a shown new code not lost) when the answer arrives.
  const passwordCheckRef = useRef(false);
  passwordCheckRef.current = passwordCheck;
  const driver = useMemo(() => new RecoverDriver({
    client,
    get passwordCheck() { return passwordCheckRef.current; },
    open: url => { window.open(url, '_blank', 'noopener'); },
    onSignedIn: adoptSessionUser,
  }, kind), [client, kind, adoptSessionUser]);
  const state = useDriver(driver);
  // Picks up a recovery that is already running (reload, the emailed link's callback). The page waits for the answer, so no start form flashes.
  const [resumed, setResumed] = useState(false);
  const resumeStarted = useRef<RecoverDriver | null>(null);
  useEffect(() => {
    if (kind === 'rotate' && !modes) return;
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

  if (!resumed) return <DeviceScreen title={kind === 'reset' ? DRAFT.recoverTitle : DRAFT.rotateTitle}><Notice kind="info">{DRAFT.loading}</Notice></DeviceScreen>;
  return (
    <RecoverScreen
      state={state}
      newCode={driver.newRecoveryCode()}
      onStart={c => void driver.start(c)}
      onCancel={() => void driver.cancel()}
      onRotateStart={() => void driver.rotateStart()}
      passwordCheck={passwordCheck}
      hello={hello}
      onRotateSubmit={(o, n, pw) => void driver.rotateSubmit(o, n, pw)}
      onWritten={c => driver.toggleWritten(c)}
      onWrittenContinue={() => driver.writtenDown()}
      onBack={onBack}
      // In the app, not a page load: a load would drop the page session held in memory and sign the person out.
      onDone={() => navigate('/', { replace: true })}
    />
  );
}
