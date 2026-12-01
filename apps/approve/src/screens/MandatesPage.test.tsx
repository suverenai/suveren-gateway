// @vitest-environment jsdom
/**
 * The Mandates page on the phone: the gateway's own page, read from the Authority Server alone. Real: the shared page, the phone's
 * session, the signed mandate and grant checks, the sealing. Stood in: the server (FakeAs), with the routes a phone session may NOT
 * call (tickets, authorization usage) answering 403 like the real one.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, within } from '@testing-library/react';
import { computeIntentHash, encryptProposalContent } from '@hap/core';
import { cardWorld, AUTHZ, MANDATE_ID, PROFILE_ID } from '../lib/card-world';
import { bindPhoneHost, configurePhoneHost } from '../lib/app-host';
import { refusal } from '../lib/test-kit';
import { MandatesPage } from './MandatesPage';
import type { OwnMandate } from '../lib/mandate-end';

vi.hoisted(() => {
  const m = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, String(v)); }, removeItem: (k: string) => { m.delete(k); }, clear: () => m.clear(), key: (i: number) => [...m.keys()][i] ?? null, get length() { return m.size; } } });
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom has no layout: the page scrolls an opened card into view.
Element.prototype.scrollIntoView = () => undefined;
afterEach(() => { cleanup(); bindPhoneHost(null); });
vi.setConfig({ testTimeout: 20_000 });

const INTENT = 'Why: purchases wait two days.';
const AUTHZ2 = 'authz_00000000-0000-4000-8000-000000000002';

async function world(o: { body?: boolean; signedIntent?: string } = {}) {
  const w = await cardWorld({ mandate: { gate_content_hashes: { intent: computeIntentHash(o.signedIntent ?? INTENT) } } });
  const { as, rt, keys, account } = w;
  const exp = as.now() + 86400;
  as.mine = [
    { authorization_id: AUTHZ, profileId: PROFILE_ID, title: 'Purchases', status: 'active', bounds: { profile: PROFILE_ID, amount_max: 50 }, requiredDomains: ['owner'], attestedDomains: ['owner'], deferredCommitmentDomains: [], createdAt: as.now() - 3600, mandates: [{ domain: 'owner', expiresAt: exp }] },
    { authorization_id: AUTHZ2, profileId: PROFILE_ID, title: 'Reviewed purchases', status: 'active', bounds: { profile: PROFILE_ID, amount_max: 10 }, requiredDomains: ['owner'], attestedDomains: ['owner'], deferredCommitmentDomains: ['owner'], createdAt: as.now() - 7200, mandates: [{ domain: 'owner', expiresAt: exp }] },
    { authorization_id: 'authz_00000000-0000-4000-8000-000000000003', profileId: PROFILE_ID, title: 'Old', status: 'expired', bounds: { profile: PROFILE_ID, amount_max: 5 }, requiredDomains: ['owner'], attestedDomains: ['owner'], deferredCommitmentDomains: [], createdAt: as.now() - 999999, mandates: [{ domain: 'owner', expiresAt: as.now() - 10 }] },
  ];
  const sealed = o.body === false ? null : await encryptProposalContent({ v: 1, mandate_id: MANDATE_ID, mandate_version: 1, scope: {}, intent: INTENT }, [{ did: keys.keyId, publicKey: keys.readPub }]);
  const orig = as.call.bind(as);
  as.call = async (m, p, opts) => {
    const path = p.split('?')[0];
    if (m === 'GET' && path === '/api/profiles') return { status: 200, body: { profiles: [{ id: PROFILE_ID, name: 'Purchases area', version: '0.1' }] } };
    if (m === 'GET' && (path === '/api/tickets/mine' || path.startsWith('/api/authorizations/'))) return refusal(403, 'DEVICE_KIND_NOT_ALLOWED');
    if (m === 'GET' && path === `/api/mandates/${MANDATE_ID}/body`) {
      return { status: 200, body: { bodies: sealed ? [{ mandate_id: MANDATE_ID, mandate_version: 1, ciphertext: sealed.content.ciphertext, device_key: sealed.content.encrypted_keys[keys.keyId], granted: true }] : [] } };
    }
    return orig(m, p, opts);
  };
  configurePhoneHost();
  bindPhoneHost({ api: rt.api, reader: rt.reader, keys: rt.keys, ownKeyId: account.key_id, userId: rt.session.current()!.user.id, bearer: () => rt.session.bearer(), session: rt.session, accounts: rt.accounts });
  return w;
}
const OPT = { timeout: 8000 };
const noop = () => undefined;

describe('the Mandates page on the phone', () => {
  it('shows the gateway\'s page from the Authority Server\'s list: tabs with counts, area group, cards, and no computer-only actions', async () => {
    await world();
    render(<MandatesPage own={[]} onEnd={noop} />);
    await waitFor(() => expect(screen.getAllByTestId('mandate-card')).toHaveLength(2), OPT);
    expect(screen.getByText('Mandates', { selector: 'h1' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Active (2)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Expired (1)' })).toBeTruthy();
    // archive is the computer's own flag; the new-mandate button opens the computer's wizard
    expect(screen.queryByRole('button', { name: /Archived/ })).toBeNull();
    expect(screen.queryByText('+ New mandate')).toBeNull();
    expect(screen.getAllByTestId('mandate-area')).toHaveLength(1);
  });

  it('the Automatic / Review filter and the status tabs work', async () => {
    await world();
    render(<MandatesPage own={[]} onEnd={noop} />);
    await waitFor(() => expect(screen.getAllByTestId('mandate-card')).toHaveLength(2), OPT);
    fireEvent.click(screen.getByTestId('mode-filter-review'));
    expect(screen.getAllByTestId('mandate-card')).toHaveLength(1);
    expect(screen.getByText('Reviewed purchases')).toBeTruthy();
    fireEvent.click(screen.getByTestId('mode-filter-review'));
    fireEvent.click(screen.getByRole('button', { name: 'Expired (1)' }));
    expect(screen.getAllByTestId('mandate-card')).toHaveLength(1);
    expect(screen.getByText('Old')).toBeTruthy();
  });

  it('an opened mandate shows its intent from the sealed body (checked against the signed hash), the limits, and a line where the computer\'s details would be', async () => {
    await world();
    render(<MandatesPage own={[]} onEnd={noop} />);
    await waitFor(() => expect(screen.getAllByTestId('mandate-card')).toHaveLength(2), OPT);
    fireEvent.click(within(screen.getAllByTestId('mandate-card')[0]).getByText('Purchases'));
    await waitFor(() => expect(screen.getByTestId('mandate-intent').textContent).toBe(INTENT), OPT);
    expect(screen.getByTestId('mandate-limits')).toBeTruthy();
    expect(screen.getByTestId('mandate-scope-absent').textContent).toBe('The details are on the computer that did this.');
    // tickets are read from the tickets route a phone session may not call: a line, not a guess
    await waitFor(() => expect(screen.getByTestId('mandate-tickets-absent')).toBeTruthy(), OPT);
    // no Edit / Extend / Copy / Archive / Revoke (this mandate is not one the phone verified for End)
    for (const name of ['Edit', 'Extend', 'Copy', 'Archive', 'Revoke', 'End']) expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('shows nothing and says so when the body does not match what was signed', async () => {
    await world({ signedIntent: 'A different intent was signed.' });
    render(<MandatesPage own={[]} onEnd={noop} />);
    await waitFor(() => expect(screen.getAllByTestId('mandate-card')).toHaveLength(2), OPT);
    fireEvent.click(within(screen.getAllByTestId('mandate-card')[0]).getByText('Purchases'));
    await waitFor(() => expect(screen.getByTestId('mandate-intent-absent')).toBeTruthy(), OPT);
    expect(screen.queryByTestId('mandate-intent')).toBeNull();
    expect(document.body.textContent).not.toContain(INTENT);
  });

  it('shows the same plain line when there is no body (a mandate given before device keys)', async () => {
    await world({ body: false });
    render(<MandatesPage own={[]} onEnd={noop} />);
    await waitFor(() => expect(screen.getAllByTestId('mandate-card')).toHaveLength(2), OPT);
    fireEvent.click(within(screen.getAllByTestId('mandate-card')[0]).getByText('Purchases'));
    await waitFor(() => expect(screen.getByTestId('mandate-intent-absent')).toBeTruthy(), OPT);
  });

  it('End is offered only on a mandate the phone verified, and hands it to the app\'s End screen', async () => {
    await world();
    const m: OwnMandate = { authorizationId: AUTHZ, mandateId: MANDATE_ID, version: 1, title: 'Purchases', expiresAt: 2_000_000_000, mode: 'automatic', fields: {}, givenOn: null, givenAt: null };
    const onEnd = vi.fn();
    render(<MandatesPage own={[m]} onEnd={onEnd} />);
    await waitFor(() => expect(screen.getAllByTestId('mandate-card')).toHaveLength(2), OPT);
    fireEvent.click(within(screen.getAllByTestId('mandate-card')[0]).getByText('Purchases'));
    await waitFor(() => expect(screen.getAllByTestId('mandate-open').length).toBe(1), OPT);
    await waitFor(() => expect(screen.getByRole('button', { name: 'End' })).toBeTruthy(), OPT);
    fireEvent.click(screen.getByRole('button', { name: 'End' }));
    expect(onEnd).toHaveBeenCalledWith(m);
    // the other mandate is not in the phone's verified list: no End there
    fireEvent.click(within(screen.getAllByTestId('mandate-card')[1]).getByText('Reviewed purchases'));
    await waitFor(() => expect(screen.getByText('Reviewed purchases')).toBeTruthy(), OPT);
    await waitFor(() => expect(screen.getAllByTestId('mandate-open')).toHaveLength(1), OPT);
    expect(screen.getByTestId('mandate-open').textContent).toContain('Valid');
    expect(screen.queryByRole('button', { name: 'End' })).toBeNull();
  });

  it('says so when the Authority Server cannot be read, instead of an empty list', async () => {
    const w = await world();
    const orig = w.as.call.bind(w.as);
    w.as.call = async (m, p, o) => (m === 'GET' && p.startsWith('/api/mandates/mine') ? refusal(500, 'X') : orig(m, p, o));
    render(<MandatesPage own={[]} onEnd={noop} />);
    await waitFor(() => expect(screen.getByTestId('mandates-load-failed')).toBeTruthy(), OPT);
  });
});
