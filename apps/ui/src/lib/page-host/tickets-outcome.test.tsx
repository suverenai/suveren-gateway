// @vitest-environment jsdom
/**
 * The Tickets page (candidate report 0.58.0, finding 1): the Authority Server issues a ticket before anything runs, so a ticket exists
 * also for an approved action this gateway did not run (`not_run`). Its card said "What was sent — Only on the gateway that ran it"
 * and nowhere that nothing ran. It must show the approved "Not run" box, open or closed, read from this gateway's journal.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import type { ExecutionReceipt, OutcomeResponse } from '@suveren/approval-card/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sp = vi.hoisted(() => ({ outcome: { state: 'none' } as unknown, asked: [] as string[] }));
vi.mock('../sp-client', () => ({
  spClient: { getProposalOutcome: async (id: string) => { sp.asked.push(id); return sp.outcome; } },
}));
vi.mock('../device-client', () => ({ deviceClient: {} }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({}) }));
vi.mock('@suveren/approval-card/lib/profile-cache', () => ({ useProfile: () => null }));
vi.mock('@suveren/approval-card/lib/source-manifests', () => ({ useSourceManifests: () => [] }));
vi.mock('@suveren/approval-card/lib/area-catalog', () => ({ useAreaCatalog: () => [] }));
vi.mock('@suveren/approval-card/components/TicketHeadline', () => ({ TicketHeadline: () => <span>Quote</span> }));
vi.mock('@suveren/approval-card/components/TicketWhatWasDone', () => ({ TicketWhatWasDone: () => <div data-testid="what-was-sent">What was sent</div> }));
vi.mock('@suveren/approval-card/components/TicketWhatYouSaw', () => ({ TicketWhatYouSaw: () => null }));

import { configureApprovalHost, type ApprovalHost } from '@suveren/approval-card/host';
import { ReceiptCard } from '@suveren/approval-card/components/ReceiptCard';
import { gatewayTickets } from './tickets';

const NOT_RUN_NOTE = "Approved, but your gateway did not run it: the person who approved is no longer on your team's member list. Nothing was done. Ask the AI to request it again.";

function host(tickets: object) {
  configureApprovalHost({ pages: { tickets } } as unknown as ApprovalHost);
}
const receipt = (over: Partial<ExecutionReceipt> = {}): ExecutionReceipt => ({
  id: '1ba63395aaaa', groupId: 'g', userId: 'u', attestationHash: 'h', profileId: 'sales@0.4', path: 'p', action: 'erp__create_quote',
  executionContext: {}, cumulativeState: { daily: { amount: 0, count: 1 }, monthly: { amount: 0, count: 1 } }, timestamp: Math.floor(Date.now() / 1000),
  signature: 's', proposalId: '26c99203394f', ...over,
});
const card = (r: ExecutionReceipt) => <ReceiptCard receipt={r} manifests={[]} spUrl="" formatDate={() => ''} onOpenComplete={() => undefined} />;

beforeEach(() => { sp.outcome = { state: 'none' }; sp.asked = []; });
afterEach(cleanup);

describe('Tickets page: a ticket this gateway did not run', () => {
  it('the gateway page reads the outcome of the ticket\'s proposal from its own journal', async () => {
    sp.outcome = { state: 'failed', outcome: 'not_run' } satisfies OutcomeResponse;
    expect(await gatewayTickets.getProposalOutcome!('26c99203394f')).toEqual({ state: 'failed', outcome: 'not_run' });
    expect(sp.asked).toEqual(['26c99203394f']);
  });

  it('shows "Not run" on the closed card, and no "What was sent" when opened', async () => {
    sp.outcome = { state: 'failed', outcome: 'not_run' };
    host(gatewayTickets);
    render(card(receipt()));
    expect(await screen.findByText('Not run')).toBeTruthy();
    expect(screen.getByText(NOT_RUN_NOTE)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.queryByTestId('what-was-sent')).toBeNull();
    expect(screen.getByText('Not run')).toBeTruthy();
  });

  it('a ticket that ran: no box, and "What was sent" when opened', async () => {
    sp.outcome = { state: 'done', at: 1 };
    host(gatewayTickets);
    render(card(receipt()));
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(await screen.findByTestId('what-was-sent')).toBeTruthy();
    expect(screen.queryByTestId('outcome-box')).toBeNull();
  });

  it('a host without the journal (the phone) reads nothing', () => {
    const { getProposalOutcome: _drop, ...phoneLike } = gatewayTickets;
    host(phoneLike);
    render(card(receipt()));
    expect(sp.asked).toEqual([]);
    expect(screen.queryByTestId('outcome-box')).toBeNull();
  });
});
