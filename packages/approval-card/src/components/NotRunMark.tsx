/**
 * The mark after a ticket's headline when this gateway's journal says it ran nothing on it (`not_run`): "Sales · Quote drafted — not run".
 * Read from the journal (`getProposalOutcome`), never inferred; a host without the journal (the phone) reads nothing and shows nothing.
 */
import { ticketsHostIfConfigured } from '../pages/tickets/tickets-host';
import { NOT_RUN_MARK, OUTCOME_UNKNOWN_MARK, outcomeUnknown, ranNothing, useProposalOutcome, type ProposalOutcomeRead } from '../lib/use-proposal-outcome';

const noRound = (): number => 0;

/** The mark for an outcome already read (a card that reads it for other reasons too). */
export function NotRunMarkFor({ outcome }: { outcome: ProposalOutcomeRead }) {
  if (ranNothing(outcome)) return <span data-testid="not-run-mark">{NOT_RUN_MARK}</span>;
  if (outcomeUnknown(outcome)) return <span data-testid="outcome-unknown-mark">{OUTCOME_UNKNOWN_MARK}</span>;
  return null;
}

/** The mark for a ticket's proposal, read here. */
export function NotRunMark({ proposalId }: { proposalId?: string | null }) {
  const host = ticketsHostIfConfigured();
  const useRound = host?.useOutcomeRound ?? noRound;   // the same member on every render of a host: a stable hook order
  const outcome = useProposalOutcome(proposalId, host?.getProposalOutcome, useRound());
  return <NotRunMarkFor outcome={outcome} />;
}
