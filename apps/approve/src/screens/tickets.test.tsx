// @vitest-environment jsdom
/**
 * The phone's Tickets screen: the shared page over test-kit's fake Authority Server. The phone reads the Authority Server only,
 * so what lives on a computer (what was sent, the result, what was shown, the evidence file, "new since your last visit") is
 * absent and one line stands in its place.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { appWorld } from '../lib/app-world';
import { TicketsPage } from './TicketsPage';
import { TICKET_TEXTS } from '@suveren/approval-card/pages-host/tickets/tickets-host';

vi.hoisted(() => {
  const m = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, String(v)); }, removeItem: (k: string) => { m.delete(k); }, clear: () => m.clear(), key: (i: number) => [...m.keys()][i] ?? null, get length() { return m.size; } } });
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => cleanup());
vi.setConfig({ testTimeout: 30_000 });

const NOW = Math.floor(Date.now() / 1000);
const receipt = (id: string, over: Record<string, unknown> = {}) => ({
  id, groupId: 'g', userId: 'u', attestationHash: 'h', authorizationId: 'authz-1', profileId: 'sales@0.4', path: 'sales', action: 'crm__create_quote',
  executionContext: {}, cumulativeState: { daily: { amount: 0, count: 1 }, monthly: { amount: 0, count: 1 } }, timestamp: NOW - 60, signature: 'sig', ...over,
});
const REFUSED = {
  id: 'prop-refused', profileId: 'sales@0.4', tool: 'crm__create_quote', status: 'refused', createdAt: NOW - 120, expiresAt: NOW + 100,
  refusal: { code: 'BOUND_EXCEEDED', message: 'x', at: NOW - 30 },
};

async function world(o: { tickets?: unknown[]; next?: string | null; ticketsRefused?: boolean; refused?: unknown[] } = {}) {
  const w = await appWorld();
  const call = w.as.call.bind(w.as);
  const seen: string[] = [];
  w.as.call = async (m, p, opts) => {
    const path = p.split('?')[0];
    seen.push(`${m} ${p}`);
    if (m === 'GET' && path === '/api/tickets/mine') {
      if (o.ticketsRefused) return { status: 403, body: { approved: false, errors: [{ code: 'DEVICE_KIND_NOT_ALLOWED' }] } };
      return { status: 200, body: { tickets: o.tickets ?? [], nextBefore: o.next ?? null } };
    }
    if (m === 'GET' && path === '/api/profiles') return { status: 200, body: { profiles: [{ id: 'sales@0.4', name: 'Sales desk', version: '0.4', description: '' }] } };
    if (m === 'GET' && path === '/api/mandates/mine') return { status: 200, body: { mandates: [{ authorization_id: 'authz-1', title: 'Quotes for Anna' }] } };
    if (m === 'GET' && path === '/api/proposals' && p.includes('status=all')) return { status: 200, body: { proposals: p.includes('domain=owner') ? (o.refused ?? [REFUSED]) : [] } };
    return call(m, p, opts);
  };
  return { w, seen };
}

describe('the phone Tickets screen', () => {
  it('renders the tickets from the Authority Server: area not in the checked catalog gets the neutral label, mandate title, day group, a refused action, no evidence button', async () => {
    const { seen } = await world({ tickets: [receipt('t-approved', { proposalId: 'p1' }), receipt('t-auto', { timestamp: NOW - 90 })] });
    render(<TicketsPage />);
    await waitFor(() => expect(screen.getAllByTestId('ticket-card')).toHaveLength(2), { timeout: 8000 });
    await waitFor(() => expect(screen.getAllByText(/Other area/).length).toBeGreaterThan(0), { timeout: 8000 });
    // neither the catalog's name nor one derived from the ticket's own id
    expect(screen.queryByText('Sales')).toBeNull();
    expect(screen.queryByText(/Sales desk/)).toBeNull();
    expect(screen.getAllByTestId('ticket-day').length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.getByTestId('no-ticket-row')).toBeTruthy(), { timeout: 8000 });
    expect(screen.queryByText('Download evidence')).toBeNull();
    expect(screen.queryByTestId('tickets-new-count')).toBeNull();
    // nothing but the Authority Server was asked
    expect(seen.every(s => s.includes('/api/'))).toBe(true);
  });

  it('the filter tabs count and filter: Approved shows the ticket that was approved only', async () => {
    await world({ tickets: [receipt('t-approved', { proposalId: 'p1' }), receipt('t-auto')] });
    render(<TicketsPage />);
    await waitFor(() => expect(screen.getAllByTestId('ticket-card')).toHaveLength(2), { timeout: 8000 });
    fireEvent.click(screen.getByTestId('tickets-filter-approved'));
    await waitFor(() => expect(screen.getAllByTestId('ticket-card')).toHaveLength(1));
    fireEvent.click(screen.getByTestId('tickets-filter-automatic'));
    await waitFor(() => expect(screen.getAllByTestId('ticket-card')).toHaveLength(1));
    expect(screen.queryByTestId('no-ticket-row')).toBeNull();
  });

  it('item 10: a request closed before anyone approved it is never listed under Approved; under All it is marked Closed', async () => {
    const closed = (id: string, refusal: Record<string, unknown>) => ({ ...REFUSED, id, refusal: { message: 'x', at: NOW - 20, ...refusal } });
    await world({
      tickets: [receipt('t-approved', { proposalId: 'p1' })],
      refused: [
        REFUSED, // approved, then refused at the ticket step: stays under Approved
        closed('prop-too-few', { code: 'APPROVAL_IMPOSSIBLE', field: 'pending_approvers' }),
        { ...closed('prop-revoked', { code: 'MANDATE_REVOKED' }), pendingDomains: ['owner'], committedBy: {} }, // mandate ended while it waited
        // An APPROVED request the team's switch-off closed: same code, but the owner domain had committed: stays under Approved.
        { ...closed('prop-switched-off', { code: 'MANDATE_REVOKED', message: 'The team switched this area off.' }), pendingDomains: ['owner'], committedBy: { owner: { userId: 'u', at: NOW - 50 } } },
        closed('prop-ticket-impossible', { code: 'APPROVAL_IMPOSSIBLE', field: 'amount_max' }), // ticket step: it was approved
      ],
    });
    render(<TicketsPage />);
    const ids = () => screen.queryAllByTestId('no-ticket-row').map(r => r.getAttribute('data-proposal-id')).sort();
    await waitFor(() => expect(ids()).toEqual(['prop-refused', 'prop-revoked', 'prop-switched-off', 'prop-ticket-impossible', 'prop-too-few']), { timeout: 8000 });
    const pill = (id: string) => screen.getAllByTestId('no-ticket-row').find(r => r.getAttribute('data-proposal-id') === id)!.querySelector('.no-ticket-pill')!.textContent;
    expect(pill('prop-too-few')).toBe('Closed');
    expect(pill('prop-revoked')).toBe('Closed');
    expect(pill('prop-refused')).toBe('No ticket');
    expect(pill('prop-ticket-impossible')).toBe('No ticket');
    expect(pill('prop-switched-off')).toBe('No ticket');
    fireEvent.click(screen.getByTestId('tickets-filter-approved'));
    await waitFor(() => expect(ids()).toEqual(['prop-refused', 'prop-switched-off', 'prop-ticket-impossible']));
  });

  it('search narrows the list', async () => {
    await world({ tickets: [receipt('t-aaaa1111'), receipt('t-bbbb2222', { action: 'crm__delete_quote' })] });
    render(<TicketsPage />);
    await waitFor(() => expect(screen.getAllByTestId('ticket-card')).toHaveLength(2), { timeout: 8000 });
    fireEvent.change(screen.getByTestId('tickets-search'), { target: { value: 'delete_quote' } });
    await waitFor(() => expect(screen.getAllByTestId('ticket-card')).toHaveLength(1));
  });

  it('an opened ticket shows the one line instead of what was sent, the result and what was shown, and no "Complete ticket"', async () => {
    await world({ tickets: [receipt('t-approved', { proposalId: 'p1' })] });
    render(<TicketsPage />);
    await waitFor(() => expect(screen.getAllByTestId('ticket-card')).toHaveLength(1), { timeout: 8000 });
    // the only ticket opens by itself
    await waitFor(() => expect(screen.getByTestId('ticket-details-on-computer').textContent).toBe(TICKET_TEXTS.detailsOnComputer));
    expect(TICKET_TEXTS.detailsOnComputer).toBe('The details are on the computer that did this.');
    expect(screen.queryByTestId('ticket-what-was-done')).toBeNull();
    expect(screen.queryByTestId('au10-shown')).toBeNull();
    expect(screen.queryByText('Complete ticket')).toBeNull();
    // the phone checks no ticket signature: it does not say the details were read from a signed ticket
    expect(screen.queryByText(/Read from the signed ticket/)).toBeNull();
    // the mandate name is the Authority Server's
    expect(screen.getAllByText(/Quotes for Anna/).length).toBeGreaterThan(0);
  });

  it('"Load older" asks for the next window with the cursor', async () => {
    const { seen } = await world({ tickets: [receipt('t1')], next: '2026-11-01' });
    render(<TicketsPage />);
    await waitFor(() => expect(screen.getByText('Load older')).toBeTruthy(), { timeout: 8000 });
    fireEvent.click(screen.getByText('Load older'));
    await waitFor(() => expect(seen.some(s => s.includes('before=2026-11-01'))).toBe(true));
  });

  it('a refused read says so; it never shows an empty list as if there were no tickets', async () => {
    await world({ ticketsRefused: true });
    render(<TicketsPage />);
    await waitFor(() => expect(screen.getByText(/Couldn.t load tickets/)).toBeTruthy(), { timeout: 8000 });
  });
});
