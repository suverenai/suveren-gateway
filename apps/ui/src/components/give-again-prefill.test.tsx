// @vitest-environment jsdom
/**
 * Text round 2026-12-31, item 77 (decided B): "Give again" on a mandate this gateway holds back fills in the old limits and the old
 * title; the mode stays "Review Each Action"; the old duration is carried (cut to the profile's maximum by the give page, #380). A
 * carried limit above what the newest profile version allows is set to its maximum and the cut is reported for the page to show,
 * never silently. Through the real hook and the real On-hold card's button; the gateway's client is a stand-in.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { MandateRow } from '@suveren/approval-card/pages-host/mandates/host';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OLD = 'github.com/humanagencyprotocol/hap-profiles/reporting@0.3';
const NEW = 'github.com/humanagencyprotocol/hap-profiles/reporting@0.4';
const NEW_PROFILE = {
  id: NEW, name: 'Reporting', version: '0.4',
  boundsSchema: {
    keyOrder: ['profile', 'read_max_age_days', 'report_daily_max', 'read_access'],
    fields: {
      profile: { type: 'string', required: true },
      read_max_age_days: { type: 'number', required: true, maximum: 366, displayName: 'Oldest record read' },
      report_daily_max: { type: 'number', required: true, displayName: 'Reports per day' },
      read_access: { type: 'string', required: true, default: 'unlimited', boundType: { kind: 'enum', values: ['unlimited', 'none'] } },
    },
  },
  scopeSchema: { keyOrder: [], fields: {} },
  ttl: { default: 86400, max: 30 * 86400 },
};

vi.mock('../lib/sp-client', () => ({
  spClient: {
    getHeldBack: async () => [{ authorizationId: 'auth-old', mandateId: 'auth-old', code: 'grant_check_required', profileName: 'Reporting', ownerIsYou: true, ownerName: 'Ann', adminName: null, workspace: 'personal', title: null }],
    getGateContent: async () => ({ authorizationId: 'auth-old', path: 'reporting', profileId: OLD, gateContent: { intent: 'Weekly numbers for the board.' }, context: {}, storedAt: '' }),
    listProfiles: async () => [{ id: OLD, name: 'Reporting', version: '0.3' }, { id: NEW, name: 'Reporting', version: '0.4' }],
    getProfile: async () => NEW_PROFILE,
    getTeamProfileConfig: async () => world.teamConfig,
    resyncGates: async () => {},
  },
}));
vi.mock('../lib/device-client', () => ({ deviceClient: { status: async () => ({ ok: true, status: 200, data: { setUp: true } }) } }));
const world = vi.hoisted(() => ({ personal: true, teamConfig: null as unknown }));
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ group: { name: world.personal ? 'Personal' : 'Muster GmbH', isPersonal: world.personal }, groupId: world.personal ? 'g-personal' : 'g-team', domain: 'owner', deviceKeysSwitch: true, access: 'password' }),
}));
const navigate = vi.fn();
vi.mock('react-router-dom', async (orig) => ({ ...(await orig<typeof import('react-router-dom')>()), useNavigate: () => navigate }));

const { useGatewayMandateActions } = await import('./MandatesGatewayActions');

const created = Date.parse('2026-12-01T10:00:00Z');
const row = {
  authorization_id: 'auth-old', profile_id: OLD, title: 'Board numbers (weekly)', created_at: new Date(created).toISOString(),
  earliest_expiry: new Date(created + 14 * 86400_000).toISOString(),
  frame: { profile: OLD, path: 'reporting', read_max_age_days: 400, report_daily_max: 3, read_access: 'all' },
  deferred_commitment_domains: [], attested_domains: ['owner'],
} as unknown as MandateRow;

// One context object for every render, as the page's own state gives (a new `items` array each render would re-read the held list for ever).
const CTX = { items: [row], markEnded: () => {}, reloadMine: () => {}, reloadTeam: () => {}, gateOf: () => undefined };
function Host() {
  const actions = useGatewayMandateActions(CTX);
  return <>{actions.nodes}</>;
}

beforeEach(() => { sessionStorage.clear(); navigate.mockReset(); world.personal = true; world.teamConfig = null; });
afterEach(() => cleanup());

describe('item 77: Give again fills in the old mandate', () => {
  it('old limits (fitted to the newest version, each cut reported), the old title, review mode, the old duration', async () => {
    render(<MemoryRouter><Host /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Give again' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/mandates/new/intent'));

    const auth = JSON.parse(sessionStorage.getItem('agentAuth')!);
    const gate = JSON.parse(sessionStorage.getItem('agentGate')!);
    expect(auth.profileId).toBe(NEW);
    expect(gate.bounds).toEqual({ read_max_age_days: 366, report_daily_max: 3, read_access: 'none' });
    expect(gate.boundsCut).toEqual([
      { field: 'read_max_age_days', from: 400, to: 366, why: 'maximum' },
      // never widened: a value no longer offered becomes the strictest one (values are permissive-first)
      { field: 'read_access', from: 'all', to: 'none', why: 'not_offered' },
    ]);
    expect(gate.templateTitle).toBe('Board numbers (weekly)');
    expect(gate.templateMode).toBe('review');
    expect(gate.templateTtl).toBe(14 * 86400);
    expect(gate.gateContent.intent).toBe('Weekly numbers for the board.');
    expect(sessionStorage.getItem('agentEditReplaces')).toBe('auth-old');
  });
});

describe('item 77 in a team: the team\'s hard limit cuts out loud too', () => {
  it('a carried limit above the team\'s hard cap is set to it and reported', async () => {
    world.personal = false;
    world.teamConfig = { approvers: [], caps: { report_daily_max: 2 }, capKinds: {} };
    render(<MemoryRouter><Host /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Give again' }));
    await waitFor(() => expect(navigate).toHaveBeenCalled());
    const gate = JSON.parse(sessionStorage.getItem('agentGate')!);
    expect(gate.bounds.report_daily_max).toBe(2);
    expect(gate.boundsCut).toContainEqual({ field: 'report_daily_max', from: 3, to: 2, why: 'team_cap' });
  });
});

describe('fitBoundsToProfile (generic, from the schema)', () => {
  it('keeps allowed values; cuts above `maximum`; an enum value no longer offered goes to the strictest value, never a wider one', async () => {
    const { fitBoundsToProfile } = await import('@suveren/approval-card/lib/profile-upgrade');
    const schema = { fields: { a: { type: 'number', maximum: 10 }, b: { type: 'number' }, c: { boundType: { kind: 'enum', values: ['x', 'y'] } } } };
    expect(fitBoundsToProfile({ a: 10, b: 99999, c: 'y' }, schema)).toEqual({ bounds: { a: 10, b: 99999, c: 'y' }, cuts: [] });
    expect(fitBoundsToProfile({ a: '12', b: '7', c: 'z', other: 1 }, schema)).toEqual({
      bounds: { a: 10, b: 7, c: 'y', other: 1 },
      cuts: [{ field: 'a', from: '12', to: 10, why: 'maximum' }, { field: 'c', from: 'z', to: 'y', why: 'not_offered' }],
    });
  });

  it('the notice describes only cuts that still hold, and only limits the page shows', async () => {
    const { boundsCutLines } = await import('./BoundsCutNotice');
    const cuts = [{ field: 'a', from: 400, to: 366, why: 'maximum' as const }, { field: 'b', from: 9, to: 5, why: 'team_cap' as const }];
    const profile = { boundsSchema: { keyOrder: [], fields: { a: { type: 'number', displayName: 'Oldest record read' }, b: { type: 'number', displayName: 'Reports per day' } } } } as never;
    expect(boundsCutLines(cuts, profile)).toHaveLength(2);
    expect(boundsCutLines(cuts, profile, { a: 100, b: 5 })).toEqual(['Reports per day: the old mandate had 9, but your team allows at most 5. It is set to 5.']);
    expect(boundsCutLines(cuts, profile, { a: 366, b: 5 }, new Set(['a']))).toHaveLength(1);
  });
});
