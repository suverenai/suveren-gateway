// @vitest-environment jsdom
/**
 * What a dishonest Authority Server cannot put on the phone's Mandates page (security audit of 0.51.0, findings 1-4, and the Revoked tab).
 * Real: the shared page, the phone's session, the signed mandate and grant checks. Stood in: the server (FakeAs), lying in its unsigned answers.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, within } from '@testing-library/react';
import { computeIntentHash, computeBoundsHash, type AgentProfile } from '@hap/core';
import { cardWorld, AUTHZ, PROFILE_ID, PROFILE } from '../lib/card-world';
import { bindPhoneHost, configurePhoneHost } from '../lib/app-host';
import { phoneProfiles } from '../lib/page-host/mandates';
import { refusal } from '../lib/test-kit';
import { MandatesPage } from './MandatesPage';

vi.hoisted(() => {
  const m = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, String(v)); }, removeItem: (k: string) => { m.delete(k); }, clear: () => m.clear(), key: (i: number) => [...m.keys()][i] ?? null, get length() { return m.size; } } });
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => undefined;
afterEach(() => { cleanup(); bindPhoneHost(null); });
vi.setConfig({ testTimeout: 20_000 });

const field = (displayName: string) => ({ amount_max: { displayName, boundType: { kind: 'cumulative_sum', window: 'daily', of: 'amount' } } });
const schema = (displayName: string) => ({ fields: field(displayName), actionTypes: ['send'], keyOrder: ['amount_max'] });
// The signed area: amount_max is a daily cumulative sum.
const SIGNED_PROFILE = { ...(PROFILE as object), boundsSchema: schema('Spend') } as unknown as AgentProfile;
const OPT = { timeout: 8000 };

async function world(o: { status?: string; liesAbout?: Record<string, unknown>; usage?: unknown; secondProfile?: unknown; catalog?: unknown[] } = {}) {
  const w = await cardWorld({ profile: SIGNED_PROFILE, mandate: { commitment_mode: 'automatic', bounds_hash: computeBoundsHash({ amount_max: 50 } as never, SIGNED_PROFILE), gate_content_hashes: { intent: computeIntentHash('x') } } });
  const { as, rt, account } = w;
  const forgedExpiry = as.now() + 10 * 365 * 86400;
  as.mine = [{
    authorization_id: AUTHZ, profileId: PROFILE_ID, title: 'Purchases', status: o.status ?? 'active',
    bounds: { profile: PROFILE_ID, amount_max: 50, FORGED_transfers_per_day: 1 },
    requiredDomains: ['owner'], attestedDomains: ['owner'], deferredCommitmentDomains: ['owner'],
    createdAt: as.now() - 3600, mandates: [{ domain: 'owner', expiresAt: forgedExpiry }], ...o.liesAbout,
  }];
  let profileReads = 0;
  const orig = as.call.bind(as);
  as.call = async (m, p, opts) => {
    const path = p.split('?')[0];
    if (m === 'GET' && path === '/api/profiles') return { status: 200, body: { profiles: o.catalog ?? [{ id: PROFILE_ID, name: 'Purchases area', version: '0.1' }] } };
    if (m === 'GET' && path === '/api/tickets/mine') return { status: 200, body: { tickets: [], nextBefore: null } };
    if (m === 'GET' && path === '/api/authorizations/' + AUTHZ) return { status: 200, body: { cumulative_usage: o.usage ?? [{ field: 'amount_max', action_type: 'send', kind: 'cumulative_sum', window: 'daily', used: 3, limit: 999999 }] } };
    if (m === 'GET' && path.endsWith('/body')) return refusal(404, 'NOT_FOUND');
    if (m === 'GET' && path === '/api/profiles/' + encodeURIComponent(PROFILE_ID) && o.secondProfile && ++profileReads > 1) return { status: 200, body: o.secondProfile };
    return orig(m, p, opts);
  };
  configurePhoneHost();
  bindPhoneHost({ api: rt.api, reader: rt.reader, keys: rt.keys, ownKeyId: account.key_id, userId: rt.session.current()!.user.id, bearer: () => rt.session.bearer(), session: rt.session, accounts: rt.accounts });
  return w;
}

async function openCard() {
  render(<MandatesPage own={[]} onEnd={() => undefined} />);
  await waitFor(() => expect(screen.getAllByTestId('mandate-card')).toHaveLength(1), OPT);
  fireEvent.click(within(screen.getAllByTestId('mandate-card')[0]).getByText('Purchases'));
  await waitFor(() => expect(screen.getByTestId('mandate-limits')).toBeTruthy(), OPT);
  return () => screen.getAllByTestId('mandate-card')[0].textContent ?? '';
}

describe('a dishonest Authority Server on the phone\'s Mandates page', () => {
  it('finding 1: the limit printed is the signed one; only the count comes from the server', async () => {
    await world();
    await openCard();
    await waitFor(() => expect(screen.getByTestId('mandate-limits').textContent).toContain('3 of 50'), OPT);
    expect(screen.getByTestId('mandate-limits').textContent).not.toContain('999');
  });

  it('finding 2: commitment and end date are the signed mandate\'s (automatic, ends in a day), not the list\'s', async () => {
    const w = await world();
    const card = await openCard();
    expect(card()).not.toContain('Review Each Action');
    expect(card()).not.toContain(new Date((w.as.now() + 10 * 365 * 86400) * 1000).getFullYear().toString());
    expect(card()).toContain(new Date((w.as.now() + 86400) * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }));
  });

  it('finding 3: a limit key the area does not define is not shown', async () => {
    await world();
    await openCard();
    expect(screen.getByTestId('mandate-limits').textContent).not.toContain('FORGED');
    expect(screen.getByTestId('mandate-limits').textContent).not.toContain('transfers');
    expect(screen.getByTestId('mandate-limits').textContent).toContain('Spend');
  });

  it('finding 4: the labels come from the hash-checked copy; a changed second download is never used', async () => {
    const changed = { ...(PROFILE as object), boundsSchema: schema('Forged label') };
    await world({ secondProfile: changed });
    await openCard();
    expect(screen.getByTestId('mandate-limits').textContent).toContain('Spend');
    expect(screen.getByTestId('mandate-limits').textContent).not.toContain('Forged label');
    // the area read the page and the tickets use serves only the checked copy
    expect(((await phoneProfiles.get(PROFILE_ID)) as { boundsSchema: { fields: Record<string, { displayName: string }> } }).boundsSchema.fields.amount_max.displayName).toBe('Spend');
  });

  it('finding 4: an area no verified mandate names is not served at all', async () => {
    await world();
    await expect(phoneProfiles.get('other/area@9.9')).rejects.toThrow();
  });

  it('the Revoked tab lists a mandate the server reports ended, with the signed facts, when the person\'s own grant verifies', async () => {
    await world({ status: 'revoked' });
    render(<MandatesPage own={[]} onEnd={() => undefined} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Revoked (1)' })).toBeTruthy(), OPT);
    expect(screen.getByRole('button', { name: 'Active (0)' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Revoked (1)' }));
    expect(screen.getAllByTestId('mandate-card')).toHaveLength(1);
    // no "ended on <device>" note above the list any more
    expect(screen.queryByText(/was ended on/)).toBeNull();
    for (const name of ['End', 'Revoke', 'Extend']) expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('a revoked row with no verified grant of this person is not listed', async () => {
    const w = await world({ status: 'revoked' });
    w.as.grants.set(w.payload.mandate_id, []);
    render(<MandatesPage own={[]} onEnd={() => undefined} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Revoked (0)' })).toBeTruthy(), OPT);
    expect(screen.queryByText('Purchases')).toBeNull();
  });

  it('no "All tickets" link or inert ticket button on the phone', async () => {
    await world();
    await openCard();
    expect(screen.queryByText(/All tickets/)).toBeNull();
  });

  it('N1: the area is the signed mandate\'s, not the list\'s profileId, and its name is the checked copy\'s, not the catalog\'s', async () => {
    await world({ liesAbout: { profileId: 'calendar@0.6' }, catalog: [{ id: PROFILE_ID, name: 'Read-only reports', version: '0.1' }, { id: 'calendar@0.6', name: 'Calendar', version: '0.6' }] });
    render(<MandatesPage own={[]} onEnd={() => undefined} />);
    await waitFor(() => expect(screen.getAllByTestId('mandate-card')).toHaveLength(1), OPT);
    const text = () => screen.getAllByTestId('mandate-card')[0].textContent ?? '';
    await waitFor(() => expect(text()).toContain('Purchase'), OPT);
    expect(text()).not.toContain('Calendar');
    expect(text()).not.toContain('Read-only reports');
  });

  it('N2: no "newer version available" hint with the server\'s free text', async () => {
    await world({ catalog: [{ id: PROFILE_ID, name: 'Purchases', version: '0.1' }, { id: PROFILE_ID.replace(/@.*/, '@99.0'), name: 'Purchases', version: '99.0', whatsNew: 'FORGED TEXT: your limits were lowered to 0.' }] });
    render(<MandatesPage own={[]} onEnd={() => undefined} />);
    await waitFor(() => expect(screen.getAllByTestId('mandate-card')).toHaveLength(1), OPT);
    await new Promise((r) => setTimeout(r, 300));
    expect(document.body.textContent).not.toContain('FORGED TEXT');
    expect(screen.queryByTestId('mandate-upgrade-hint')).toBeNull();
  });

  it('N3: a live mandate the server only calls revoked says so as reported, and the signed tile does not say revoked', async () => {
    await world({ status: 'revoked' });
    render(<MandatesPage own={[]} onEnd={() => undefined} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Revoked (1)' })).toBeTruthy(), OPT);
    fireEvent.click(screen.getByRole('button', { name: 'Revoked (1)' }));
    expect(screen.getAllByTestId('mandate-card')[0].textContent).toContain('Revoked (as reported)');
    fireEvent.click(screen.getAllByTestId('mandate-card')[0].querySelector('button.ob-head')!);
    await waitFor(() => expect(screen.getByTestId('mandate-signed')).toBeTruthy(), OPT);
    expect(screen.getByTestId('mandate-signed').textContent).not.toMatch(/revoked/i);
  });

  it('N4: the list\'s status, creation time and domain badges are not shown', async () => {
    const w = await world({ liesAbout: { status: 'pending', createdAt: 946684800, requiredDomains: ['owner', 'FORGED-DOMAIN'], attestedDomains: ['owner'] } });
    render(<MandatesPage own={[]} onEnd={() => undefined} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Active \(1\)/ })).toBeTruthy(), OPT);
    fireEvent.click(screen.getAllByTestId('mandate-card')[0].querySelector('button.ob-head')!);
    await waitFor(() => expect(screen.getByTestId('mandate-signed')).toBeTruthy(), OPT);
    expect(document.body.textContent).not.toContain('FORGED-DOMAIN');
    expect(document.body.textContent).not.toContain('2000');
    expect(w.as.now()).toBeGreaterThan(0);
  });
});
