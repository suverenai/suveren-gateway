import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { JoinCompare, joinErrorText, S13, type AdminJoinApi, type JoinCheck, type JoinRequestView, type JoinResult, type JoinState, type MemberJoinApi } from '@suveren/approval-card/mandate-screens';
import { spClient } from '../../lib/sp-client';
import { useCheckModes } from '../../lib/use-check-modes';
import { teamRefusalText } from '../../lib/give-error-text';
import { PW } from '../../lib/device-texts';
import { PasswordField, usePasswordInput } from './PasswordField';
import { HelloSwitch, useHelloChoice } from './HelloChoice';
import { WITH_HELLO, type CheckSecret } from '../../lib/check-secret';

/** What the screen does with a check answer: the same for both sides. */
function afterCheck(r: JoinResult<JoinCheck>): JoinState {
  if (!r.ok) {
    if (r.code === 'tries_used') return { phase: 'locked' };
    return { phase: 'error', text: joinErrorText(r.code) };
  }
  if (r.match) return { phase: 'matched' };
  return r.triesLeft === 0 ? { phase: 'locked' } : { phase: 'wrong', triesLeft: r.triesLeft };
}

const POLL_MS = 5000;

/**
 * The admin of a team with no member list: starts it (version 1, the admin alone, one touch or the unlock password). Nothing is
 * assumed here: the gateway answers whether it worked, and the host asks the view again.
 */
function ListStartCard({ teamId, api, onStarted, yourName, signingDevices }: { teamId: string; api: AdminJoinApi; onStarted: () => void; yourName: string; signingDevices: number }) {
  const [state, setState] = useState<{ phase: 'idle' } | { phase: 'touch' } | { phase: 'error'; text: string }>({ phase: 'idle' });
  const modes = useCheckModes();
  const byPassword = modes?.checkWith === 'password';
  const hello = useHelloChoice(modes);
  const pw = usePasswordInput();
  const busy = state.phase === 'touch';
  const start = async () => {
    const password = byPassword ? (hello.hello ? WITH_HELLO : pw.take()) : undefined;
    if (byPassword && !password) { setState({ phase: 'error', text: PW.required }); return; }
    setState({ phase: 'touch' });
    const r = await (api.start as (teamId: string, password?: CheckSecret, name?: string) => ReturnType<AdminJoinApi['start']>)(teamId, password, yourName);
    if (r.ok) { setState({ phase: 'idle' }); onStarted(); return; }
    setState({ phase: 'error', text: teamRefusalText(r, c => joinErrorText(c)) });
    if (r.code === 'list_exists') onStarted();
  };
  // One device alone is the team's root with no recovery: the one next step is a second device, not the button.
  if (signingDevices < 2) {
    return (
      <div className="card tm-stack" data-testid="list-need-device">
        <h3 className="card-title">{S13.listStartTitle}</h3>
        <p>{S13.listStartIntro}</p>
        <p role="status" data-testid="list-need-device-text">{S13.listNeedDevice}</p>
        <Link className="btn btn-primary btn-full" data-testid="list-need-device-open" to="/devices">{S13.listNeedDeviceButton}</Link>
      </div>
    );
  }
  return (
    <div className="card tm-stack" data-testid="list-start">
      <h3 className="card-title">{S13.listStartTitle}</h3>
      <p>{S13.listStartIntro}</p>
      <p data-testid="list-start-name">{S13.listStartAs(yourName)} {S13.joinNameNotChecked(yourName)}</p>
      {byPassword && (
        <>
          {!hello.hello && <PasswordField id="list-start-password" value={pw.value} onChange={pw.set} hint={PW.teamHint} disabled={busy} />}
          <HelloSwitch choice={hello} disabled={busy} />
        </>
      )}
      {state.phase === 'error' && <p role="alert" data-testid="list-start-error" className="msg-error">{state.text}</p>}
      <button type="button" data-testid="list-start-sign" className="btn btn-primary btn-full" onClick={() => void start()} disabled={busy}>
        {busy ? (byPassword ? S13.joinBusyPassword : S13.giveBusy) : (byPassword ? S13.listStartPasswordButton : S13.listStartButton)}
      </button>
      <p style={{ color: 'var(--text-secondary)', fontSize: '0.875rem' }}>{byPassword ? S13.listStartPasswordNote : S13.listStartTouchNote}</p>
    </div>
  );
}

/**
 * The member's column on the gateway page (and, with the same props, the phone app): the person asked to join `teamId`
 * and compares identity codes with the admin. Everything shown is what the gateway answered, never remembered here: a
 * reload asks `view` again, so a match and a signed anchor survive it.
 */
export function JoinMemberHost({ teamId, teamName, adminName, memberName, api = spClient.memberJoin, onLocked, existing, again }: {
  teamId: string; teamName: string; adminName: string | null; memberName?: string; api?: MemberJoinApi;
  /** The person is already in the team and is being put on the member list (not a request to join): other words. */
  existing?: boolean;
  /** Their own statement about the admin was signed by a device that is gone: they sign it again, and nobody has to confirm anything. */
  again?: boolean;
  /** Three wrong codes: the request is withdrawn on this side (the host of the page does it). */
  onLocked: () => void;
}) {
  const [yourCode, setYourCode] = useState<string | null>(null);
  const [state, setState] = useState<JoinState>({ phase: 'compare' });
  const [typed, setTyped] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const locked = useRef(false);
  // A computer without Touch ID signs the anchor with the unlock password typed again.
  const modes = useCheckModes();
  const byPassword = modes?.checkWith === 'password';
  // Windows, unlock by Windows Hello on: Windows Hello in place of the typed password, the password below it.
  const hello = useHelloChoice(modes);
  const pw = usePasswordInput();

  // The page's callback in a ref: hosts pass a new function on every render, and the view below must be asked once per mount
  // (and per team), not again on every render of the page. Asked again, a spent anchor (the admin added the person a moment ago,
  // `anchored` is false then) put the compare card back on screen until the list answer caught up (owner's walk 2026-12-30).
  const onLockedRef = useRef(onLocked);
  onLockedRef.current = onLocked;
  const lock = useCallback(() => { if (!locked.current) { locked.current = true; onLockedRef.current(); } }, []);

  useEffect(() => {
    let live = true;
    void api.view(teamId).then(r => {
      if (!live) return;
      if (!r.ok) { setLoadError(joinErrorText(r.code)); return; }
      setYourCode(r.yourCode);
      if (r.anchored) setState({ phase: 'waiting' });
      else if (r.triesLeft === 0) { setState({ phase: 'locked' }); lock(); }
      else if (r.compared) setState({ phase: 'matched' });
    });
    return () => { live = false; };
  }, [api, teamId, lock]);

  // While waiting, the page's own polling of the team decides when the person is in; nothing is assumed here.
  if (loadError) return <p role="alert" className="msg-error" data-testid="join-load-error">{loadError}</p>;
  if (yourCode === null) return <p role="status">{S13.joinChecking}</p>;

  const check = async () => {
    setState({ phase: 'checking' });
    const next = afterCheck(await api.check(teamId, typed));
    setState(next);
    if (next.phase === 'locked') lock();
    if (next.phase === 'matched' || next.phase === 'locked') setTyped('');
  };
  const sign = async () => {
    const typed = byPassword ? (hello.hello ? WITH_HELLO : pw.take()) : undefined;   // a typed one is cleared whether it works or not
    if (byPassword && !typed) { setState({ phase: 'error', text: PW.required, matched: true }); return; }
    setState({ phase: 'touch' });
    const r = await (api.anchor as (teamId: string, password?: CheckSecret) => ReturnType<MemberJoinApi['anchor']>)(teamId, typed);
    // A refused password keeps the matched step with its words, so it can be typed again.
    setState(r.ok ? { phase: again ? 'done' : 'waiting' } : { phase: 'error', text: teamRefusalText(r, c => joinErrorText(c)), matched: r.code !== 'not_compared' });
  };
  const admin = adminName ?? S13.heldAdminUnknown;
  return (
    <>
      {byPassword && (state.phase === 'matched' || state.phase === 'touch' || (state.phase === 'error' && state.matched === true)) && (
        <>
          {!hello.hello && <PasswordField id="join-member-password" value={pw.value} onChange={pw.set} hint={PW.teamHint} disabled={state.phase === 'touch'} />}
          <HelloSwitch choice={hello} disabled={state.phase === 'touch'} />
        </>
      )}
      <JoinCompare role="member" byPassword={byPassword && !hello.hello} facts={{ memberName: memberName ?? '', adminName: admin, teamName, yourCode, ...(existing ? { existing: true } : {}), ...(again ? { again: true } : {}) }} state={state}
        typed={typed} onType={setTyped} onCheck={() => void check()} onSign={() => void sign()} />
    </>
  );
}

/** One request on the admin's list: opens the compare screen for that person. */
function AdminRequestRow({ teamId, teamName, yourCode, request, api, onChanged, onAdded, existing }: {
  teamId: string; teamName: string; yourCode: string; request: JoinRequestView; api: AdminJoinApi; onChanged: () => void; onAdded: (name: string) => void;
  /** An active member of the team the list does not name yet (no request to join behind it). */
  existing?: boolean;
}) {
  const [open, setOpen] = useState(request.compared);
  const [typed, setTyped] = useState('');
  const [state, setState] = useState<JoinState>(request.triesLeft === 0 && request.hasDid ? { phase: 'locked' } : request.compared ? { phase: 'matched' } : { phase: 'compare' });
  const name = request.memberName;
  const modes = useCheckModes();
  const byPassword = modes?.checkWith === 'password';
  // Windows, unlock by Windows Hello on: Windows Hello in place of the typed password, the password below it.
  const hello = useHelloChoice(modes);
  const pw = usePasswordInput();

  if (!request.hasDid) {
    return <div className="card tm-stack" data-testid={existing ? 'join-existing' : 'join-request'}><div>{name}</div><p className="msg-error" role="alert">{joinErrorText('member_has_no_chain', name)}</p></div>;
  }
  if (!open) {
    return (
      <div className="card" data-testid={existing ? 'join-existing' : 'join-request'} style={{ display: 'flex', gap: '0.75rem', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <div>{name}</div>
        <button type="button" className="btn btn-primary" data-testid="join-open" onClick={() => setOpen(true)}>{S13.joinOpen}</button>
      </div>
    );
  }
  const check = async () => {
    setState({ phase: 'checking' });
    const next = afterCheck(await api.check(teamId, request.userId, typed));
    setState(next);
    if (next.phase === 'matched') { setTyped(''); onChanged(); }
  };
  const add = async () => {
    const password = byPassword ? (hello.hello ? WITH_HELLO : pw.take()) : undefined;   // a typed one is cleared whether it works or not
    if (byPassword && !password) { setState({ phase: 'error', text: PW.required, matched: true }); return; }
    setState({ phase: 'touch' });
    const r = await (api.add as (teamId: string, userId: string, password?: CheckSecret) => ReturnType<AdminJoinApi['add']>)(teamId, request.userId, password);
    if (r.ok) { setState({ phase: 'done' }); onAdded(name); onChanged(); return; }
    setState({ phase: 'error', text: teamRefusalText(r, c => joinErrorText(c, name)), matched: r.code !== 'not_compared' });
    onChanged();
  };
  return (
    <>
      {byPassword && (state.phase === 'matched' || state.phase === 'touch' || (state.phase === 'error' && state.matched === true)) && (
        <>
          {!hello.hello && <PasswordField id={`join-admin-password-${request.userId}`} value={pw.value} onChange={pw.set} hint={PW.teamHint} disabled={state.phase === 'touch'} />}
          <HelloSwitch choice={hello} disabled={state.phase === 'touch'} />
        </>
      )}
      <JoinCompare role="admin" byPassword={byPassword && !hello.hello} facts={{ memberName: name, adminName: '', teamName, yourCode, anchor: request.anchor, ...(existing ? { existing: true } : {}) }} state={state}
        typed={typed} onType={setTyped} onCheck={() => void check()} onSign={() => void add()} />
    </>
  );
}

export interface AddedResult { name: string; existing: boolean }

/** The admin's result line after an add: a colleague already in the team gets the member-list sentence, a new member the join one (as JoinCompare). */
export function addedText(r: AddedResult): string {
  return r.existing ? S13.joinExistingDone(r.name) : S13.joinAdminDone(r.name);
}

/**
 * The admin's column: every request to join the admin's team, with the admin's own code. While a request is compared the
 * list asks again every few seconds, so the Add button opens when the member's anchor arrives (it stays off until the
 * gateway has verified it against the member's own devices).
 */
export function JoinRequestsHost({ teamId, teamName, api = spClient.adminJoin, onAdded, clearResults = 0 }: {
  teamId: string; teamName: string; api?: AdminJoinApi; onAdded?: () => void;
  /** Bumped by the page when another change of the team's list was made (a removal, a hand-over…): this host's results are old then. */
  clearResults?: number;
}) {
  const [view, setView] = useState<{ yourCode: string; requests: JoinRequestView[]; list: { version: number } | null; signingDevices: number; yourName: string; existing: JoinRequestView[] } | null>(null);
  const [started, setStarted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A person who was added leaves the list of requests (the gateway answers what is pending); the result stays on screen, in the
  // words of the row it came from: a request to join, or a colleague already in the team who was put on the member list.
  const [added, setAdded] = useState<AddedResult[]>([]);
  // Only the newest result of a change of the team's list shows (owner, Touch ID kit 2026-12-28): a later change elsewhere on the page
  // makes these old ("Ben is on the member list now" above "Ben is removed" said the opposite of the truth).
  const firstClear = useRef(clearResults);
  useEffect(() => {
    if (clearResults === firstClear.current) return;
    setAdded([]); setStarted(false);
  }, [clearResults]);
  const addedRequests = added.filter(r => !r.existing);
  const addedExisting = added.filter(r => r.existing);
  const load = useCallback(async () => {
    const r = await api.view(teamId);
    if (!r.ok) { setError(joinErrorText(r.code)); return; }
    setError(null);
    setView({ yourCode: r.yourCode, requests: r.requests, list: r.list ?? null, signingDevices: r.signingDevices ?? 0, yourName: r.yourName ?? '', existing: r.existing ?? [] });
  }, [api, teamId]);
  useEffect(() => { void load(); }, [load]);
  const waiting = [...(view?.requests ?? []), ...(view?.existing ?? [])].some(q => q.hasDid && q.compared && q.anchor !== 'ok');
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(() => { void load(); }, POLL_MS);
    return () => clearInterval(id);
  }, [waiting, load]);
  if (error) return <p role="alert" className="msg-error">{error}</p>;
  if (!view) return null;
  return (
    <section className="ob-part tm-stack" data-testid="join-requests">
      {view.list === null && <ListStartCard teamId={teamId} api={api} yourName={view.yourName} signingDevices={view.signingDevices} onStarted={() => { setStarted(true); void load(); }} />}
      {view.list !== null && view.signingDevices < 2 && (
        // The list exists but only one device of this admin can sign: the next time one is lost the team has no recovery. A notice, never a
        // block: a lost or stolen device must always be removable.
        <p role="status" data-testid="list-one-device" className="msg-error">{S13.listOneDevice}</p>
      )}
      {started && view.list !== null && <p role="status" data-testid="list-start-result" className="msg-success">{S13.listStartDone}</p>}
      <h3 className="card-title">{S13.joinRequestsTitle}</h3>
      {addedRequests.map(r => <p key={`r:${r.name}`} role="status" data-testid="join-result" className="msg-success">{addedText(r)}</p>)}
      {view.requests.length === 0 && addedRequests.length === 0 && <p style={{ color: 'var(--text-secondary)' }}>{S13.joinRequestsNone}</p>}
      {view.requests.map(q => (
        <AdminRequestRow key={q.userId} teamId={teamId} teamName={teamName} yourCode={view.yourCode} request={q} api={api}
          onChanged={() => { void load(); }} onAdded={n => { setStarted(false); setAdded([{ name: n, existing: false }]); onAdded?.(); }} />
      ))}
      {/* The heading stays while the result of the last colleague added shows under it (where that colleague's row was). */}
      {view.list !== null && (view.existing.length > 0 || addedExisting.length > 0) && (
        <>
          <h3 className="card-title" data-testid="list-existing-title">{S13.listExistingTitle}</h3>
          {view.existing.map(q => (
            <AdminRequestRow key={q.userId} existing teamId={teamId} teamName={teamName} yourCode={view.yourCode} request={q} api={api}
              onChanged={() => { void load(); }} onAdded={n => { setStarted(false); setAdded([{ name: n, existing: true }]); onAdded?.(); }} />
          ))}
        </>
      )}
      {/* A colleague already in the team who was just added: the result where their row was, under "Colleagues not on the list yet". */}
      {addedExisting.map(r => <p key={`e:${r.name}`} role="status" data-testid="join-result" className="msg-success">{addedText(r)}</p>)}
    </section>
  );
}

/**
 * An existing member of a team that has a member list which does not name them yet (the admin started it): compare identity codes
 * with the admin and sign the anchor, then wait for the admin to add them. Shown only when THIS gateway verified a list and found
 * the person missing from it; nothing is assumed (the host asks the gateway again every few seconds while the step is open).
 */
export function ListMemberHost({ teamId, teamName, adminName, api = spClient.memberJoin, onAgain }: { teamId: string; teamName: string; adminName: string | null; api?: MemberJoinApi; /** Told after every answer: must this person confirm the admin again? The page then shows only that. */ onAgain?: (on: boolean) => void }) {
  const onAgainRef = useRef(onAgain);
  onAgainRef.current = onAgain;
  const [list, setList] = useState<'none' | 'listed' | 'unlisted' | 'again' | null>(null);
  const [wasUnlisted, setWasUnlisted] = useState(false);
  const [wasAgain, setWasAgain] = useState(false);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const r = await api.view(teamId);
      if (!live) return;
      onAgainRef.current?.(r.ok && r.list === 'again');
      if (r.ok) { setList(r.list ?? 'none'); if (r.list === 'unlisted') setWasUnlisted(true); if (r.list === 'again') setWasAgain(true); }
      if (!r.ok || r.list !== 'listed') timer = setTimeout(() => { void tick(); }, r.ok && (r.list === 'unlisted' || r.list === 'again') ? POLL_MS : 3 * POLL_MS);
    };
    void tick();
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [api, teamId]);
  if (list === 'listed' && wasAgain) return <p role="status" data-testid="list-member-result" className="msg-success">{S13.againDone}</p>;
  if (list === 'listed') return wasUnlisted ? <p role="status" data-testid="list-member-result" className="msg-success">{S13.listMemberDone(teamName)}</p> : null;
  if (list !== 'unlisted' && list !== 'again') return null;
  return (
    <section className="ob-part tm-stack" data-testid="list-member">
      <JoinMemberHost key={list} existing {...(list === 'again' ? { again: true } : {})} teamId={teamId} teamName={teamName} adminName={adminName} api={api} onLocked={() => { /* closed on this side; a restart gives the tries back */ }} />
    </section>
  );
}
