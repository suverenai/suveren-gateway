import type { ReactNode } from 'react';
import { ApprovalCard, type DecideArgs } from '@suveren/approval-card/components/ApprovalCard';
import type { DecisionKind, DecisionResult } from '@suveren/approval-card/lib/approval-flow';
import type { ApprovalOutcome } from '@suveren/approval-card/lib/approval-outcome';
import type { Proposal } from '@suveren/approval-card/types';
import { P, blockedText } from '../texts';
import { hidesArguments, type CardCheck } from '../lib/card-checks';
import { Notice } from './Frame';
import { ageLabel, awaitsDomainDecision } from '@suveren/approval-card/lib/core-objects';
import type { ChangeItem } from '../lib/change-requests';
import { changeTitle } from './ChangeCard';
import type { GiveWait } from '../lib/mandate-wait';
import { PHONE_CARD } from '../lib/phone-card-choices';
import { ApprovalsPage } from '@suveren/approval-card/pages/approvals/ApprovalsPage';
import type { ApprovalsQueueState } from '@suveren/approval-card/pages-host/approvals/host';
import { PhoneApprovalsProvider, phoneApprovals } from '../lib/page-host/approvals';
import { liveBoundOrNull } from '../lib/page-host/bound';

const NO_MANIFESTS: never[] = [];
const NO_TITLES: Record<string, string> = {};

export interface RequestsScreenProps {
  /** Null while the first read is out. */
  proposals: Proposal[] | null;
  /** A computer's change requests waiting for this phone (stage D3), shown above the requests. */
  changes?: ChangeItem[];
  onOpenChange?: (requestId: string) => void;
  /** Mandates to give (D3): waiting items, drawn first in the waiting list. */
  waiting?: ReactNode;
  /** How many items `waiting` holds (the empty text shows only when nothing at all is waiting). */
  waitingCount?: number;
  /** Below the waiting list: the person's own mandates (D3, mockup B2). Never waiting items. */
  below?: ReactNode;
  error?: string;
  nowMs: number;
  onOpen: (id: string) => void;
  onRefresh: () => void;
  /** The offer to turn notifications on (stage D4): shown once a phone is in the account, until on or "not now". */
  pushOffer?: { busy?: boolean; error?: string; onOn: () => void; onNotNow: () => void };
  /** Waiting requests that came without a notice (plan 8); 0 or absent shows nothing. */
  missed?: number;
  /** Mandate titles by authorization id (the request row's mandate line; the Authority Server's `/api/mandates/mine`). */
  titles?: Record<string, string>;
  /** Mandates given on this phone whose request the server still lists: shown as given (never as an open request) until it stops. */
  givenHere?: number;
}

/** Which card a listed request gets on this phone: the approver card where it names approvers, unless it still waits for this person's own decision as its owner. */
export function routeOnPhone(pr: Proposal, userId: string): 'approver' | 'queue' {
  if ((pr.pendingApprovers?.length ?? 0) === 0) return 'queue';
  // the owner's own open decision first, also when she is on the team's approver list (card-checks.ts routeFor)
  const committed = pr.committedBy ?? {};
  if ((pr.pendingDomains ?? []).some((d) => d === userId && !(d in committed))) return 'queue';
  if (pr.pendingApprovers!.includes(userId)) return 'approver';
  return awaitsDomainDecision(pr) ? 'queue' : 'approver';
}

export function RequestsScreen(p: RequestsScreenProps) {
  const waitingCount = p.waitingCount ?? 0;
  const changes = p.changes ?? [];
  // The phone keeps all of its request logic (App.tsx hands it in through these props); the shared Approvals page draws it,
  // as on the gateway: the same title, "Show" menu, count line, rows and empty text.
  const queue: ApprovalsQueueState = {
    // The page's list is oldest first (the gateway's order, and the panel's); the phone's own read is newest first.
    // A `review` proposal above the team's cap names approvers AND still waits for its owner's decision (Group roles, rule 7): for
    // the owner it is a queue card (card-checks.ts routeFor decides it through the domain), for a named approver an approver card.
    entries: [...(p.proposals ?? [])].sort((a, b) => a.createdAt - b.createdAt).map((pr) => ({ id: pr.id, proposal: pr, route: routeOnPhone(pr, liveBoundOrNull()?.userId ?? '') })),
    // Until the first read answers the list is greyed out; a failed first read shows its message instead.
    loaded: p.proposals !== null || !!p.error,
    userId: liveBoundOrNull()?.userId ?? '',
    loadingLabel: P.listLoading,
    manifests: NO_MANIFESTS,
    titles: p.titles ?? NO_TITLES,
    open: p.onOpen,
    refresh: p.onRefresh,
    extras: {
      top: (
        <>
          <p>{P.welcomeReadOnly}</p>
          {p.error && <Notice kind="error">{p.error}</Notice>}
          {p.pushOffer && (
            <div data-testid="push-offer">
              <Notice kind="info"><strong>{P.pushOfferTitle}</strong> {P.pushOfferBody}</Notice>
              {p.pushOffer.error && <Notice kind="error">{p.pushOffer.error}</Notice>}
              <button type="button" className="btn btn-primary btn-full" onClick={p.pushOffer.onOn} disabled={p.pushOffer.busy}>{P.pushTurnOn}</button>
              <button type="button" className="btn btn-ghost btn-full" onClick={p.pushOffer.onNotNow} disabled={p.pushOffer.busy}>{P.pushNotNow}</button>
            </div>
          )}
          {!!p.missed && <p className="form-hint" data-testid="push-missed">{P.pushMissed(p.missed)}</p>}
          {p.waiting}
          {!!p.givenHere && (
            <div className="dash-rows" data-testid="given-here">
              {Array.from({ length: p.givenHere }, (_, i) => (
                <div key={i} className="av3-row"><span className="av3-type"><b>{P.giveSigned}</b><span>{P.giveRowKind}</span></span></div>
              ))}
            </div>
          )}
        </>
      ),
      firstRows: changes.length > 0 ? changes.map((c) => (
        <ChangeRow key={c.requestId} item={c} nowMs={p.nowMs} onOpen={() => p.onOpenChange?.(c.requestId)} />
      )) : undefined,
      // Waiting holds only what needs the person: the empty text shows only when nothing at all is waiting.
      hideEmpty: waitingCount > 0 || !!p.givenHere || !!p.error,
      bottom: (
        <>
          {p.below}
          <button type="button" className="btn btn-secondary btn-full" style={{ marginTop: 'var(--space-4)' }} onClick={p.onRefresh}>{P.listRefresh}</button>
        </>
      ),
    },
  };
  return (
    <div className="device-screen">
      <PhoneApprovalsProvider value={queue}>
        <ApprovalsPage host={phoneApprovals} />
      </PhoneApprovalsProvider>
    </div>
  );
}

/** A change request in the list (mockup E1): the gateway's row, typed "Change", the connector as the area, its age. */
export function ChangeRow({ item, nowMs, onOpen }: { item: ChangeItem; nowMs: number; onOpen: () => void }) {
  return (
    <div className="av3-row" data-testid="change-row-item" data-request-id={item.requestId}>
      <button type="button" className="appr-item-head av3-row-head" onClick={onOpen}>
        <span className="av3-type">
          <span className="av3-mtag">{P.changeRowType}</span>
          <span className="av3-mtag av3-tag-area">{item.view.connector}</span>
          <span>{ageLabel(item.createdAt * 1000, nowMs)}</span>
        </span>
        <span className="av3-row-title">{changeTitle(item)}</span>
      </button>
    </div>
  );
}

export interface RequestCardProps {
  proposal: Proposal;
  userId: string;
  /** Null while the checks run. */
  check: CardCheck | null;
  /** Sends the decision (the phone's decider). Rejects with a message the person can read; resolves only after the server answered. */
  decide: (args: DecideArgs) => Promise<DecisionResult>;
  /** The server answered a decision (the card's stamp is on screen). */
  onDecided?: (kind: DecisionKind, result: DecisionResult) => void;
  /** A decision is out or answered: the panel hides its arrows meanwhile (the gateway's rule). */
  onBusyChange?: (busy: boolean) => void;
  /** The person is writing an Ask-for-changes note (the host keeps this card meanwhile). */
  onTypingChange?: (typing: boolean) => void;
  /** What became of an approval: the panel keeps a refused or unknown one on screen (the gateway's rule). */
  onOutcome?: (outcome: ApprovalOutcome) => void;
  dismissLabel?: string;
  onDismissResult?: () => void;
  /** What opens after this one (named on the result, as on the gateway). */
  nextProposal?: Proposal | null;
  /** An AI mandate whose give is not here yet: 'preparing' says the computer is getting it ready (the proposal's one card); absent or 'late' keeps the older text. */
  giveWait?: GiveWait | null;
}

/**
 * The shared approval card with its buttons (stage D2), as the gateway draws it: the middle scrolls, the buttons stay at the bottom,
 * and after a decision the card's own result (the gateway's stamp and outcome lines) is what shows. The buttons exist only when every
 * check before a decision passed (card-checks.ts); otherwise the card is drawn without them and says why, in words, above the card:
 * `alreadyDecided` is the card's own way to hide them. "Ask for changes" is the gateway's own: the note is sealed on the phone for the
 * computers of the person's chain (App.tsx `decideFor`).
 */
/** An AI-proposed mandate or change: given with the person's touch (a give prepared by the computer), never approved here. */
export function isMandateProposal(tool: string): boolean {
  return tool === 'setup__create_mandate' || tool === 'setup__change_mandate';
}

export function RequestCard({ proposal, userId, check, decide, onDecided, onBusyChange, onTypingChange, onOutcome, dismissLabel, onDismissResult, nextProposal, giveWait }: RequestCardProps) {
  const blocked = check !== null && !check.ok;
  // Approving it would run the proposal, and a gateway with a device chain refuses that: the mandate is given, not created from an approval.
  const giveOnly = isMandateProposal(proposal.tool);
  // What the card draws is what this phone checked: the arguments only from the sealed content (the shared card never shows the server's plain
  // `toolArgs` beside sealed content, and here it is dropped as well), and the execution context only as REBUILT from them.
  const shown: Proposal = check && check.ok
    ? { ...proposal, toolArgs: undefined, executionContext: check.ready.executionContext }
    : { ...proposal, toolArgs: undefined, executionContext: {} };
  const refuse = async (): Promise<never> => { throw new Error(P.cardBlockedNothing); };
  // No arguments are drawn while the checks run, nor after a refusal that leaves the request without a verified author or mandate: the
  // person sees only that, and why. (The harmless refusals, an already decided request or an ended session, keep the arguments.)
  if (check === null) return <div className="device-screen" data-testid="card-checking"><Notice kind="info">{P.cardChecking}</Notice></div>;
  if (!check.ok && hidesArguments(check.reason)) {
    return (
      <div className="device-screen" data-testid="card-blocked">
        <Notice kind="error">
          <strong>{P.cardBlockedTitle}</strong>
          <br />
          {blockedText(check.reason)}
        </Notice>
      </div>
    );
  }
  return (
    <ApprovalCard
      proposal={shown}
      currentUserId={userId}
      // Until the checks are done, and when one failed, no buttons.
      alreadyDecided={check === null || blocked}
      canAskChanges={PHONE_CARD.offersAskForChanges}
      canApprove={!giveOnly}
      toolDisplay={check && check.ok ? check.ready.display : undefined}
      decide={check && check.ok ? decide : refuse}
      onDecided={onDecided}
      onBusyChange={onBusyChange}
      onTypingChange={onTypingChange}
      onOutcome={onOutcome}
      dismissLabel={dismissLabel}
      onDismissResult={onDismissResult}
      nextProposal={nextProposal}
      topExtras={(
        <>
          {check === null && <Notice kind="info">{P.cardChecking}</Notice>}
          {check !== null && !check.ok && (
            <div data-testid="card-blocked">
              <Notice kind="error">
                <strong>{P.cardBlockedTitle}</strong>
                <br />
                {blockedText(check.reason)}
              </Notice>
            </div>
          )}
          {check !== null && check.ok && check.ready.colleague && (
            <Notice kind="info"><span data-testid="card-colleague">{P.cardFromColleague(check.ready.colleague.name)}</span></Notice>
          )}
          {check !== null && check.ok && check.ready.colleague?.firstCheck && (
            <Notice kind="info"><span data-testid="card-first-check">{P.cardFirstCheck}</span></Notice>
          )}
          {check !== null && check.ok && giveOnly && giveWait === 'preparing' && (
            <Notice kind="info"><span data-testid="give-getting-ready" role="status">{P.mandateGettingReady}</span></Notice>
          )}
          {check !== null && check.ok && giveOnly && giveWait !== 'preparing' && <Notice kind="info"><span data-testid="give-not-here-yet">{P.mandateGivenNotApproved}</span></Notice>}
        </>
      )}
    />
  );
}

export interface RequestDetailProps extends RequestCardProps {
  onBack: () => void;
}

/** One request on its own page, with a way back to the list (the list's tap when the panel does not open by itself). */
export function RequestDetail({ onBack, ...card }: RequestDetailProps) {
  return (
    <div className="device-screen">
      <button type="button" className="av3-back" onClick={onBack}>{P.listBack}</button>
      <RequestCard {...card} />
    </div>
  );
}
