// @vitest-environment jsdom
/**
 * The Approvals page's "All" view (candidate report 0.58.0, finding 1): an approved action this gateway's last guard did not run
 * (`not_run`) was shown as a ticket card "create_quote · EXECUTED" with "What was sent — Only on the gateway that ran it", and the
 * approved "Not run" box never appeared. The Authority Server issues the ticket before anything runs, so the All view may hold only
 * the ticket: the card must read this gateway's journal for the ticket's proposal too, and never claim "Executed" against it.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import type { ExecutionReceipt, OutcomeResponse, Proposal } from '@suveren/approval-card/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const outcomes = vi.hoisted(() => ({ byId: {} as Record<string, unknown>, asked: [] as string[] }));
vi.mock('../lib/sp-client', () => ({
  spClient: {
    getProposalOutcome: async (id: string) => {
      outcomes.asked.push(id);
      const o = outcomes.byId[id];
      if (o instanceof Error) throw o;
      return o ?? { state: 'none' };
    },
  },
}));
const round = vi.hoisted(() => ({ value: 0 }));
vi.mock('../lib/use-outcome-round', () => ({ useOutcomeRound: () => round.value }));
vi.mock('./TicketWhatWasDone', () => ({ TicketWhatWasDone: () => <div data-testid="what-was-sent">What was sent</div> }));
vi.mock('./TicketWhatYouSaw', () => ({ TicketWhatYouSaw: () => null }));
vi.mock('./ProfileRail', () => ({ ProfileRail: () => null }));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ domain: '' }) }));
vi.mock('../lib/approval-decision', () => ({ decideInQueue: async () => ({}) }));
vi.mock('../lib/approval-team-info', () => ({ useApprovalTeamInfo: () => ({ nameOf: () => undefined, noteNames: {} }) }));
vi.mock('../lib/use-archived-proposal-args', () => ({ useArchivedProposalArgs: () => null }));
vi.mock('@suveren/approval-card/lib/use-proposal-content', () => ({
  useProposalContent: () => ({ toolArgs: undefined }),
  useDecryptedNote: () => null,
}));

import { ActionCard } from './ActionCard';
import type { ThreadItem } from '../lib/thread-aggregator';

const NOT_RUN_NOTE = "Approved, but your gateway did not run it: the person who approved is no longer on your team's member list. Nothing was done. Ask the AI to request it again.";

const receipt = (over: Partial<ExecutionReceipt> = {}): ExecutionReceipt => ({
  id: '1ba63395aaaa', groupId: 'g', userId: 'u', attestationHash: 'h', profileId: 'sales@0.4', path: 'p', action: 'erp__create_quote',
  executionContext: {}, cumulativeState: { daily: { amount: 0, count: 1 }, monthly: { amount: 0, count: 1 } }, timestamp: Math.floor(Date.now() / 1000),
  signature: 's', proposalId: '26c99203394f', ...over,
});
const ticketItem = (r: ExecutionReceipt): ThreadItem => ({ kind: 'receipt', id: r.id, sortTimestamp: r.timestamp, commitmentMode: 'review', profileId: r.profileId, receipt: r });
const proposalItem = (p: Partial<Proposal>): ThreadItem => {
  const proposal = { id: '26c99203394f', tool: 'erp__create_quote', profileId: 'sales@0.4', status: 'executed', createdAt: Math.floor(Date.now() / 1000), ...p } as Proposal;
  return { kind: 'proposal', id: proposal.id, sortTimestamp: proposal.createdAt, commitmentMode: 'review', profileId: proposal.profileId, proposal };
};
const notRun: OutcomeResponse = { state: 'failed', outcome: 'not_run' };

beforeEach(() => { outcomes.byId = {}; outcomes.asked = []; round.value = 0; });
afterEach(cleanup);

describe('All view: a ticket whose proposal this gateway did not run', () => {
  it('shows "Not run" with the approved text, no "Executed", no "What was sent"', async () => {
    outcomes.byId['26c99203394f'] = notRun;
    render(<ActionCard item={ticketItem(receipt())} manifests={[]} />);
    expect(await screen.findByText('Not run')).toBeTruthy();
    expect(screen.getByText(NOT_RUN_NOTE)).toBeTruthy();
    expect(outcomes.asked).toEqual(['26c99203394f']);
    expect(document.body.textContent).not.toMatch(/executed/i);
    expect(screen.queryByTestId('what-was-sent')).toBeNull();
  });

  it('a ticket that ran keeps "Executed" and "What was sent"', async () => {
    outcomes.byId['26c99203394f'] = { state: 'done', at: 1 };
    render(<ActionCard item={ticketItem(receipt())} manifests={[]} />);
    await waitFor(() => expect(screen.getByTestId('status-badge').textContent).toBe('Executed'));
    expect(screen.getByTestId('what-was-sent')).toBeTruthy();
    expect(screen.queryByTestId('outcome-box')).toBeNull();
  });

  it('a ticket without a proposal (automatic) reads nothing and shows "Executed" at once', () => {
    render(<ActionCard item={ticketItem(receipt({ proposalId: undefined }))} manifests={[]} />);
    expect(screen.getByTestId('status-badge').textContent).toBe('Executed');
    expect(outcomes.asked).toEqual([]);
  });

  it('the journal cannot be read: the server\'s own status stands', async () => {
    outcomes.byId['26c99203394f'] = new Error('down');
    render(<ActionCard item={ticketItem(receipt())} manifests={[]} />);
    await waitFor(() => expect(screen.getByTestId('status-badge').textContent).toBe('Executed'));
  });
});

describe('All view: the proposal itself', () => {
  it('an executed proposal the gateway did not run shows "Not run" and no "Executed" badge', async () => {
    outcomes.byId['26c99203394f'] = notRun;
    render(<ActionCard item={proposalItem({})} manifests={[]} />);
    expect(await screen.findByText('Not run')).toBeTruthy();
    expect(screen.queryByTestId('status-badge')).toBeNull();
    expect(document.body.textContent).not.toMatch(/executed/i);
  });

  it('a connector refusal after approval shows its box and no "Executed"', async () => {
    outcomes.byId['26c99203394f'] = { state: 'failed', outcome: 'refused', detail: 'customer locked' };
    render(<ActionCard item={proposalItem({})} manifests={[{ id: 'erp', name: 'ERP' } as never]} />);
    expect(await screen.findByText('Refused by ERP')).toBeTruthy();
    expect(screen.queryByTestId('status-badge')).toBeNull();
  });
});

describe('the card follows the journal', () => {
  it('started and not finished (intent), then done: "Executed" stays (a success sends no event of its own)', async () => {
    outcomes.byId['26c99203394f'] = { state: 'intent', at: 1 };
    const { rerender } = render(<ActionCard item={ticketItem(receipt())} manifests={[]} />);
    await waitFor(() => expect(screen.getByTestId('status-badge').textContent).toBe('Executed'));
    outcomes.byId['26c99203394f'] = { state: 'done', at: 2 };
    round.value = 1;
    rerender(<ActionCard item={ticketItem(receipt())} manifests={[]} />);
    await waitFor(() => expect(outcomes.asked.length).toBe(2));
    expect(screen.getByTestId('status-badge').textContent).toBe('Executed');
  });

  it('started, then not run: the execution-failed event turns it into "Not run"', async () => {
    outcomes.byId['26c99203394f'] = { state: 'intent', at: 1 };
    const { rerender } = render(<ActionCard item={ticketItem(receipt())} manifests={[]} />);
    await waitFor(() => expect(screen.getByTestId('status-badge').textContent).toBe('Executed'));
    outcomes.byId['26c99203394f'] = notRun;
    round.value = 1;
    rerender(<ActionCard item={ticketItem(receipt())} manifests={[]} />);
    expect(await screen.findByText('Not run')).toBeTruthy();
    expect(screen.queryByTestId('status-badge')).toBeNull();
  });

  it('a card shown before the guard refused reads the journal again when the gateway says so', async () => {
    outcomes.byId['26c99203394f'] = { state: 'none' };
    const { rerender } = render(<ActionCard item={ticketItem(receipt())} manifests={[]} />);
    await waitFor(() => expect(screen.getByTestId('status-badge').textContent).toBe('Executed'));
    outcomes.byId['26c99203394f'] = notRun;
    round.value = 1;   // the execution-failed event
    rerender(<ActionCard item={ticketItem(receipt())} manifests={[]} />);
    expect(await screen.findByText('Not run')).toBeTruthy();
    expect(screen.queryByTestId('status-badge')).toBeNull();
    expect(outcomes.asked).toEqual(['26c99203394f', '26c99203394f']);
  });

  it('"What was sent" waits for the journal', async () => {
    let answer: (o: OutcomeResponse) => void = () => undefined;
    outcomes.byId['26c99203394f'] = undefined;
    const pending = new Promise<OutcomeResponse>(r => { answer = r; });
    outcomes.byId['26c99203394f'] = { then: (f: (o: OutcomeResponse) => unknown, g: (e: unknown) => unknown) => pending.then(f, g) };
    render(<ActionCard item={ticketItem(receipt())} manifests={[]} />);
    expect(screen.queryByTestId('what-was-sent')).toBeNull();
    answer(notRun);
    expect(await screen.findByText('Not run')).toBeTruthy();
    expect(screen.queryByTestId('what-was-sent')).toBeNull();
  });
});
