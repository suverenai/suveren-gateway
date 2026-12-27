/**
 * What this gateway's own execution journal says happened to an approved proposal (`GET /proposal-status/:id/outcome`).
 *
 * The Authority Server marks a proposal "executed" and holds its ticket as soon as the ticket is issued — also when the connector then
 * refused the call, the record changed underneath it, or this gateway's last guard refused to run it (`not_run`). Only the journal
 * knows, so every place that shows such a proposal or its ticket reads it here and never infers it from the server's status.
 */
import { useEffect, useRef, useState } from 'react';
import type { OutcomeResponse } from '../types';

export type ProposalOutcomeRead =
  /** Nothing to read: no proposal behind it, or a host without the journal (the phone). */
  | { state: 'none' }
  | { state: 'loading' }
  | { state: 'read'; outcome: OutcomeResponse }
  /** The read failed: the caller shows only what the Authority Server says. */
  | { state: 'unavailable' };

export function useProposalOutcome(
  proposalId: string | null | undefined,
  read: ((proposalId: string) => Promise<OutcomeResponse>) | undefined,
): ProposalOutcomeRead {
  const readRef = useRef(read);
  readRef.current = read;
  const canRead = !!proposalId && !!read;
  const [result, setResult] = useState<ProposalOutcomeRead>(canRead ? { state: 'loading' } : { state: 'none' });
  useEffect(() => {
    const r = readRef.current;
    if (!proposalId || !r) { setResult({ state: 'none' }); return; }
    let live = true;
    setResult({ state: 'loading' });
    r(proposalId)
      .then((outcome) => { if (live) setResult({ state: 'read', outcome }); })
      .catch(() => { if (live) setResult({ state: 'unavailable' }); });
    return () => { live = false; };
  }, [proposalId, canRead]);
  return result;
}

/** True when the journal says the gateway ran nothing on the ticket: then nothing was sent either. */
export function ranNothing(o: ProposalOutcomeRead): boolean {
  return o.state === 'read' && o.outcome.state === 'failed' && o.outcome.outcome === 'not_run';
}

/** Whether the journal contradicts the server's "executed": then no "Executed" may be shown for it. */
export function outcomeFailed(o: ProposalOutcomeRead): boolean {
  return o.state === 'read' && o.outcome.state === 'failed';
}
