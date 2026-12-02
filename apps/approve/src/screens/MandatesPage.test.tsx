// @vitest-environment jsdom
/**
 * The Mandates page on the phone: the gateway's own page, read from the Authority Server alone. Real: the shared page, the phone's
 * session, the signed mandate and grant checks, the sealing. Stood in: the server (FakeAs), with the routes a phone session may NOT
 * call (tickets, authorization usage) answering 403 like the real one.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, within } from '@testing-library/react';
import { computeIntentHash, computeBoundsHash, computeScopeHash, encryptProposalContent, type AgentProfile, type MandatePayload } from '@hap/core';
import { cardWorld, signGrant, AUTHZ, MANDATE_ID, PROFILE_ID, PROFILE } from '../lib/card-world';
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

// The area with the key order hap-core needs to hash its bounds.
const HASHED_PROFILE = { ...(PROFILE as object), boundsSchema: { ...((PROFILE as unknown as { boundsSchema: object }).boundsSchema), keyOrder: ['amount_max'] } } as unknown as AgentProfile;
const AUTHZ3 = 'authz_00000000-0000-4000-8000-000000000003';
// The same area with a scope field, for the scope the phone verifies against the signed `scope_hash`.
const SCOPED_PROFILE = { ...(HASHED_PROFILE as object), scopeSchema: { keyOrder: ['currency'], fields: { currency: { type: 'string' } } } } as unknown as AgentProfile;

interface WorldOpts {
  body?: boolean; signedIntent?: string; signedAmount?: number; unsigned?: boolean;
  /** The scope the owner signed (its hash goes into the mandate); the area then has a scope field. */
  signedScope?: Record<string, string>;
  /** The scope sealed in the body (default: the signed one). */
  sealedScope?: Record<string, unknown>;
  /** The title and any extra members sealed into the body. */
  sealedExtra?: Record<string, unknown>;
  /** The signed mandate names another approver (a team's). */
  team?: boolean;
  /** A second, expired mandate (authz 3) with a verified grant. */
  expiredVerified?: boolean;
}

async function world(o: WorldOpts = {}) {
  const profile = o.signedScope ? SCOPED_PROFILE : HASHED_PROFILE;
  const teamDid = 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK';
  const w = await cardWorld({
    ...(o.team ? { grant: { chainDids: [teamDid] } } : {}),
    profile,
    mandate: { commitment_mode: 'automatic', ...(o.signedScope ? { scope_hash: computeScopeHash(o.signedScope as never, SCOPED_PROFILE) } : {}), bounds_hash: computeBoundsHash({ amount_max: o.signedAmount ?? 50 } as never, profile), gate_content_hashes: { intent: computeIntentHash(o.signedIntent ?? INTENT) },
      ...(o.team ? { commitment_mode: 'review_above_cap', above_cap_caps: { amount_max: 10 }, above_cap_approvers: [teamDid], above_cap_approvals: 1, intent_disclosure_hash: 'sha256:' + 'd'.repeat(64), disclose_fields: [] } : {}) },
  });
  const { as, rt, keys, account } = w;
  // A second mandate of the same person, verified the same way (its own signed mandate and grant on this phone's chain).
  const p2 = { ...w.payload, commitment_mode: 'review', mandate_id: 'mandate-0002', bounds_hash: computeBoundsHash({ amount_max: 10 } as never, profile) };
  if (o.expiredVerified) {
    const p3 = { ...w.payload, mandate_id: 'mandate-0003', issued_at: 999_000_000, expires_at: 1_000_000_000 };
    as.mandates.set(AUTHZ3, { blobs: [await as.mandateBlob(p3)] });
    as.grants.set('mandate-0003', [await signGrant(rt, p3 as unknown as MandatePayload, { authorizationId: AUTHZ3 })]);
  }
  as.mandates.set(AUTHZ2, { blobs: [await as.mandateBlob(p2)] });
  as.grants.set('mandate-0002', [await signGrant(rt, p2 as unknown as MandatePayload, { authorizationId: AUTHZ2 })]);
  const exp = as.now() + 86400;
  as.mine = [
    { authorization_id: AUTHZ, profileId: PROFILE_ID, title: 'Purchases', status: 'active', bounds: { profile: PROFILE_ID, amount_max: 50 }, requiredDomains: ['owner'], attestedDomains: ['owner'], deferredCommitmentDomains: [], createdAt: as.now() - 3600, mandates: [{ domain: 'owner', expiresAt: exp }] },
    { authorization_id: AUTHZ2, profileId: PROFILE_ID, title: 'Reviewed purchases', status: 'active', bounds: { profile: PROFILE_ID, amount_max: 10 }, requiredDomains: ['owner'], attestedDomains: ['owner'], deferredCommitmentDomains: ['owner'], createdAt: as.now() - 7200, mandates: [{ domain: 'owner', expiresAt: exp }] },
    { authorization_id: 'authz_00000000-0000-4000-8000-000000000004', profileId: PROFILE_ID, title: 'Forged', status: 'active', bounds: { profile: PROFILE_ID, amount_max: 999999 }, requiredDomains: ['owner'], attestedDomains: ['owner'], deferredCommitmentDomains: [], createdAt: as.now() - 5, mandates: [{ domain: 'owner', expiresAt: exp }] },
    { authorization_id: AUTHZ3, profileId: PROFILE_ID, title: 'Old', status: 'expired', bounds: { profile: PROFILE_ID, amount_max: 5 }, requiredDomains: ['owner'], attestedDomains: ['owner'], deferredCommitmentDomains: [], createdAt: as.now() - 999999, mandates: [{ domain: 'owner', expiresAt: as.now() - 10 }] },
  ];
  const sealed = o.body === false ? null : await encryptProposalContent({ v: 1, mandate_id: MANDATE_ID, mandate_version: 1, scope: o.sealedScope ?? o.signedScope ?? {}, intent: INTENT, ...(o.sealedExtra ?? {}) }, [{ did: keys.keyId, publicKey: keys.readPub }]);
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
    // the expired row and the row the phone never verified are not listed at all
    expect(screen.getByRole('button', { name: 'Expired (0)' })).toBeTruthy();
    expect(screen.queryByText('Old')).toBeNull();
    expect(screen.queryByText('Forged')).toBeNull();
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
    expect(screen.getAllByTestId('mandate-card')).toHaveLength(2);
  });

  it('an opened mandate shows its intent from the sealed body (checked against the signed hash), the limits, and a line where the computer\'s details would be', async () => {
    await world();
    render(<MandatesPage own={[]} onEnd={noop} />);
    await waitFor(() => expect(screen.getAllByTestId('mandate-card')).toHaveLength(2), OPT);
    fireEvent.click(within(screen.getAllByTestId('mandate-card')[0]).getByText('Purchases'));
    await waitFor(() => expect(screen.getByTestId('mandate-intent').textContent).toBe(INTENT), OPT);
    expect(screen.getByTestId('mandate-limits')).toBeTruthy();
    // the scope could not be checked here (its hash is not the signed one): no Scope line, and never the ticket sentence
    expect(screen.queryByText('Scope')).toBeNull();
    expect(document.body.textContent).not.toContain('The details are on the computer that did this.');
    // and the phone does not know where it applies: no "Applies to" line, no "Personal"
    expect(screen.queryByText('Applies to')).toBeNull();
    expect(screen.queryByText('Personal')).toBeNull();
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

  it('shows a limit only when it matches what was signed; otherwise the line, never the number', async () => {
    const w = await world({ signedAmount: 7 }); // the list says 50 / 10, the owner signed 7 for the first mandate
    render(<MandatesPage own={[]} onEnd={noop} />);
    await waitFor(() => expect(screen.getAllByTestId('mandate-card')).toHaveLength(2), OPT);
    fireEvent.click(within(screen.getAllByTestId('mandate-card')[0]).getByText('Purchases'));
    await waitFor(() => expect(screen.getByTestId('mandate-limits-absent').textContent).toBe('The limits could not be checked on this phone.'), OPT);
    expect(screen.queryByTestId('mandate-limits')).toBeNull();
    expect(w.as.mine.length).toBeGreaterThan(0);
  });

  it('says so when the Authority Server cannot be read, instead of an empty list', async () => {
    const w = await world();
    const orig = w.as.call.bind(w.as);
    w.as.call = async (m, p, o) => (m === 'GET' && p.startsWith('/api/mandates/mine') ? refusal(500, 'X') : orig(m, p, o));
    render(<MandatesPage own={[]} onEnd={noop} />);
    await waitFor(() => expect(screen.getByTestId('mandates-load-failed')).toBeTruthy(), OPT);
  });

  async function openFirst(w: WorldOpts) {
    await world(w);
    render(<MandatesPage own={[]} onEnd={noop} />);
    await waitFor(() => expect(screen.getAllByTestId('mandate-card').length).toBeGreaterThan(0), OPT);
    return w;
  }

  describe('scope, checked against the signed scope_hash', () => {
    it('shows the scope of the sealed body when it hashes to the signed scope_hash under the checked area', async () => {
      await openFirst({ signedScope: { currency: 'EUR' } });
      fireEvent.click(within(screen.getAllByTestId('mandate-card')[0]).getByText('Purchases'));
      await waitFor(() => expect(screen.getByTestId('mandate-scope').textContent).toBe('EUR'), OPT);
    });

    it('shows no Scope line when the sealed scope is not the signed one (a forged value never appears)', async () => {
      await openFirst({ signedScope: { currency: 'EUR' }, sealedScope: { currency: 'USD' } });
      fireEvent.click(within(screen.getAllByTestId('mandate-card')[0]).getByText('Purchases'));
      await waitFor(() => expect(screen.getByTestId('mandate-intent')).toBeTruthy(), OPT);
      expect(screen.queryByText('Scope')).toBeNull();
      expect(document.body.textContent).not.toContain('USD');
      expect(document.body.textContent).not.toContain('The details are on the computer that did this.');
    });

    it('shows no Scope line when the body carries a field the area does not define', async () => {
      await openFirst({ signedScope: { currency: 'EUR' }, sealedScope: { currency: 'EUR', sneaky: 'x' } });
      fireEvent.click(within(screen.getAllByTestId('mandate-card')[0]).getByText('Purchases'));
      await waitFor(() => expect(screen.getByTestId('mandate-intent')).toBeTruthy(), OPT);
      expect(screen.queryByText('Scope')).toBeNull();
      expect(document.body.textContent).not.toContain('sneaky');
    });

    it('shows no Scope line for a mandate without scope fields', async () => {
      await openFirst({});
      fireEvent.click(within(screen.getAllByTestId('mandate-card')[0]).getByText('Purchases'));
      await waitFor(() => expect(screen.getByTestId('mandate-intent')).toBeTruthy(), OPT);
      expect(screen.queryByText('Scope')).toBeNull();
    });

    it('shows no Scope line when there is no body for this phone', async () => {
      await openFirst({ signedScope: { currency: 'EUR' }, body: false });
      fireEvent.click(within(screen.getAllByTestId('mandate-card')[0]).getByText('Purchases'));
      await waitFor(() => expect(screen.getByTestId('mandate-intent-absent')).toBeTruthy(), OPT);
      expect(screen.queryByText('Scope')).toBeNull();
    });
  });

  describe('where a mandate applies', () => {
    it('prints no "Applies to" line, also for a mandate whose signed approvers are another person (team); the team name is never invented', async () => {
      await openFirst({ team: true });
      fireEvent.click(within(screen.getAllByTestId('mandate-card')[0]).getByText('Purchases'));
      await waitFor(() => expect(screen.getByTestId('mandate-intent')).toBeTruthy(), OPT);
      expect(screen.queryByText('Applies to')).toBeNull();
      expect(document.body.textContent).not.toContain('(team)');
    });
  });

  describe('title sealed into the body', () => {
    it('uses the sealed title as the card title when the body has one', async () => {
      await openFirst({ sealedExtra: { title: 'Weekly supplier orders' } });
      expect(screen.getByText('Weekly supplier orders')).toBeTruthy();
      expect(screen.queryByText('Purchases')).toBeNull();
      expect(screen.getByText('Reviewed purchases')).toBeTruthy();
    });

    it('keeps today\'s title for a body without one, and ignores an invalid or overlong title and unknown extra members', async () => {
      await openFirst({ sealedExtra: { title: 'x'.repeat(201), future_member: 1 } });
      expect(screen.getByText('Purchases')).toBeTruthy();
      cleanup();
      await openFirst({ sealedExtra: { title: 42 } });
      expect(screen.getByText('Purchases')).toBeTruthy();
    });
  });

  describe('expired mandates', () => {
    it('lists an expired mandate under Expired when its signed mandate, grant and area verify; the list\'s word alone is not enough', async () => {
      await openFirst({ expiredVerified: true });
      expect(screen.getByRole('button', { name: 'Expired (1)' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Active (2)' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Expired (1)' }));
      await waitFor(() => expect(screen.getByText('Old')).toBeTruthy(), OPT);
    });
  });
});
