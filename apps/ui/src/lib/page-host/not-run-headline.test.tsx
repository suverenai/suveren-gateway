// @vitest-environment jsdom
/**
 * A ticket this gateway did not run (`not_run`): its headline says so, "<area> · <label> — not run" (owner decision 2026-12-28, option C).
 * Generic: it follows the manifest's label ("Quote drafted — not run") and the fallback ("Sales · create — not run"). Read from the
 * gateway's journal, on the ticket card, the dashboard's approved rows and a mandate's ticket rows; nothing for a ticket that ran.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExecutionReceipt, IntegrationManifest, OutcomeResponse } from '@suveren/approval-card/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sp = vi.hoisted(() => ({ outcome: { state: 'none' } as unknown }));
vi.mock('../sp-client', () => ({ spClient: { getProposalOutcome: async () => sp.outcome } }));
vi.mock('../device-client', () => ({ deviceClient: {} }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({}) }));
vi.mock('@suveren/approval-card/lib/profile-cache', () => ({ useProfile: () => null }));
vi.mock('@suveren/approval-card/lib/source-manifests', () => ({ useSourceManifests: () => [] }));
vi.mock('@suveren/approval-card/lib/area-catalog', () => ({ useAreaCatalog: () => [] }));
vi.mock('@suveren/approval-card/components/TicketWhatWasDone', () => ({ TicketWhatWasDone: () => null }));
vi.mock('@suveren/approval-card/components/TicketWhatYouSaw', () => ({ TicketWhatYouSaw: () => null }));

import { configureApprovalHost, type ApprovalHost } from '@suveren/approval-card/host';
import { ReceiptCard } from '@suveren/approval-card/components/ReceiptCard';
import { NotRunMark } from '@suveren/approval-card/components/NotRunMark';
import { NOT_RUN_MARK } from '@suveren/approval-card/lib/use-proposal-outcome';
import { gatewayTickets } from './tickets';

// The headline from the label (no archive read in this test host), so the label itself is what the headline shows.
const { getTicketHeadlines: _a, ...tickets } = gatewayTickets as typeof gatewayTickets & { getTicketHeadlines?: unknown };
const MANIFEST = { id: 'erp', toolGating: { overrides: { create_quote: { actionLabel: 'Quote drafted' } } } } as unknown as IntegrationManifest;
const receipt = (over: Partial<ExecutionReceipt> = {}): ExecutionReceipt => ({
  id: '1ba63395aaaa', groupId: 'g', userId: 'u', attestationHash: 'h', profileId: 'sales@0.4', path: 'p', action: 'erp__create_quote',
  executionContext: {}, cumulativeState: { daily: { amount: 0, count: 1 }, monthly: { amount: 0, count: 1 } }, timestamp: Math.floor(Date.now() / 1000),
  signature: 's', proposalId: '26c99203394f', ...over,
});
const headline = () => screen.getByTestId('ticket-headline').textContent;

beforeEach(() => { sp.outcome = { state: 'none' }; configureApprovalHost({ pages: { tickets } } as unknown as ApprovalHost); });
afterEach(cleanup);

describe('the headline of a ticket that did not run', () => {
  it('the mark, verbatim', () => expect(NOT_RUN_MARK).toBe(' — not run'));

  it('manifest label: "Quote drafted — not run"', async () => {
    sp.outcome = { state: 'failed', outcome: 'not_run' } satisfies OutcomeResponse;
    render(<ReceiptCard receipt={receipt()} manifests={[MANIFEST]} spUrl="" formatDate={() => ''} onOpenComplete={() => undefined} />);
    await screen.findByTestId('not-run-mark');
    expect(headline()).toBe('Quote drafted — not run');
  });

  it('fallback label: "Sales · create — not run"', async () => {
    sp.outcome = { state: 'failed', outcome: 'not_run' };
    render(<ReceiptCard receipt={receipt({ actionType: 'create' } as Partial<ExecutionReceipt>)} manifests={[]} spUrl="" formatDate={() => ''} onOpenComplete={() => undefined} />);
    await screen.findByTestId('not-run-mark');
    expect(headline()).toBe('Sales · create — not run');
  });

  it('re-check R2 F2: approved, the gateway stopped before running it: "— not run", and the box names the stop, not the team list', async () => {
    sp.outcome = { state: 'failed', outcome: 'not_run', cause: 'stopped' } satisfies OutcomeResponse;
    render(<ReceiptCard receipt={receipt()} manifests={[MANIFEST]} spUrl="" formatDate={() => ''} onOpenComplete={() => undefined} />);
    await screen.findByTestId('not-run-mark');
    expect(headline()).toBe('Quote drafted — not run');
    // addendum 2, E6 (approved, Rec. A): the box on the real card, verbatim
    const box = screen.getByTestId('outcome-box');
    expect(box.querySelector('h4')!.textContent).toBe('Not run');
    expect(box.querySelector('.outcome-note')!.textContent).toBe('Approved, but your gateway stopped before it ran this. Nothing was done. Ask the AI to request it again.');
    expect(document.body.textContent).not.toMatch(/member list/);
  });

  it('re-check R2 F2: started, and the process that ran it is gone: "— outcome unknown", never a plain "Quote drafted"', async () => {
    sp.outcome = { state: 'intent', at: 1, unknown: true } satisfies OutcomeResponse;
    render(<ReceiptCard receipt={receipt()} manifests={[MANIFEST]} spUrl="" formatDate={() => ''} onOpenComplete={() => undefined} />);
    await screen.findByTestId('outcome-unknown-mark');
    // addendum 2, E8 (approved, Rec. A): the mark after the headline
    expect(headline()).toBe('Quote drafted — outcome unknown');
    // addendum 2, E7 (approved, Rec. A): the box on the real card, verbatim, with the connector's display name
    const box = screen.getByTestId('outcome-box');
    expect(box.getAttribute('data-outcome')).toBe('unknown');
    expect(box.querySelector('h4')!.textContent).toBe('Outcome unknown');
    expect(box.querySelector('.outcome-note')!.textContent).toBe('Your gateway started this and then stopped, so it does not know whether it was done. Check in ERP before you ask the AI again.');
  });

  it('addendum 2, E8: the dashboard and mandate rows carry "— outcome unknown" too', async () => {
    sp.outcome = { state: 'intent', at: 1, unknown: true };
    render(<span data-testid="row">Sales · Quote drafted<NotRunMark proposalId="26c99203394f" /></span>);
    await screen.findByTestId('outcome-unknown-mark');
    expect(screen.getByTestId('row').textContent).toBe('Sales · Quote drafted — outcome unknown');
  });

  it('started and still running (no `unknown`): the headline as it was', async () => {
    sp.outcome = { state: 'intent', at: 1 } satisfies OutcomeResponse;
    render(<ReceiptCard receipt={receipt()} manifests={[MANIFEST]} spUrl="" formatDate={() => ''} onOpenComplete={() => undefined} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(headline()).toBe('Quote drafted');
  });

  it('a ticket that ran, or failed otherwise: the headline as it was', async () => {
    for (const o of [{ state: 'done', at: 1 }, { state: 'failed', outcome: 'refused' }]) {
      sp.outcome = o;
      render(<ReceiptCard receipt={receipt()} manifests={[MANIFEST]} spUrl="" formatDate={() => ''} onOpenComplete={() => undefined} />);
      await new Promise((r) => setTimeout(r, 20));
      expect(headline()).toBe('Quote drafted');
      cleanup();
    }
  });

  it('the dashboard and mandate rows use the same mark, read from the journal', async () => {
    sp.outcome = { state: 'failed', outcome: 'not_run' };
    render(<span data-testid="row">Sales · Quote drafted<NotRunMark proposalId="26c99203394f" /></span>);
    await screen.findByTestId('not-run-mark');
    expect(screen.getByTestId('row').textContent).toBe('Sales · Quote drafted — not run');
  });

  it('a host without the journal (the phone): no mark', async () => {
    sp.outcome = { state: 'failed', outcome: 'not_run' };
    const { getProposalOutcome: _drop, ...phoneLike } = tickets;
    configureApprovalHost({ pages: { tickets: phoneLike } } as unknown as ApprovalHost);
    render(<span data-testid="row">x<NotRunMark proposalId="26c99203394f" /></span>);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId('row').textContent).toBe('x');
  });

  // The dashboard and the Mandates page are too large to render here; their headline lines carry the mark (source check, so removing
  // it fails a test). The mark's behaviour itself is the case above.
  it('the dashboard\'s approved rows and a mandate\'s ticket rows put the mark after the label', () => {
    const src = (rel: string) => readFileSync(join(import.meta.dirname, rel), 'utf8');
    expect(src('../../components/CoreColumns.tsx')).toContain('{area} · {actionLabel(t, manifests)}<NotRunMark proposalId={t.proposalId} />');
    expect(src('../../../../../packages/approval-card/src/pages/mandates/MandatesPage.tsx')).toContain('{actionLabel(r, manifests)}<NotRunMark proposalId={r.proposalId} />');
  });
});
