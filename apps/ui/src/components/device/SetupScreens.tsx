import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { T, DRAFT, PW } from '../../lib/device-texts';
import { DeviceClient, deviceClient } from '../../lib/device-client';
import { SetupDriver, type SetupState } from '../../lib/setup-driver';
import { spClient } from '../../lib/sp-client';
import { useAuth } from '../../contexts/AuthContext';
import { LoginPage } from '../../pages/LoginPage';
import { RecoveryCodeBox } from '@suveren/approval-card/components/DeviceFrame';
import { ConnectWaiting } from './ConnectWaiting';
import { DeviceScreen, Notice, PrintScope, useDriver } from './DeviceScreen';
import { RecoverPage } from './RecoverScreens';
import { AddThisComputer } from './PairingPages';
import { PT } from '../../lib/pairing-texts';
import { ACCOUNT_KEY_PARAM } from './StartScreens';
import { ShellSkeleton } from './NextPageSkeleton';
import { checkModesOf, passwordChoiceOf } from '../../lib/check-modes';
import { isMacBrowser, touchIdNoticeOf } from '../../lib/touch-id-notice';
import { PasswordField, usePasswordInput } from './PasswordField';
import { TestServerNote } from './TestServerNote';
import { useSpUrl } from '../../lib/use-sp-url';

export interface SetupScreenProps {
  state: SetupState;
  /** The master code, for the one screen that shows it. */
  code: string | null;
  /** Begin the set-up again (after a cancel or a failed start). */
  /** `password`: only on a computer whose check is the unlock password. */
  onBegin: (password?: string) => void;
  /** "Use my unlock password" on a Mac without Touch ID: only this press continues as a password computer. */
  onChoosePassword?: () => void;
  onConnect: () => void;
  onCancel: () => void;
  /** The stuck set-up of an account already connected: cancel it and show a new master code. */
  onRestart?: () => void;
  /** The same screen: back to the other ways to set up this computer (only where the page offers them). */
  onOtherWays?: () => void;
  onKept: (checked: boolean) => void;
  onFinish: () => void;
  onRetrySignIn: () => void;
  onDone: () => void;
  onRecover?: () => void;
  /** This computer makes its check key at the start (one touch): say what the touch is for before the Mac asks. */
  touchForCheckKey?: boolean;
  /** A Mac whose Touch ID program is missing or damaged (lib/touch-id-notice.ts): said on every set-up screen but the master code. */
  helperNotice?: string | null;
  /** The Authority Server's address as the gateway reports it: the Connect screen says when it is Suveren's test server. */
  asUrl?: string;
}

/** DEC-91: Connect, the master code with its tick and the one condition on one screen, Connected. No name screen. */
export function SetupScreen(p: SetupScreenProps) {
  const st = p.state;
  const pw = usePasswordInput();

  switch (st.step) {
    case 'start':
      return (
        <DeviceScreen title={T.nameTitle}>
          {p.helperNotice && <Notice kind="error">{p.helperNotice}</Notice>}
          {st.busy && p.touchForCheckKey && <Notice kind="info">{DRAFT.touchCheckKeyWaiting}</Notice>}
          {st.error && <Notice kind="error">{st.error}</Notice>}
          {st.offerPasswordChoice && (
            <>
              <p data-testid="setup-password-choice-line">{PW.noTouchChoice}</p>
              <button className="btn btn-primary btn-full btn-lg" data-testid="setup-password-choice" onClick={p.onChoosePassword}>{PW.noTouchChoiceButton}</button>
            </>
          )}
          {st.offerPasswordChoice ? null : st.needsPassword ? (
            <>
              <PasswordField id="setup-password" value={pw.value} onChange={pw.set} hint={PW.setupHint} disabled={st.busy}
                onEnter={() => { if (pw.value && !st.busy) p.onBegin(pw.take()); }} />
              <button className="btn btn-primary btn-full btn-lg" data-testid="setup-begin-password" onClick={() => p.onBegin(pw.take())} disabled={st.busy || !pw.value}>{PW.setupButton}</button>
            </>
          ) : (
            <button className="btn btn-primary btn-full btn-lg" onClick={() => p.onBegin()} disabled={st.busy}>{T.nameTitle}</button>
          )}
          {p.onRecover && <button className="btn btn-ghost btn-full" onClick={p.onRecover}>{DRAFT.recoverLink}</button>}
        </DeviceScreen>
      );
    case 'stuck':
      if (st.restart) {
        return (
          <DeviceScreen title={T.nameTitle}>
            <p>{DRAFT.setupResumeWhy}</p>
            {st.error && <Notice kind="error">{st.error}</Notice>}
            <button className="btn btn-primary btn-full btn-lg" data-testid="setup-restart" onClick={p.onRestart} disabled={st.busy}>{DRAFT.setupResumeButton}</button>
            {p.onOtherWays && <button className="btn btn-ghost btn-full" data-testid="setup-other-ways" onClick={p.onOtherWays} disabled={st.busy}>{DRAFT.setupOtherWays}</button>}
          </DeviceScreen>
        );
      }
      return (
        <DeviceScreen title={T.nameTitle}>
          {st.error && <Notice kind="error">{st.error}</Notice>}
          <button className="btn btn-primary btn-full btn-lg" onClick={p.onCancel} disabled={st.busy}>{T.connectCancel}</button>
        </DeviceScreen>
      );
    case 'connect':
      return (
        <DeviceScreen title={T.connectTitle}>
          {p.helperNotice && <Notice kind="error">{p.helperNotice}</Notice>}
          <p>{T.connectWhy}</p>
          <p>{T.connectHow}</p>
          <TestServerNote asUrl={p.asUrl} />
          {st.error && <Notice kind="error">{st.error}</Notice>}
          <button className="btn btn-primary btn-full btn-lg" onClick={p.onConnect} disabled={st.busy}>{T.connectButton}</button>
          <button className="btn btn-ghost btn-full" onClick={p.onCancel}>{T.connectCancel}</button>
        </DeviceScreen>
      );
    case 'waiting':
      // Start again = cancel this set-up (its code is dropped) and begin anew from the start button.
      return (
        <ConnectWaiting error={st.error} onStartAgain={p.onCancel}>
          <button className="btn btn-ghost btn-full" onClick={p.onCancel}>{T.connectCancel}</button>
        </ConnectWaiting>
      );
    case 'code':
      return (
        <DeviceScreen title={T.codeTitle}>
          <PrintScope />
          {st.error && <Notice kind="error">{st.error}</Notice>}
          <p>{T.codeWhy}</p>
          <RecoveryCodeBox code={p.code ?? ''} />
          <p><strong>{T.codeOnce}</strong></p>
          <p>{T.codePaper}</p>
          <p style={{ fontSize: '0.875rem' }}>{T.codeNever}</p>
          <button className="btn btn-secondary btn-full" onClick={() => window.print()}>{T.codePrint}</button>
          <p>{T.conditionBody}</p>
          <label className="device-check">
            <input type="checkbox" checked={st.checked} disabled={st.busy} onChange={e => p.onKept(e.target.checked)} />
            <span>{T.codeKeptBox}</span>
          </label>
          <button className="btn btn-primary btn-full btn-lg" onClick={p.onFinish} disabled={!st.checked || st.busy}>{T.codeKeptButton}</button>
          <button className="btn btn-ghost btn-full" onClick={p.onCancel} disabled={st.busy}>{T.codeCancel}</button>
        </DeviceScreen>
      );
    case 'connected':
      return (
        <DeviceScreen title={T.connectedTitle}>
          {p.helperNotice && <Notice kind="error">{p.helperNotice}</Notice>}
          {st.account && st.signedIn && <Notice kind="success">{T.connectedAs(st.account.name, st.account.email)}</Notice>}
          {st.error && <Notice kind="error">{st.error}</Notice>}
          {st.signedIn
            ? <button className="btn btn-primary btn-full btn-lg" onClick={p.onDone}>{T.connectedContinue}</button>
            : <button className="btn btn-primary btn-full btn-lg" onClick={p.onRetrySignIn} disabled={st.busy}>{DRAFT.tryAgain}</button>}
        </DeviceScreen>
      );
  }
}

/** The set-up page. `?way=recover|add`: chosen on the start page by a person whose account already has a device. */
export function SetupPage(p: { client?: DeviceClient; onOtherWays?: () => void }) {
  const [way] = useState(() => (typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('way')));
  return way === 'recover' || way === 'add' ? <NotSetUpScreen client={p.client} way={way} /> : <SetUpThisComputer {...p} />;
}

/** The set-up of this computer, on the gateway page (signed in, with a page session). */
function SetUpThisComputer({ client = deviceClient, onOtherWays }: { client?: DeviceClient; /** Back to the choices of NotSetUpScreen. */ onOtherWays?: () => void }) {
  const { adoptSessionUser, pageSessionOpen } = useAuth();
  const navigate = useNavigate();
  const [recover, setRecover] = useState(false);
  /** After Continue on the done screen: the dashboard greyed out (DEC-100) until the signed-in person is adopted, never a sign-in flash. */
  const [leaving, setLeaving] = useState(false);
  // Read when the set-up begins: the driver is built once, so a started set-up is never dropped when this resolves.
  const wantCheckKey = useRef(false);
  // A computer without Touch ID gives its check with the unlock password: asked first, sent with the start.
  const passwordCheck = useRef(false);
  // An Apple silicon Mac without Touch ID right now: offered, never begun by itself.
  const passwordChoice = useRef(false);
  const [helperNotice, setHelperNotice] = useState<string | null>(null);
  const spUrl = useSpUrl();
  const driver = useMemo(() => new SetupDriver({ client, open: url => { window.open(url, '_blank', 'noopener'); }, passwordCheck: () => passwordCheck.current, passwordChoice: () => passwordChoice.current, wantCheckKey: () => wantCheckKey.current }), [client]);
  const state = useDriver(driver);

  // The set-up begins by itself (DEC-91), but only once the gateway has said whether this computer can make a
  // check key (one touch): it is asked first, never guessed, so a Touch ID Mac is never set up without one.
  useEffect(() => {
    let live = true;
    void (async () => {
      // Yield once first: React's development double mount runs this effect and its clean-up back to back, and
      // only the second run may begin the set-up (the first one's clean-up would drop the code it was shown).
      await Promise.resolve();
      if (!live) return;
      // A recovery on this fresh gateway is already running (the emailed link's callback lands here): its page carries on, set-up does not begin.
      const st = await client.status();
      if (!live) return;
      if (st.ok && st.data.recovery?.recoveryPending && st.data.recovery.kind === 'reset') { setRecover(true); return; }
      if (pageSessionOpen) {
        const r = await client.platformCapabilities();
        const m = checkModesOf(r.ok ? r.data : null);
        passwordCheck.current = m.newCheckWith === 'password';
        passwordChoice.current = r.ok && passwordChoiceOf(r.data);
        wantCheckKey.current = r.ok && (r.data as { available?: boolean }).available === true && !passwordCheck.current;
        setHelperNotice(touchIdNoticeOf(r.ok ? r.data : null, isMacBrowser()));
      }
      if (live) await driver.resume();
    })();
    return () => { live = false; driver.dispose(); };
    // Once per page: re-running would see the set-up this effect just began as "unfinished" and drop its code.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [driver, client]);
  // While the browser step is open, look at it every two seconds.
  useEffect(() => {
    if (state.step !== 'waiting') return;
    const t = setInterval(() => { void driver.poll(); }, 2000);
    return () => clearInterval(t);
  }, [state.step, driver]);

  if (recover) return <RecoverPage kind="reset" onBack={() => setRecover(false)} />;
  if (leaving) return <ShellSkeleton page="dashboard" />;
  return (
    <SetupScreen
      state={state}
      code={driver.recoveryCode()}
      asUrl={spUrl}
      onBegin={pw => void driver.begin(pw)}
      onChoosePassword={() => driver.choosePassword()}
      onConnect={() => void driver.connect()}
      onCancel={() => void driver.cancel()}
      onRestart={() => void driver.restart()}
      onOtherWays={onOtherWays ? () => { void driver.leave().then(ok => { if (ok) onOtherWays(); }); } : undefined}
      onKept={c => driver.toggleKept(c)}
      onFinish={() => void driver.finish()}
      onRetrySignIn={() => void driver.retrySignIn()}
      onDone={() => {
        // Wait for the person to be adopted BEFORE leaving: navigating first let the guard of '/' see nobody signed in
        // and show the unlock screen for a moment (the flash after set-up).
        setLeaving(true);
        void (async () => {
          await spClient.detectDeviceDecisions();
          await adoptSessionUser();
          navigate('/', { replace: true });
        })();
      }}
      onRecover={() => setRecover(true)}
      touchForCheckKey={wantCheckKey.current}
      helperNotice={helperNotice}
    />
  );
}

/**
 * A password gateway whose computer has no device key yet, after the unlock: the person connects it to the account
 * (the set-up of this computer, Connect first), or adds it from a device they have, or uses the master code. The
 * account-key sign-in (today's, inside the page session) has no visible link (2026-12-06): `?account-key` in the address
 * opens it, for test stacks and support.
 */
export function NotSetUpScreen({ client = deviceClient, way }: { client?: DeviceClient; /** The way chosen on the start page: straight to it. */ way?: 'recover' | 'add' } = {}) {
  const wantsKey = typeof window !== 'undefined' && new URLSearchParams(window.location.search).has(ACCOUNT_KEY_PARAM);
  const [view, setView] = useState<'checking' | 'choose' | 'connect' | 'key' | 'recover' | 'add'>(way ?? (wantsKey ? 'key' : 'checking'));
  // DEC-93: the start access already connected this computer's account and the page was closed before the set-up
  // finished (at the master code, or by a lock or restart): the set-up carries on, not the choice of how to begin.
  useEffect(() => {
    if (view !== 'checking') return;
    let live = true;
    void client.status().then(r => {
      if (live) setView(r.ok && !r.data.setUp && r.data.preConnected ? 'connect' : 'choose');
    }, () => { if (live) setView('choose'); });
    return () => { live = false; };
  }, [client, view]);
  if (view === 'checking') return <DeviceScreen title={T.unlockTitle}>{null}</DeviceScreen>;
  // Not SetupPage: that one reads `?way=` from the address, and a person who chose the wrong way could then never reach Connect.
  if (view === 'connect') return <SetUpThisComputer client={client} onOtherWays={() => setView('choose')} />;
  if (view === 'key') return <LoginPage />;
  if (view === 'recover') return <RecoverPage kind="reset" onBack={() => setView('choose')} />;
  if (view === 'add') return <AddThisComputer onBack={() => setView('choose')} />;
  return <NotSetUpChoices onConnect={() => setView('connect')} onAdd={() => setView('add')} onRecover={() => setView('recover')} />;
}

/** The three ways a computer that is not set up begins: Connect, add it from a device, or the master code. */
export function NotSetUpChoices({ onConnect, onAdd, onRecover }: { onConnect: () => void; onAdd: () => void; onRecover: () => void }) {
  return (
    <DeviceScreen title={T.unlockTitle}>
      <Notice kind="info">{T.deviceNotSetUp}</Notice>
      <button className="btn btn-primary btn-full btn-lg" onClick={onConnect}>{T.connectButton}</button>
      <button className="btn btn-secondary btn-full" onClick={onAdd}>{PT.addComputerLink}</button>
      <button className="btn btn-ghost btn-full" onClick={onRecover}>{DRAFT.recoverLink}</button>
    </DeviceScreen>
  );
}
