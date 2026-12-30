// @vitest-environment jsdom
/**
 * C4 (owner 2026-12-30): "Remove from this computer" on the On-hold card of a mandate the gateway keeps but does not use. Through the
 * real hook and the real card's button; the gateway's client is a stand-in. UI reflects the gateway: the card goes only after the
 * gateway confirmed AND the held-back list was read again; a refusal leaves the card as the gateway lists it.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const KEPT = { authorizationId: 'authz_kept', mandateId: 'authz_kept', code: 'mandate_unknown_at_server', profileName: 'Records', ownerIsYou: true, ownerName: null, adminName: null, workspace: 'personal', title: null, removable: true };
const gw = vi.hoisted(() => ({
  held: [] as unknown[],
  removeCalls: [] as string[],
  answer: null as null | ((v: { ok: true } | { ok: false; code: string }) => void),
  heldReads: 0,
}));
vi.mock('../lib/sp-client', () => ({
  spClient: {
    getHeldBack: async () => { gw.heldReads++; return gw.held; },
    removeKeptMandate: (id: string) => { gw.removeCalls.push(id); return new Promise(r => { gw.answer = r; }); },
    resyncGates: async () => {},
  },
}));
vi.mock('../lib/device-client', () => ({ deviceClient: { status: async () => ({ ok: true, status: 200, data: { setUp: true } }) } }));
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ group: { name: 'Personal', isPersonal: true }, groupId: 'g-personal', domain: 'owner', deviceKeysSwitch: true, access: 'password' }),
}));

const { useGatewayMandateActions } = await import('./MandatesGatewayActions');
const CTX = { items: [], markEnded: () => {}, reloadMine: () => {}, reloadTeam: () => {}, gateOf: () => undefined };
function Host() {
  const actions = useGatewayMandateActions(CTX as never);
  return <>{actions.nodes}</>;
}

beforeEach(() => { gw.held = [KEPT]; gw.removeCalls = []; gw.answer = null; gw.heldReads = 0; });
afterEach(() => cleanup());

describe('C4: Remove from this computer', () => {
  it('the card stays until the gateway confirmed and the list was read again', async () => {
    render(<MemoryRouter><Host /></MemoryRouter>);
    const button = await screen.findByRole('button', { name: 'Remove from this computer' });
    fireEvent.click(button);
    expect(gw.removeCalls).toEqual(['authz_kept']);
    // waiting for the gateway: the card is still there, its button waits
    expect(screen.getByRole('button', { name: 'Remove from this computer' })).toHaveProperty('disabled', true);
    const reads = gw.heldReads;
    gw.held = [];
    gw.answer!({ ok: true });
    await waitFor(() => expect(screen.queryByTestId('held-card')).toBeNull());
    expect(gw.heldReads).toBe(reads + 1);
  });

  it('refused by the gateway: the list is read again and the card stays as the gateway lists it', async () => {
    render(<MemoryRouter><Host /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from this computer' }));
    const reads = gw.heldReads;
    gw.answer!({ ok: false, code: 'not_kept' });
    await waitFor(() => expect(gw.heldReads).toBe(reads + 1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove from this computer' })).toHaveProperty('disabled', false));
    expect(screen.getByTestId('held-card')).toBeTruthy();
  });
});

describe('C4: a failed re-read after removing', () => {
  it('keeps the cards as the gateway last listed them (review L4)', async () => {
    render(<MemoryRouter><Host /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from this computer' }));
    const reads = gw.heldReads;
    gw.held = null as never;   // the gateway cannot say now
    gw.answer!({ ok: false, code: 'offline' });
    await waitFor(() => expect(gw.heldReads).toBe(reads + 1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove from this computer' })).toHaveProperty('disabled', false));
    expect(screen.getByTestId('held-card')).toBeTruthy();
  });
});
