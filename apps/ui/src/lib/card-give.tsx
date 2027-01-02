/**
 * The approval card's "Give this mandate" on a gateway with a device chain: the ONE give driver (lib/use-give.ts, the same as the give
 * page) run IN PLACE on the card, from exactly the arguments the card opened and shows. No navigation, no edit step: "Edit before
 * signing" stays the separate, explicit way to change what the AI proposed (maintainer, 2026-11-20).
 *
 * The request is built from the proposal as the give page builds it from its form: the newest version of the proposed area with the
 * limits and scope carried onto it (the same helpers as Copy/Edit), the active workspace, the proposal's mode, duration and title.
 */
import { createElement, useEffect, useRef, useState } from 'react';
import type { MandateGive } from '@suveren/approval-card/host';
import { GivePhoneFooter, GiveTouchFooter, S13 } from '@suveren/approval-card/mandate-screens';
import { ResultFoot } from '@suveren/approval-card/components/ApprovalResult';
import { carryBoundsForward, carryContextForward } from '@suveren/approval-card/lib/profile-upgrade';
import { mandatePrefillGate, type CreateMandateProposalArgs } from '@suveren/approval-card/lib/create-mandate-prefill';
import { spClient } from './sp-client';
import { useAuth } from '../contexts/AuthContext';
import { useDeviceChain } from './use-device-chain';
import { useGive, type GiveRequest } from './use-give';
import { useCheckModes } from './use-check-modes';
import { GivePasswordFooter } from '../components/device/GivePasswordFooter';
import { WITH_HELLO } from './check-secret';

/** The give request for an AI proposal's arguments, as the give page would send it for the same values. Null when it cannot be built; throws with the sentence for the person when this gateway has no version to give it under. */
export async function giveRequestFromProposal(args: Record<string, unknown>, team: { groupId: string; isPersonal: boolean }): Promise<GiveRequest | null> {
  const a = args as CreateMandateProposalArgs & { title?: unknown };
  const requested = typeof a.profile === 'string' ? a.profile : '';
  // The gateway's own choice. The version written into the proposal, which the card shows, goes along to be compared with it: when they
  // differ the gateway refuses at the prepare, before any touch, and the card says to ask for a new proposal.
  const { id } = await spClient.profileToGive(requested, team.isPersonal ? null : team.groupId);
  const profile = await spClient.getProfile(id);
  const gate = mandatePrefillGate(a);
  const ttlSeconds = gate.templateTtl ?? 0;
  if (!gate.templateMode || ttlSeconds <= 0) return null;
  // Without a title the gateway names the mandate, the same way for the give it already offered to the phone.
  const title = typeof a.title === 'string' ? a.title.trim() : '';
  return {
    team: team.isPersonal ? 'personal' : team.groupId,
    profile: id,
    ...(a.profile_id !== undefined ? { sealedProfile: String(a.profile_id) } : {}),
    limits: carryBoundsForward(gate.bounds, profile) as Record<string, string | number>,
    scope: carryContextForward(gate.context, profile) as Record<string, string | number>,
    intent: gate.gateContent.intent,
    mode: gate.templateMode,
    ttlSeconds,
    title,
    discloseIdentity: true,
  };
}

/**
 * Why a give ON THE PHONE did not go through, or null: shown at the top of the card (DEC-88), with one button back. A give on this
 * computer that did not go through is not a problem here: its words sit right above its button, which is offered again
 * ({@link touchErrorText}; owner, 2026-12-30: the error goes next to the control that failed).
 */
export function giveProblemText(i: { given: boolean; phone: { s: string; message?: string; kept?: boolean } }): string | null {
  if (i.given) return null;
  if (i.phone.s === 'refused') return i.phone.message || S13.giveErrNotAccepted;
  if (i.phone.s === 'stopped') return i.phone.kept ? S13.givePhoneStoppedKept : S13.givePhoneStopped;
  return null;
}

/** The refusal of a give on this computer, for the line above its button: only once it was tried and is back at the offer. */
export function touchErrorText(i: { given: boolean; onPhone: boolean; error: string; touch: string; tried: boolean }): string | undefined {
  return !i.given && !i.onPhone && i.tried && i.error && i.touch === 'offered' ? i.error : undefined;
}

export function useCardMandateGive(proposal: { id: string; tool: string }, args: Record<string, unknown> | null, o: { onClose: () => void; onGiven: () => void }): MandateGive | null {
  const chain = useDeviceChain();
  const { user, group, groupId } = useAuth();
  const [request, setRequest] = useState<GiveRequest | null>(null);
  const [started, setStarted] = useState(false);
  // No version of the area to give it under (this gateway must be updated first), or the areas could not be read: said on the card.
  const [requestError, setRequestError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const argsKey = args ? JSON.stringify(args) : '';
  useEffect(() => {
    setRequest(null);
    setRequestError('');
    if (!chain || !args || !groupId) return;
    let live = true;
    void giveRequestFromProposal(args, { groupId, isPersonal: !!group?.isPersonal }).then(r => { if (live) setRequest(r); }, (e) => { if (live) setRequestError(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chain, argsKey, groupId, group?.isPersonal, attempt]);
  const driver = useGive(request, { chain, fromProposal: proposal.id, userId: user?.id ?? '', onGiven: o.onGiven });
  // A computer without Touch ID gives by typing the unlock password again: the footer asks for it, nothing starts by itself.
  const modes = useCheckModes(undefined, chain);
  const byPassword = modes?.checkWith === 'password';
  // Windows, unlock by Windows Hello on: "Give this mandate" asks Windows Hello at once, as Touch ID does; the password stays the choice
  // in the footer (after a cancel too).
  const hello = byPassword && modes?.presenceForPassword === true;
  // Pressed before the plan was checked: the give starts the moment it is (never a silent click, never a give of an unchecked plan).
  const fired = useRef(false);
  useEffect(() => {
    if (!started || fired.current || !driver.prepared || modes === undefined || (byPassword && !hello)) return;
    fired.current = true;
    if (driver.phoneOffered) void driver.giveOnPhone();
    else if (hello) void driver.give(WITH_HELLO);
    else void driver.give();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started, driver.prepared, modes, byPassword, hello]);
  if (!chain || !args) return null;

  const onPhone = driver.phoneOffered || driver.phoneGive.s !== 'offered';
  const start = () => {
    fired.current = false;
    if (requestError) setAttempt(n => n + 1); else if (driver.prepareError) driver.recheck();
    setStarted(true);
  };
  const back = () => { fired.current = false; setStarted(false); driver.resetPhone(); };
  // Started: the card shows the give's footer until it is back at the offer (a refusal stays, with its words, never "Signed").
  const active = started;
  // A give on the phone did not go through: the reason sits at the top of the card (the card renders `problem`), the mandate stays
  // readable, and the footer is ONE full-width pinned button that goes back to the card's buttons (DEC-88, as after a refused decision).
  // The same place says why it could not even be prepared (before any touch): without a checked plan there is nothing to sign.
  const notPrepared = started && !driver.givenId && !driver.locked && !driver.prepared ? requestError || driver.prepareError : '';
  const problem = notPrepared || giveProblemText({ given: !!driver.givenId, phone: driver.phoneGive });
  const touchError = touchErrorText({ given: !!driver.givenId, onPhone, error: driver.error, touch: driver.touchView.s, tried: fired.current && !byPassword });
  // One result screen after a give, however it was given (DEC-86/88): the gateway's stamp — check mark, "Signed", "Recorded", Close.
  const footer = driver.givenId
    ? createElement(GiveTouchFooter, { view: { s: 'given' }, onGive: () => {}, onBack: () => {}, onClose: o.onClose })
    : problem !== null
    ? createElement(ResultFoot, { dismiss: { label: S13.givePhoneClose, onDismiss: back } })
    : onPhone
    ? createElement(GivePhoneFooter, {
        view: { s: driver.phoneGive.s === 'refused' || driver.phoneGive.s === 'stopped' ? 'offered' : driver.phoneGive.s } as never,
        disabled: !driver.prepared,
        seconds: driver.signedSeconds,
        onGive: () => { void driver.giveOnPhone(); },
        onStop: driver.stopPhone,
        onClose: back,
      })
    : byPassword
    ? createElement(GivePasswordFooter, {
        view: !driver.prepared ? { s: 'touch' } : driver.touchView,
        disabled: !driver.prepared || !!driver.prepared.blocked || driver.busy,
        seconds: driver.signedSeconds,
        // A refusal (a wrong password too) stays in the footer, so the password can be typed again.
        error: driver.error || undefined,
        onGive: pw => { void driver.give(pw); },
        onBack: back,
        onClose: o.onClose,
        // Windows, unlock by Windows Hello on: Windows Hello first, the password as the choice below it (owner decision 2026-11-30).
        helloOffered: modes?.presenceForPassword === true,
      })
    : createElement(GiveTouchFooter, {
        view: !driver.prepared ? { s: 'touch' } : driver.touchView,
        disabled: !driver.prepared || !!driver.prepared.blocked || driver.busy,
        seconds: driver.signedSeconds,
        // A refusal stays right above the button, which is offered again (as the password footer does).
        error: touchError,
        onGive: () => { void driver.give(); },
        onBack: back,
        onClose: o.onClose,
      });
  const via = driver.prepared && (!byPassword || hello) ? (driver.phoneOffered ? 'phone' as const : 'touch' as const) : null;
  // The card stays readable under the footer while it offers the give again: the password footer, or a touch that was refused.
  const keepsCard = (byPassword || touchError !== undefined) && !onPhone && !driver.givenId && !!driver.prepared && driver.touchView.s === 'offered';
  return { start, active, footer, problem, via, keepsCard, seconds: driver.signedSeconds };
}
