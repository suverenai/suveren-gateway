/**
 * A counter that moves when this gateway's execution journal may have changed for a shown action: an execution failed (the last
 * guard, a connector refusal) or a ticket was recorded. Cards that show what the journal says read it again then, so a card shown
 * before the gateway ran the action does not keep its first answer (useProposalOutcome's `round`).
 */
import { useCallback, useState } from 'react';
import { useSSEEvent } from '../contexts/EventSourceContext';

export function useOutcomeRound(): number {
  const [round, setRound] = useState(0);
  const bump = useCallback(() => setRound((n) => n + 1), []);
  useSSEEvent('execution-failed', bump);
  useSSEEvent('ticket-recorded', bump);
  return round;
}
