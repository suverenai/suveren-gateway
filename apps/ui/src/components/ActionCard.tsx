import { resolveProposalLinks, type ProposalLink } from '@suveren/approval-card/lib/proposal-links';
import type { ThreadItem } from '../lib/thread-aggregator';
import { formatTimeLeft } from '../lib/time-left';
import { ProposalArgs, NotSealedArgs } from '@suveren/approval-card/components/ProposalArgs';
import { ProfileRail } from './ProfileRail';
import { RefusalResult } from '@suveren/approval-card/components/RefusalResult';
import { OutcomeBox } from '@suveren/approval-card/components/OutcomeBox';
import { useProposalOutcome, executedNotYetTrue, ranNothing } from '@suveren/approval-card/lib/use-proposal-outcome';
import { useOutcomeRound } from '../lib/use-outcome-round';
import { spClient } from '../lib/sp-client';
import { ApprovalCard } from '@suveren/approval-card/components/ApprovalCard';
import { useAuth } from '../contexts/AuthContext';
import { decideInQueue } from '../lib/approval-decision';
import { useApprovalTeamInfo } from '../lib/approval-team-info';
import type { DecisionKind, DecisionResult } from '@suveren/approval-card/lib/approval-flow';
import type { ApprovalOutcome } from '@suveren/approval-card/lib/approval-outcome';
import { TicketWhatWasDone } from './TicketWhatWasDone';
import { TicketWhatYouSaw } from './TicketWhatYouSaw';
import { isTestSetupAction, profileIdentity } from '@suveren/approval-card/lib/profile-identity';
import { splitTool, systemDisplayName, type ToolDisplay } from '@suveren/approval-card/lib/approval-view';
import type { IntegrationManifest, Proposal } from '../lib/sp-client';
import { outcomeAfterView, refusedAfterView, type OutcomeKindLabel } from '@suveren/approval-card/lib/reject-outcome';
import { useProposalContent, useDecryptedNote } from '@suveren/approval-card/lib/use-proposal-content';
import { useArchivedProposalArgs } from '../lib/use-archived-proposal-args';

type CardStatus = 'pending' | 'committed' | 'executed' | 'rejected' | 'expired' | 'refused';

// Maps thread/proposal statuses to the existing design-system CSS classes.
// Keeps this component independent of StatusBadge's narrower status union.
const STATUS_LABEL: Record<CardStatus, string> = {
  pending: 'Pending',
  committed: 'Approved',
  executed: 'Executed',
  rejected: 'Rejected',
  expired: 'Expired',
  // 2026-10-12 fix — overridden below by the REFUSED badge (via `refused`),
  // same pattern as 'rejected' is overridden by `outcome`; kept here only so
  // STATUS_LABEL/STATUS_CLASS stay total over CardStatus.
  refused: 'Refused',
};
const STATUS_CLASS: Record<CardStatus, string> = {
  pending: 'status-pending',
  committed: 'status-active',
  executed: 'status-active',
  rejected: 'status-revoked',
  expired: 'status-expired',
  refused: 'status-revoked',
};

// RJ2: once a proposal is resolved, the badge shows the actual outcome
// (REJECTED / CHANGE NEEDED / REPLACED) instead of the generic "Rejected" —
// see lib/reject-outcome.ts outcomeAfterView. REFUSED (2026-10-12 fix) is the
// Authority Server's own terminal refusal of an approved proposal's ticket —
// see refusedAfterView.
const OUTCOME_CLASS: Record<OutcomeKindLabel, string> = {
  REJECTED: 'status-revoked',
  'CHANGE NEEDED': 'status-change-needed',
  REPLACED: 'status-replaced',
  REFUSED: 'status-revoked',
};

function formatTimestamp(unixSeconds: number): string {
  const ageMs = Date.now() - unixSeconds * 1000;
  const hours = ageMs / 3_600_000;
  if (hours < 48) {
    if (hours < 1) {
      const minutes = Math.max(1, Math.round(ageMs / 60_000));
      return `${minutes}m ago`;
    }
    return `${Math.round(hours)}h ago`;
  }
  const d = new Date(unixSeconds * 1000);
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function shortToolName(namespaced: string): string {
  return namespaced.split('__').pop() ?? namespaced;
}

function isDestructive(tool: string): boolean {
  const lower = tool.toLowerCase();
  return (
    lower.includes('delete') ||
    lower.includes('refund') ||
    lower.includes('cancel') ||
    lower.includes('revoke')
  );
}




// NEVER truncate: this card is the review surface — the human approves
// exactly what they can read here, so the full content must be visible at
// once (an email body cut at 160 chars was approvable but not reviewable).
function formatArgValue(v: unknown): string {
  if (v == null) return '—';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map((x) => formatArgValue(x)).join(', ');
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

interface Props {
  item: ThreadItem;
  /** Declared by the acting integration's manifest — see resolveProposalLinks. */
  proposalLinks?: ProposalLink[];
  /** Labels and display kinds for the arguments (lib/approval-view.ts). */
  toolDisplay?: ToolDisplay;
  /** For the outcome box's "Refused by <System>" (lib/approval-view.ts systemDisplayName). */
  manifests?: IntegrationManifest[];
  /** To resolve a resolved proposal's "who" to "You" (lib/reject-outcome.ts). */
  currentUserId?: string;
  /** The covering mandate's own title, for a pending proposal's "Covered by" row. */
  mandateTitle?: string;
  /** A pending proposal was decided and the gateway has answered. */
  onDecided?: (proposalId: string, kind: DecisionKind, result: DecisionResult) => void;
}

/**
 * A pending review-mode proposal: the approval card (UI spec §17). Decided
 * through the proposal's own workspace queue.
 */
export function ReviewApprovalCard({ proposal, manifests, toolDisplay, proposalLinks, currentUserId, mandateTitle, onDecided, nextLabelText, onBusyChange, onOutcome, dismissLabel, onDismissResult, nextProposal }: {
  proposal: Proposal;
  manifests?: IntegrationManifest[];
  toolDisplay?: ToolDisplay;
  proposalLinks?: ProposalLink[];
  currentUserId: string;
  mandateTitle?: string;
  onDecided?: (proposalId: string, kind: DecisionKind, result: DecisionResult) => void;
  nextLabelText?: string | null;
  onBusyChange?: (busy: boolean) => void;
  onOutcome?: (outcome: ApprovalOutcome) => void;
  dismissLabel?: string;
  onDismissResult?: () => void;
  nextProposal?: Proposal | null;
}) {
  const { domain } = useAuth();
  const { nameOf, noteNames } = useApprovalTeamInfo(proposal);
  return (
    <ApprovalCard
      proposal={proposal}
      currentUserId={currentUserId}
      nameOf={nameOf}
      manifests={manifests}
      toolDisplay={toolDisplay}
      proposalLinks={proposalLinks}
      mandateTitle={mandateTitle}
      nextLabelText={nextLabelText}
      onBusyChange={onBusyChange}
      onOutcome={onOutcome}
      dismissLabel={dismissLabel}
      onDismissResult={onDismissResult}
      nextProposal={nextProposal}
      decide={(args) => decideInQueue(proposal, args, { activeDomain: domain, userId: currentUserId, names: noteNames })}
      onDecided={(kind, result) => onDecided?.(proposal.id, kind, result)}
    />
  );
}

const readOutcome = (id: string) => spClient.getProposalOutcome(id);

/** Anything in the thread: a waiting proposal is the approval card, the rest are records. */
export function ActionCard(props: Props) {
  const { item } = props;
  if (item.kind === 'proposal' && item.proposal.status === 'pending') {
    return (
      <ReviewApprovalCard
        proposal={item.proposal}
        manifests={props.manifests}
        toolDisplay={props.toolDisplay}
        proposalLinks={props.proposalLinks}
        currentUserId={props.currentUserId ?? ''}
        mandateTitle={props.mandateTitle}
        onDecided={props.onDecided}
      />
    );
  }
  return <RecordCard {...props} />;
}

function RecordCard({ item, proposalLinks, toolDisplay, manifests, currentUserId }: Props) {
  const isProposal = item.kind === 'proposal';
  const status: CardStatus = isProposal ? item.proposal.status : 'executed';
  const toolFull = isProposal ? item.proposal.tool : item.receipt.action;
  const toolShort = shortToolName(toolFull);
  const destructive = isDestructive(toolFull);
  const { integrationId } = splitTool(toolFull);
  const systemName = systemDisplayName(integrationId, manifests);

  // The after-state (mockup §3): what the server stored once this proposal
  // was resolved. Only ever set for a rejected/change-needed/replaced
  // proposal — null for anything else (pending/committed/executed/expired).
  const outcome = isProposal && status === 'rejected'
    ? outcomeAfterView(item.proposal, currentUserId ?? '')
    : null;
  // 2026-10-12 fix — the Authority Server's own terminal refusal of an
  // APPROVED proposal's ticket (a bound exceeded), distinct from `outcome`
  // above (a human decision). Backend truth: reads `proposal.refusal`
  // directly, no lookups — see refusedAfterView.
  const refused = isProposal && status === 'refused' ? refusedAfterView(item.proposal) : null;
  // PE1 G5 — a change-needed note is sealed; decrypt it for this after-
  // state display (a legacy row's plain note passes through unchanged).
  const decryptedNote = useDecryptedNote(
    isProposal ? (item.proposal.rejectedBy ?? item.proposal.approverRejectedBy ?? null) : null,
  );

  // PE1 — decrypt this proposal's sealed toolArgs (or pass a legacy row's
  // plain ones through) for the non-pending display branch below (pending
  // uses ApprovalBody's own, with the card-level decision-button gating
  // wired through onContentState). A receipt (ticket) item never has this —
  // its "What was done" always reads the local archive (TicketWhatWasDone).
  const content = useProposalContent(isProposal ? item.proposal : { toolArgs: undefined, content: undefined });
  // A decided proposal this gateway executed: its approved toolArgs from the
  // local archive first — the AS deletes the content once the ticket is
  // issued (DEC-22). No local copy → the AS copy as before (which may now be
  // empty, and then no arguments show).
  const archived = useArchivedProposalArgs(isProposal && status !== 'pending' ? item.proposal.id : null);
  const args = isProposal ? (archived ?? content.toolArgs) : null;
  const executionContext = isProposal ? item.proposal.executionContext : item.receipt.executionContext;
  const cumulative = !isProposal ? item.receipt.cumulativeState : null;

  // AU4/AU5 and the last guard: the Authority Server says "executed" (and a ticket exists) as soon as it issued the ticket, also
  // when the connector refused the call, the record changed underneath it, or this gateway did not run it (`not_run`). This
  // gateway's execution journal holds what really happened; it is read for an executed proposal AND for a ticket that came from a
  // proposal (the "All" view may list only the ticket). Until it is read, "Executed" is not claimed.
  const outcomeFor = isProposal ? (item.proposal.status === 'executed' ? item.proposal.id : null) : (item.receipt.proposalId ?? null);
  const local = useProposalOutcome(outcomeFor, readOutcome, useOutcomeRound());
  const hideExecuted = status === 'executed' && executedNotYetTrue(local);

  // Links the reviewer can open. This is the card review mode actually uses —
  // ApproverProposalCard is only for above-cap approvals — so a link wired only
  // there never reaches the person deciding.
  const inspectLinks = isProposal && args ? resolveProposalLinks(proposalLinks, args, toolDisplay?.executionMapping) : [];
  const ctxEntries = Object.entries(executionContext ?? {});
  // Test setup: the delegation profile, OR a setup__* tool.
  const testSetup = profileIdentity(item.profileId).testSetup || isTestSetupAction(toolFull);

  return (
    <div className="card id-card">
      <ProfileRail profileId={item.profileId} />
      <div className="id-body">
      {(
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.75rem', flexWrap: 'wrap' }}>
        <code style={{ fontSize: '0.85rem' }}>{toolShort}</code>
        {testSetup && <span className="sim-mark">Test setup</span>}
        {item.commitmentMode === 'automatic' && (
          <span style={{ fontSize: '0.7rem', color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
            automatic
          </span>
        )}
        <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          {isProposal && status === 'pending' && (() => {
            const left = formatTimeLeft(item.proposal.expiresAt, Date.now());
            return (
              <span style={{
                fontSize: '0.72rem',
                color: 'var(--text-tertiary)',
                fontWeight: left.urgent ? 600 : 400,
                whiteSpace: 'nowrap',
              }}>
                {left.label}
              </span>
            );
          })()}
          {!hideExecuted && (
            <span
              data-testid={outcome || refused ? 'outcome-kind' : 'status-badge'}
              className={`status-badge ${outcome ? OUTCOME_CLASS[outcome.kind] : refused ? OUTCOME_CLASS.REFUSED : STATUS_CLASS[status]}`}
            >
              {outcome ? outcome.kind : refused ? refused.kind : STATUS_LABEL[status]}
            </span>
          )}
          <span style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>
            {formatTimestamp(item.sortTimestamp)}
          </span>
        </span>
      </div>
      )}

      {/* AU4/AU5: what the journal says beyond the AS's own status (see `local` above); nothing otherwise. */}
      <OutcomeBox read={local} systemName={systemName} />

      {/* RJ2 — the after-state: what the person decided, by whom, and (for
          "Change needed") the note the AI will read. Read straight off the
          server's own rejectedBy/approverRejectedBy — no lookups. */}
      {outcome && (
        <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '0.75rem' }}>
          <div>By {outcome.who}, {formatTimestamp(outcome.at)}</div>
          {(decryptedNote ?? outcome.note) && (
            <div data-testid="outcome-note" style={{ marginTop: '0.2rem' }}>
              {outcome.kind === 'CHANGE NEEDED' ? 'Change: ' : 'Note: '}{decryptedNote ?? outcome.note}
            </div>
          )}
        </div>
      )}

      {/* 2026-10-12 fix — the Authority Server's own terminal refusal
          (a bound exceeded after approval). Backend truth, straight off
          `proposal.refusal` — never EXECUTED for this. */}
      {refused && isProposal && <RefusalResult proposal={item.proposal} manifests={manifests} />}

      {destructive && (
        <div className="note-attention" style={{
          display: 'flex', alignItems: 'center', gap: '0.4rem',
          fontSize: '0.8rem', padding: '0.4rem 0.6rem', marginBottom: '0.75rem',
        }}>
          <span className="msg-attention">Irreversible action</span>
        </div>
      )}

      {/* A record of a decided/expired proposal, or a ticket — not a review surface. */}
      {(
        <>
          {/* Above the arguments on purpose: what can be looked at should come
              before what can only be read. */}
          {inspectLinks.length > 0 && (
            <div style={{ marginBottom: '0.75rem', display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
              {inspectLinks.map(l => (
                <a
                  key={l.label}
                  href={l.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-secondary btn-sm"
                  style={{ textDecoration: 'none' }}
                  title={l.description ?? l.href}
                >
                  {l.label} &#8599;
                </a>
              ))}
            </div>
          )}

          {isProposal ? (
            <>
              {args && <ProposalArgs args={args} display={toolDisplay} />}
              {args && <NotSealedArgs args={args} display={toolDisplay} />}
              {ctxEntries.length > 0 && (
                <div style={{ marginBottom: '0.75rem', fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                  {ctxEntries.map(([k, v]) => `${k}=${formatArgValue(v)}`).join(' · ')}
                </div>
              )}
            </>
          ) : (
            /* A ticket (receipt) — "What was done" first, same treatment as
               ReceiptCard.tsx (AU6). Self-contained: fetches its own local
               archive entry, so this card needs no extra wiring. AU10 §8.4's
               "What you saw" follows, only for a receipt that ran via a
               committed (review-mode) proposal. */
            <>
              {/* Not run: nothing was sent, so there is no "What was sent" to show (it would point to "the gateway that ran it"). */}
              {local.state !== 'loading' && !ranNothing(local) && <TicketWhatWasDone receipt={item.receipt} manifests={manifests} />}
              {item.receipt.proposalId && (
                <TicketWhatYouSaw
                  proposalId={item.receipt.proposalId}
                  tool={item.receipt.action}
                  manifests={manifests}
                />
              )}
            </>
          )}
        </>
      )}

      {cumulative && (
        <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', marginBottom: '0.5rem' }}>
          After this action · today: {cumulative.daily.count} action{cumulative.daily.count === 1 ? '' : 's'}
          {cumulative.daily.amount > 0 ? `, ${cumulative.daily.amount}` : ''}
          {cumulative.weekly ? <>{' · '}this week: {cumulative.weekly.count}{cumulative.weekly.amount > 0 ? `, ${cumulative.weekly.amount}` : ''}</> : null}
          {' · '}this month: {cumulative.monthly.count}
          {cumulative.monthly.amount > 0 ? `, ${cumulative.monthly.amount}` : ''}
        </div>
      )}

      <div style={{ marginTop: '0.5rem', fontSize: '0.7rem', color: 'var(--text-tertiary)' }}>
        {isProposal ? 'Proposal' : 'Ticket'}: {item.id}
      </div>
      </div>
    </div>
  );
}
