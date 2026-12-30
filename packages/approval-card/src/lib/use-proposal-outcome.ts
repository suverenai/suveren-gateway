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
  /** Read again when this changes (the gateway page: an execution failed or a ticket was recorded). The last answer stays on screen
   *  while the new one is read; a different proposal starts from loading. */
  round = 0,
): ProposalOutcomeRead {
  const readRef = useRef(read);
  readRef.current = read;
  const canRead = !!proposalId && !!read;
  const [result, setResult] = useState<{ id: string | null; read: ProposalOutcomeRead }>({ id: proposalId ?? null, read: canRead ? { state: 'loading' } : { state: 'none' } });
  useEffect(() => {
    const r = readRef.current;
    if (!proposalId || !r) { setResult({ id: proposalId ?? null, read: { state: 'none' } }); return; }
    let live = true;
    setResult((prev) => (prev.id === proposalId && prev.read.state !== 'none' ? prev : { id: proposalId, read: { state: 'loading' } }));
    r(proposalId)
      .then((outcome) => { if (live) setResult({ id: proposalId, read: { state: 'read', outcome } }); })
      .catch(() => { if (live) setResult({ id: proposalId, read: { state: 'unavailable' } }); });
    return () => { live = false; };
  }, [proposalId, canRead, round]);
  // Never the answer for another proposal, not even for one frame.
  if (result.id !== (proposalId ?? null)) return canRead ? { state: 'loading' } : { state: 'none' };
  return result.read;
}

/**
 * "Executed" is not claimed while the journal is being read the first time, nor against a failed outcome, nor for a started run whose
 * process is gone (`unknown`: how it ended will never be written). A started run that may still be running (`intent` without
 * `unknown`) keeps the server's word: its end sends no event of its own when it succeeds, so hiding the badge then would leave a run
 * that worked without one; when it fails, `execution-failed` makes the card read again.
 */
export function executedNotYetTrue(o: ProposalOutcomeRead): boolean {
  return o.state === 'loading' || (o.state === 'read' && (o.outcome.state === 'failed' || outcomeUnknown(o)));
}

/** True when the journal says the run started and the process that started it is gone: how it ended is not known. */
export function outcomeUnknown(o: ProposalOutcomeRead): boolean {
  return o.state === 'read' && o.outcome.state === 'intent' && o.outcome.unknown === true;
}

/** True when the journal says the gateway ran nothing on the ticket: then nothing was sent either. */
export function ranNothing(o: ProposalOutcomeRead): boolean {
  return o.state === 'read' && o.outcome.state === 'failed' && o.outcome.outcome === 'not_run';
}


/**
 * The headline of a ticket this gateway did not run (`not_run`): the headline as it is, then this mark (owner decision 2026-12-28,
 * option C). Generic: it follows any headline, the manifest's label as well as the fallback ("Sales · create — not run").
 */
export const NOT_RUN_MARK = ' \u2014 not run'; // approved 2026-12-28

/** The mark after the headline of a ticket whose run started and never reported how it ended (re-check R2 F2). */
export const OUTCOME_UNKNOWN_MARK = ' \u2014 outcome unknown'; // approved 2026-12-30 (addendum 2, E8 A)
