import { useCallback, useEffect, useRef, useState } from 'react';
import { S13, TeamChangesPanel, TeamListRepair, joinErrorText, type JoinCheck, type JoinResult, type RepairShown, type TeamChangesApi, type TeamChangesView } from '@suveren/approval-card/mandate-screens';
import { spClient, type TeamChangesPasswordApi } from '../../lib/sp-client';
import { useCheckModes } from '../../lib/use-check-modes';
import { teamRefusalText } from '../../lib/give-error-text';
import { PW } from '../../lib/device-texts';
import { PasswordField, usePasswordInput } from './PasswordField';
import { HelloSwitch, useHelloChoice } from './HelloChoice';
import { WITH_HELLO, type CheckSecret } from '../../lib/check-secret';
import { JoinMemberHost } from './JoinHosts';

const POLL_MS = 10_000;

/**
 * Whether the panel shows a step that signs the team list (and so needs the unlock password on a computer without Touch ID). Without
 * one the password field would stand alone on the page with no button of its own (seen on Windows before the list was started: the
 * gateway answers `member` with nothing to do, the panel renders nothing, the field stayed).
 */
export function changesSign(c: TeamChangesView): boolean {
  if (c.role === 'repair') return !c.codeNeeded || c.compared;
  if (c.role === 'member') return !c.adminChanged && c.handover?.stage === 'named';
  return c.remove.length > 0 || c.replace.some(o => o.compared) || c.candidates.length > 0 || c.resign || c.handover?.stage === 'signed';
}

/** What of the list to confirm is on screen: the gateway signs only exactly this. */
const shownOf = (c: { version: number; hash: string; off: Array<{ did: string }> }): RepairShown => ({ version: c.version, hash: c.hash, off: c.off.map(o => o.did) });

/**
 * Changes to the team's member list after the join (DEC-73 step 5), on the Team page. Everything shown is what the gateway answered
 * (a reload asks again); the host owns only what is typed and whether a touch is open. The gateway builds and signs every list from the
 * list it verified itself: nothing here decides what is signed. Wording: the maintainer's.
 */
export function TeamChangesHost({ teamId, teamName, api: apiProp = spClient.teamChanges, onChanged, onRepair, clearResults = 0 }: {
  teamId: string; teamName: string; api?: TeamChangesApi; onChanged?: () => void;
  /** Is the list one this computer cannot check (the repair is on screen)? The page then leaves out the steps that need a checked list. */
  onRepair?: (on: boolean) => void;
  /** Bumped by the page when a colleague was added: this host's last result is old then (only the newest result shows). */
  clearResults?: number;
}) {
  // The signing calls take the unlock password too (an api without it ignores the extra argument).
  const api = apiProp as TeamChangesPasswordApi;
  const [changes, setChanges] = useState<TeamChangesView | null>(null);
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [wrong, setWrong] = useState<Record<string, string>>({});
  const [chosen, setChosen] = useState('');
  const [removeChosen, setRemoveChosen] = useState('');
  const [result, setResult] = useState<{ text: string; ok: boolean; near?: 'remove' | 'top' } | null>(null);
  const firstClear = useRef(clearResults);
  useEffect(() => { if (clearResults !== firstClear.current) setResult(null); }, [clearResults]);
  const live = useRef(true);
  // Set again on every mount: StrictMode (main.tsx) mounts twice in a development build, and a ref left false drops every answer.
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  // A computer without Touch ID signs the team list with the unlock password typed again (one field, cleared after every try).
  const modes = useCheckModes();
  const byPassword = modes?.checkWith === 'password';
  // Windows, unlock by Windows Hello on: Windows Hello in place of the typed password, the password below it.
  const hello = useHelloChoice(modes);
  const pw = usePasswordInput();

  // The page shows everything else again once the list is signed: bring the answer to where the person is looking.
  const signedAgain = result?.near === 'top';
  useEffect(() => { if (signedAgain && !busy) document.querySelector('[data-testid="changes-result"]')?.scrollIntoView?.({ block: 'center' }); }, [signedAgain, busy, changes?.role]);
  const repairing = changes?.role === 'repair';
  const onRepairRef = useRef(onRepair);
  onRepairRef.current = onRepair;
  /** What the repair showed last: when the gateway answers another list, or other people taken off, the person is told to look again. */
  const shownBefore = useRef('');
  const load = useCallback(async () => {
    const r = await api.view(teamId);
    if (!live.current) return;
    const c = r.ok ? r.changes : null;
    setChanges(c);
    onRepairRef.current?.(c?.role === 'repair');
    const now = c?.role === 'repair' ? JSON.stringify(shownOf(c)) : '';
    if (now && shownBefore.current && now !== shownBefore.current) { setTyped(t => ({ ...t, repair: '' })); setWrong(w => ({ ...w, repair: '' })); setResult({ text: S13.repairErrChanged, ok: false }); }
    shownBefore.current = now;
  }, [api, teamId]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    // (The repair reads and checks the team's whole history at every question, and each of its steps asks again by itself.)
    const id = setInterval(() => { if (!busy) void load(); }, repairing ? 6 * POLL_MS : POLL_MS);
    return () => clearInterval(id);
  }, [busy, load, repairing]);

  /** One touch (or one step): shows the plain success text or the refusal's sentence, then asks the gateway again. */
  // `near`: where the answer shows (a removal's under the "Remove a colleague" box, the repair's under the title).
  const run = async (step: (password?: CheckSecret) => Promise<JoinResult<object>>, done: string, name?: string, signs = true, near?: 'remove' | 'top') => {
    const at = near ? { near } : {};
    const password = byPassword && signs ? (hello.hello ? WITH_HELLO : pw.take()) : undefined;   // a typed one is cleared whether it works or not
    if (byPassword && signs && !password) { setResult({ text: PW.required, ok: false, ...at }); return; }
    setBusy(true); setResult(null);
    const r = await step(password);
    setBusy(false);
    setResult(r.ok ? { text: done, ok: true, ...at } : { text: teamRefusalText(r, c => joinErrorText(c, name)), ok: false, ...at });
    await load();
    if (r.ok) onChanged?.();
  };

  if (!changes) return null;
  if (changes.role === 'repair') {
    const repair = changes;
    return (
      <>
        {byPassword && changesSign(repair) && !hello.hello && <PasswordField id="team-changes-password" value={pw.value} onChange={pw.set} hint={PW.teamHint} disabled={busy} />}
        {byPassword && changesSign(repair) && <HelloSwitch choice={hello} disabled={busy} />}
        <TeamListRepair repair={repair} busy={busy} byPassword={byPassword && !hello.hello} typed={typed.repair ?? ''} onType={v => setTyped(t => ({ ...t, repair: v }))}
          wrong={!!wrong.repair} error={result && !result.ok ? result.text : null}
          onCheck={() => {
            void (async () => {
              setBusy(true); setResult(null); setWrong(w => ({ ...w, repair: '' }));
              const r: JoinResult<JoinCheck> = await api.repairCheck(teamId, shownOf(repair), typed.repair ?? '');
              setBusy(false);
              if (!r.ok) setResult({ text: joinErrorText(r.code), ok: false });
              else if (r.match) setTyped(t => ({ ...t, repair: '' }));
              else setWrong(w => ({ ...w, repair: 'x' }));
              await load();
            })();
          }}
          onSign={() => { void run(p => api.repair(teamId, shownOf(repair), p), S13.changesResignDone, undefined, true, 'top'); }} />
      </>
    );
  }
  const nameOf = (did: string): string => (changes.role === 'admin' ? changes.remove.find(o => o.did === did)?.name ?? changes.replace.find(o => o.oldDid === did)?.name ?? changes.candidates.find(m => m.did === did)?.name : undefined) ?? '';

  // A member whose admin changed compares codes with the new admin again (the join screen, same gateway rules).
  if (changes.role === 'member' && changes.adminChanged) {
    return (
      <section className="ob-part tm-stack" data-testid="team-changes">
        <p>{S13.changesAdminChanged}</p>
        <JoinMemberHost teamId={teamId} teamName={teamName} adminName={null} onLocked={() => { void load(); }} />
      </section>
    );
  }
  return (
    <>
    {byPassword && changesSign(changes) && !hello.hello && <PasswordField id="team-changes-password" value={pw.value} onChange={pw.set} hint={PW.teamHint} disabled={busy} />}
    {byPassword && changesSign(changes) && <HelloSwitch choice={hello} disabled={busy} />}
    <TeamChangesPanel
      changes={changes} busy={busy} byPassword={byPassword && !hello.hello} typed={typed} chosen={chosen} removeChosen={removeChosen} result={result} wrong={wrong}
      actions={{
        remove: did => { const n = nameOf(did); const fromBox = changes.role === 'admin' && changes.candidates.some(m => m.did === did);
          void run(p => api.remove(teamId, did, p), S13.changesRemoveDone(n), n, true, fromBox ? 'remove' : undefined).then(() => setRemoveChosen('')); },
        removeChoose: setRemoveChosen,
        replaceType: (userId, v) => setTyped(t => ({ ...t, [userId]: v })),
        replaceCheck: (userId, oldDid) => {
          void (async () => {
            setBusy(true); setResult(null);
            const r: JoinResult<JoinCheck> = await api.replaceCheck(teamId, userId, oldDid, typed[userId] ?? '');
            setBusy(false);
            const name = changes.role === 'admin' ? changes.replace.find(o => o.userId === userId)?.name ?? '' : '';
            if (!r.ok) { setResult({ text: joinErrorText(r.code, name), ok: false }); return; }
            if (r.match) { setTyped(t => ({ ...t, [userId]: '' })); setWrong(w => ({ ...w, [userId]: '' })); }
            else setWrong(w => ({ ...w, [userId]: `${S13.joinWrongAdmin(name)} ${S13.joinTriesLeft(r.triesLeft)}` }));
            await load();
          })();
        },
        replace: (userId, oldDid) => { const n = changes.role === 'admin' ? changes.replace.find(o => o.userId === userId)?.name ?? '' : ''; void run(p => api.replace(teamId, userId, oldDid, p), S13.changesNewIdentityDone(n), n); },
        resign: () => { void run(p => api.resign(teamId, p), S13.changesResignDone); },
        handoverChoose: setChosen,
        handoverOffer: () => { void run(() => api.handoverOffer(teamId, chosen), S13.changesHandoverWaitingNew, undefined, false); },
        handoverBuild: () => { void run(p => api.handoverBuild(teamId, p), S13.changesHandoverWaitingOld); },
        handoverSign: () => { void run(p => api.handoverSign(teamId, p), S13.changesHandoverDone); },
        handoverWithdraw: () => { void run(() => api.handoverWithdraw(teamId), S13.changesNone, undefined, false); },
      }}
    />
    </>
  );
}
