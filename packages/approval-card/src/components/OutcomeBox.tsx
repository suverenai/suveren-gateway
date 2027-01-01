/**
 * "What really happened" after an approved proposal whose ticket the Authority Server issued (AU4/AU5): the connector refused it,
 * the record changed underneath it, this gateway did not run it (`not_run`), or it started and its process is gone (`unknown`). The words are lib/approval-preview-view.ts
 * `outcomeBoxView`; this only lays them out. Renders nothing when the journal says nothing beyond the server's own status.
 */
import { outcomeBoxView } from '../lib/approval-preview-view';
import type { ProposalOutcomeRead } from '../lib/use-proposal-outcome';

export function OutcomeBox({ read, systemName }: { read: ProposalOutcomeRead; systemName: string }) {
  if (read.state !== 'read') return null;
  const view = outcomeBoxView(read.outcome, systemName);
  if (!view) return null;
  return (
    <div className="outcome-box" data-testid="outcome-box" data-outcome={read.outcome.state === 'intent' ? 'unknown' : (read.outcome.outcome ?? 'failed')}>
      <h4>{view.heading}</h4>
      <p className="outcome-note">{view.note}</p>
    </div>
  );
}

