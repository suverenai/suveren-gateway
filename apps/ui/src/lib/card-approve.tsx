/**
 * The device check on the approval card of a gateway with a device chain (B3, owner decision 2026-12-17, option 1 of
 * temp/b3-approve-mockup.html): the card asks how this computer approves (`/device-decision/approve-way`) and offers exactly that:
 *   touch     "Approve with Touch ID" (Windows Hello where it stands in for the password; the password is the choice below it)
 *   password  the unlock password field and "Approve"
 *   phone     "Approve on your phone" (nothing is set up here, a phone of the chain can approve)
 *   none      the reason and "Open Settings": no approve button that cannot work
 * The check is made by the gateway BEFORE the approval is sent and answers a single-use proof for this proposal; the gateway refuses an
 * approval without it, whatever this page does. The words are in the approval card's lib/approve-gate.ts; nothing here takes text from
 * a proposal or the AI.
 */
import { createElement, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { ApproveGate } from '@suveren/approval-card/lib/approve-gate';
import { APPROVE_GATE_TEXTS as T, CHECK_BUSY_PASSWORD, passwordHintFor } from '@suveren/approval-card/lib/approve-gate';
import { touchNotStarted } from '@suveren/approval-card/lib/touch-start';
import { contentHashForDecision } from '@suveren/approval-card/lib/use-proposal-content';
import type { Proposal } from '@suveren/approval-card/types';
import { spClient, ApproveCheckError, type ApproveWayAnswer } from './sp-client';
import { useCheckModes } from './use-check-modes';
import { WITH_HELLO, type CheckSecret } from './check-secret';
import { PW, passwordCheckText, textForCode } from './device-texts';
import { PasswordField, usePasswordInput } from '../components/device/PasswordField';

/** The words for a refused check. A refusal of the check is never shown as an approval problem; nothing was approved. */
export function approveCheckWords(err: unknown, via?: string): string {
  if (!(err instanceof ApproveCheckError)) return T.checkInvalid;
  switch (err.code) {
    case 'check_password_required':
    case 'wrong_password':
    case 'too_many_attempts': return passwordCheckText(err.code, err.retryAfterSeconds);
    // No prompt was shown at all (the helper could not be used): say so, never "did not work this time" (owner, 2026-12-30).
    case 'check_unavailable': return touchNotStarted(err.helperCode) ? T.touchNotStarted : T.touchFailed;
    // touch: the Touch ID / Windows Hello sentence of this platform; password: no touch window is involved
    case 'check_busy': return via === 'password' ? CHECK_BUSY_PASSWORD : T.checkBusy;
    case 'check_unreadable': return T.wayUnknown;
    case 'no_check_key': return T.unsetText;
    case 'check_invalid':
    case 'check_required': return T.checkInvalid;
    default: return textForCode(err.code, { screen: 'general' });
  }
}

export function useCardApproveGate(proposal: Proposal): ApproveGate | null {
  // The same fact the decision path uses (`spClient.deviceDecisionPath()`, set from /health and the sign-in), not another one: a card never
  // offers a plain Approve that the decision path would then refuse. `unknown` until the page has been told: no approve button yet.
  const [chainState, setChainState] = useState<'chain' | 'none' | 'unknown'>(() => spClient.deviceDecisionPath());
  useEffect(() => {
    setChainState(spClient.deviceDecisionPath());
    if (spClient.deviceDecisionPath() !== 'unknown') return;
    // Not told yet: look again shortly; nothing is requested here.
    const t = setInterval(() => { const s = spClient.deviceDecisionPath(); if (s !== 'unknown') { setChainState(s); setNotTold(false); clearInterval(t); } }, 250);
    // Still not told after a while: say so (an error state), never the plain Approve.
    const w = setTimeout(() => setNotTold(true), 6000);
    return () => { clearInterval(t); clearTimeout(w); };
  }, [proposal.id]);
  const [notTold, setNotTold] = useState(false);
  const chain = chainState === 'chain';
  const navigate = useNavigate();
  // The gateway's platform names the prompt ("Touch ID" or "Windows Hello") before the texts below are read.
  useCheckModes(undefined, chain);
  const [way, setWay] = useState<ApproveWayAnswer | 'unknown' | undefined>(undefined);
  useEffect(() => {
    setWay(undefined);
    if (!chain) return;
    let live = true;
    void spClient.approveWay().then(w => { if (live) setWay(w); }, () => { if (live) setWay('unknown'); });
    return () => { live = false; };
  }, [chain, proposal.id]);
  const pw = usePasswordInput();
  const [usePassword, setUsePassword] = useState(false);
  const [handedToPhone, setHandedToPhone] = useState(false);
  if (chainState === 'none') return null;

  const checkVia = way && way !== 'unknown' ? way.via : undefined;
  // password with Hello standing in for it is a touch check
  const check = async (secret?: CheckSecret): Promise<string> => {
    const hash = await contentHashForDecision(proposal);
    // Nothing can be approved that this page cannot show: no touch is asked for it.
    if (!hash) throw new Error(textForCode('content_unreadable', { screen: 'general' }));
    try {
      return await spClient.approveCheck(proposal.id, hash, secret);
    } catch (err) {
      throw new Error(approveCheckWords(err, secret === WITH_HELLO ? 'touch' : checkVia));
    }
  };
  const none: Omit<ApproveGate, 'via' | 'label'> = { hint: null, field: null, ready: false, waitLine: '', extra: null, press: async () => null };

  const unreadable: ApproveGate = { ...none, via: 'loading', label: T.passwordButton, hint: T.wayUnknown, press: async () => { throw new Error(T.wayUnknown); } };
  if (chainState === 'unknown') return notTold ? unreadable : { ...none, via: 'loading', label: T.passwordButton };
  if (way === 'unknown') return unreadable;
  if (way === undefined) return { ...none, via: 'loading', label: T.passwordButton };
  if (way.via === 'unknown') return unreadable;

  if (way.via === 'touch') {
    return { ...none, via: 'touch', label: T.touchButton, hint: T.touchNote, ready: true, waitLine: T.touchWait, press: () => check() };
  }
  if (way.via === 'password') {
    const hello = way.presenceForPassword && !usePassword;
    if (hello) {
      return {
        ...none, via: 'password', label: T.touchButton, hint: T.touchNote, ready: true, waitLine: T.touchWait,
        press: () => check(WITH_HELLO),
        extra: createElement('button', { type: 'button', className: 'btn btn-ghost', style: { marginTop: '0.25rem' }, onClick: () => setUsePassword(true), 'data-testid': 'approve-use-password' }, PW.helloUsePassword),
      };
    }
    return {
      ...none, via: 'password', label: T.passwordButton, hint: passwordHintFor(way.phone), ready: pw.value.length > 0, waitLine: T.passwordWait,
      field: createElement(PasswordField, { id: `approve-password-${proposal.id}`, value: pw.value, onChange: pw.set, onEnter: undefined }),
      press: () => check(pw.take()),
      extra: way.presenceForPassword
        ? createElement('button', { type: 'button', className: 'btn btn-ghost', style: { marginTop: '0.25rem' }, onClick: () => setUsePassword(false), 'data-testid': 'approve-use-hello' }, PW.helloUseHello)
        : null,
    };
  }
  if (way.via === 'phone') {
    return {
      ...none, via: 'phone', label: T.phoneButton, hint: handedToPhone ? T.phoneWaiting : T.phoneText, ready: true,
      press: async () => { setHandedToPhone(true); return null; },
    };
  }
  return { ...none, via: 'none', label: T.unsetButton, hint: T.unsetText, ready: true, press: async () => { navigate('/settings'); return null; } };
}
