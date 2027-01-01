import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { T, DRAFT, textForCode as textForCodeAny, startCodeHint, type TextContext } from '../../lib/device-texts';
import { deviceClient, type ConnectAccount } from '../../lib/device-client';
import { checkNewPassword } from '../../lib/password-form';
import { turnOnTouchUnlock, touchNeedsNotice } from '../../lib/touch-unlock';
import { carriedClaim, hasOpener, takeOpener } from '../../lib/start-claim';
import { useAuth } from '../../contexts/AuthContext';
import { DeviceScreen, Notice } from './DeviceScreen';
import { PasswordScreen } from './PasswordScreen';
import { TouchNotOnYet, type TouchReason } from './TouchNotOnYet';
import { UnlockSkeleton } from './UnlockScreen';
import { ConnectWaiting } from './ConnectWaiting';
import { TestServerNote } from './TestServerNote';
import { PT } from '../../lib/pairing-texts';
import { useSpUrl } from '../../lib/use-sp-url';

/** `/login?account-key`: the ordinary sign-in, without the move to /start (DEC-93's way back to today's sign-in). */
export const ACCOUNT_KEY_PARAM = 'account-key';

type Step =
  | { step: 'connect'; busy: boolean; error?: string }
  | { step: 'waiting' }
  | { step: 'touch'; password: string; reason: TouchReason; next: string }
  /** `way` instead of an account: the person goes on with a device they have or the master code, not with Connect. */
  | { step: 'password'; account?: ConnectAccount; way?: OtherWay; busy: boolean; error?: string; success?: string };

/** The ways into an account that already has a device (Connect refuses it and names them). */
export type OtherWay = 'recover' | 'add';

/**
 * DEC-93 + DEC-91: the set-up of a gateway nobody has used, without an account key. Connect first (the one-time
 * start session), then the unlock password (the vault is created bound to the connected account; Touch ID is turned
 * on where this computer has it, DEC-92), then set-up continues with the master code. The start token lives only in
 * this component's memory. A page closed after Connect and before the password resumes: the same setup code opens a
 * new start session that takes the Connect over, and the page goes straight to the password.
 */
export function StartPage() {
  const navigate = useNavigate();
  const { openPageSession, refreshAccess } = useAuth();
  const [st, setSt] = useState<Step>({ step: 'connect', busy: false });
  const token = useRef<string | null>(null);
  const [claim, setClaim] = useState(carriedClaim());
  /** A single-use opener came in the address: no field to type, until it fails. */
  const [openerCarried] = useState(hasOpener());
  /** Open a start session with the typed or carried code, else with the opener (used up here, once). */
  const openStart = (code: string) => {
    if (code) return deviceClient.startOpen(code);
    const o = takeOpener();
    return o ? deviceClient.startOpen(undefined, o) : deviceClient.startOpen(code);
  };
  const spUrl = useSpUrl();
  /** The gateway's computer (GET /auth/start/status), never the browser's: it decides where the page says to get a page with the code. */
  const [gatewayPlatform, setGatewayPlatform] = useState<string | undefined>(undefined);
  const platformRef = useRef<string | undefined>(undefined);
  const textForCode = (code: string | undefined, ctx: TextContext = {}): string => textForCodeAny(code, { ...ctx, gatewayPlatform: platformRef.current });

  /** The Connect made earlier is this session's now: on to the password, with the account it named. */
  const afterResume = async (t: string): Promise<void> => {
    const r = await deviceClient.startConnectStatus(t);
    if (r.ok && r.data.state === 'ready' && r.data.account) { setSt({ step: 'password', account: r.data.account, busy: false }); return; }
    token.current = null;
    setSt({ step: 'connect', busy: false, error: textForCode(r.ok ? (r.data.code ?? 'connect_failed') : r.code, { screen: 'connect' }) });
  };

  // Only a gateway that may still start this way shows it; any other goes to the ordinary sign-in. One whose Connect
  // already worked (this page was closed before the password) carries on at once when the code came in the address.
  useEffect(() => {
    let live = true;
    void deviceClient.startStatus().then(async r => {
      if (!live) return;
      if (!r.ok || !r.data.available) { navigate('/login', { replace: true }); return; }
      platformRef.current = r.data.platform;
      setGatewayPlatform(r.data.platform);
      const carried = carriedClaim();
      if (token.current) return;
      // A single-use opener in the address is exchanged for a start session at once, also on a fresh start: it is used
      // up here, not left valid until Connect. A carried code (typed or printed on a terminal) is used now only to resume.
      const viaOpener = hasOpener();
      if (!viaOpener && (!r.data.resume || !carried)) return;
      setSt({ step: 'connect', busy: true });
      const o = viaOpener ? await openStart('') : await openStart(carried);
      if (!live) return;
      if (!o.ok) { setSt({ step: 'connect', busy: false, error: textForCode(o.code, { screen: 'connect', retryAfterSeconds: o.retryAfterSeconds }) }); return; }
      token.current = o.data.startToken;
      if (o.data.resumed) await afterResume(o.data.startToken);
      else setSt({ step: 'connect', busy: false });
    });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navigate]);

  const connect = async () => {
    if (st.step !== 'connect' || st.busy) return;
    setSt({ step: 'connect', busy: true });
    if (!token.current) {
      const o = await openStart(claim);
      if (!o.ok) { setSt({ step: 'connect', busy: false, error: textForCode(o.code, { screen: 'connect', retryAfterSeconds: o.retryAfterSeconds }) }); return; }
      token.current = o.data.startToken;
      if (o.data.resumed) { await afterResume(o.data.startToken); return; }
    }
    const c = await deviceClient.startConnect(token.current);
    if (!c.ok) { setSt({ step: 'connect', busy: false, error: textForCode(c.code, { screen: 'connect' }) }); return; }
    window.open(c.data.authorizeUrl, '_blank', 'noopener');
    setSt({ step: 'waiting' });
  };

  /** The account already has a device: the unlock password first (it opens this computer's vault), then the chosen way. */
  const otherWay = async (way: OtherWay) => {
    if (st.step !== 'connect' || st.busy) return;
    setSt({ step: 'connect', busy: true });
    if (!token.current) {
      const o = await openStart(claim);
      if (!o.ok) { setSt({ step: 'connect', busy: false, error: textForCode(o.code, { screen: 'connect', retryAfterSeconds: o.retryAfterSeconds }) }); return; }
      token.current = o.data.startToken;
      if (o.data.resumed) { await afterResume(o.data.startToken); return; }
    }
    setSt({ step: 'password', way, busy: false });
  };

  // While the browser step runs: look every 2 seconds.
  useEffect(() => {
    if (st.step !== 'waiting' || !token.current) return;
    const t = token.current;
    const id = window.setInterval(() => {
      void deviceClient.startConnectStatus(t).then(r => {
        if (!r.ok) { setSt({ step: 'connect', busy: false, error: textForCode(r.code, { screen: 'connect' }) }); return; }
        if (r.data.state === 'waiting') return;
        if (r.data.state === 'ready' && r.data.account) { setSt({ step: 'password', account: r.data.account, busy: false }); return; }
        const code = r.data.state === 'expired' ? 'connect_timeout' : (r.data.code ?? 'connect_failed');
        setSt({ step: 'connect', busy: false, error: textForCode(code, { screen: 'connect', asCode: r.data.asCode }) });
      });
    }, 2000);
    return () => window.clearInterval(id);
  }, [st.step]);

  const setPassword = async (password: string, again: string) => {
    if (st.step !== 'password' || st.busy || !token.current) return;
    const local = checkNewPassword(password, again);
    if (local) { setSt({ ...st, error: local }); return; }
    setSt({ ...st, busy: true, error: undefined });
    const r = await deviceClient.startPassword(token.current, password, st.way !== undefined);
    const next = st.way ? `/device-setup?way=${st.way}` : '/device-setup';
    if (!r.ok) { setSt({ ...st, busy: false, error: textForCode(r.code, { screen: 'password', retryAfterSeconds: r.retryAfterSeconds }) }); return; }
    token.current = null;
    openPageSession(r.data.sessionToken);
    await refreshAccess();
    // DEC-92: Touch ID on where this computer has it, in the same step. Never blocks.
    setSt({ ...st, busy: true, success: DRAFT.touchSetupWaiting });
    const touch = await turnOnTouchUnlock(deviceClient, password);
    // Did not turn on where this computer has it: say so and offer another try; the password is kept only on that screen.
    if (touchNeedsNotice(touch)) { setSt({ step: 'touch', password, next, reason: { code: touch.code, retryAfterSeconds: touch.retryAfterSeconds } }); return; }
    navigate(next, { replace: true });
  };

  if (st.step === 'touch') {
    return <TouchNotOnYet password={st.password} reason={st.reason} onContinue={() => { navigate(st.next, { replace: true }); }} />;
  }

  if (st.step === 'password') {
    return (
      <>
        <PasswordScreen busy={st.busy} error={st.error} success={st.success} onSubmit={(p, a) => void setPassword(p, a)} />
        {st.way && !st.busy && <button className="btn btn-ghost btn-full" style={{ maxWidth: 416, margin: '0 auto', display: 'block' }} data-testid="start-way-back" onClick={() => setSt({ step: 'connect', busy: false })}>{DRAFT.recoverBack}</button>}
        {st.account && <p className="text-muted" style={{ textAlign: 'center' }}>{T.startConnectedAs(st.account.name, st.account.email)}</p>}
      </>
    );
  }
  if (st.step === 'waiting') {
    // Start again: a new Connect request (new state and challenge) in a new tab; the old one is simply not answered.
    return <ConnectWaiting onStartAgain={() => { setSt({ step: 'connect', busy: false }); }} />;
  }
  // Only once the gateway named its computer; not twice (a wrong code's message ends with the same sentence).
  const hint = gatewayPlatform !== undefined ? startCodeHint(gatewayPlatform) : '';
  const hintShown = hint !== '' && !st.error?.endsWith(hint);
  return (
    <DeviceScreen title={DRAFT.startTitle}>
      <p>{DRAFT.startWhy}</p>
      <p>{T.connectHow}</p>
      <TestServerNote asUrl={spUrl} />
      {((carriedClaim() === '' && !openerCarried) || !!st.error) && (
        <div className="form-group">
          <label className="form-label" htmlFor="start-setup-code">Setup code</label>
          <input id="start-setup-code" className="form-input" value={claim} onChange={e => setClaim(e.target.value)} autoComplete="off" spellCheck={false} aria-describedby={hintShown ? 'start-setup-code-hint' : undefined} />
          {hintShown && <div id="start-setup-code-hint" className="form-hint">{hint}</div>}
        </div>
      )}
      {st.error && <Notice kind="error">{st.error}</Notice>}
      <button className="btn btn-primary btn-full btn-lg" onClick={() => void connect()} disabled={st.busy}>{T.connectButton}</button>
      {/* An account that already has a device: the same two ways as on a set-up computer's choice (NotSetUpChoices). */}
      <p style={{ marginTop: '1.5rem' }}>{DRAFT.startHaveDevice}</p>
      <button className="btn btn-secondary btn-full" data-testid="start-add" onClick={() => void otherWay('add')} disabled={st.busy}>{PT.addComputerLink}</button>
      <button className="btn btn-ghost btn-full" data-testid="start-recover" onClick={() => void otherWay('recover')} disabled={st.busy}>{DRAFT.recoverLink}</button>
      {/* No account-key link here (approved copy B6): this page is offered only on a pristine vault (vault.isPristine:
          no unlock password, no API-key verifier, nothing stored). A gateway from before device keys has a vault with a
          verifier and no password, so it never comes here: it goes straight to the account-key sign-in (LoginOrStart). */}
    </DeviceScreen>
  );
}

/**
 * The ordinary sign-in, unless this gateway may still start without an account key (DEC-93): then the start page.
 * With the switch on, the sign-in greyed out (DEC-100) until the gateway answered: a new gateway goes straight to /start, every other
 * shows the sign-in. (Rendering the sign-in first made it flash for a second before /start on a new gateway.)
 * An unreadable answer shows the sign-in, never a blank page.
 */
export function LoginOrStart({ switchOn, children }: { switchOn: boolean; children: ReactNode }) {
  const navigate = useNavigate();
  // `/login?account-key` stays on the ordinary sign-in (a typed address; the start page no longer links to it).
  const wantsAccountKey = typeof window !== 'undefined' && new URLSearchParams(window.location.search).has(ACCOUNT_KEY_PARAM);
  const [decided, setDecided] = useState(!switchOn || wantsAccountKey);
  useEffect(() => {
    if (!switchOn || wantsAccountKey) { setDecided(true); return; }
    let live = true;
    void deviceClient.startStatus().then(r => {
      if (!live) return;
      if (r.ok && r.data.available) navigate('/start', { replace: true });
      else setDecided(true);
    }, () => { if (live) setDecided(true); });
    return () => { live = false; };
  }, [switchOn, wantsAccountKey, navigate]);
  return decided ? <>{children}</> : <UnlockSkeleton pageUnknown />;
}
