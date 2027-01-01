// @vitest-environment jsdom
/**
 * The give page's approvers row in a team, without device keys (independent review of the text round, 2027-01-01): every
 * sentence about caps must be true, and said once. Nobody can approve above a cap when the team set only hard caps, too few
 * other approvers, or none: the page says an action above it is refused and never "must approve first"; with caps of both
 * kinds it names each cap by what happens above it. A limit of the mandate above a hard cap: the Authority Server refuses the
 * give itself (0.7 cap_exceeded, 0.8 GROUP_CAP_EXCEEDED), so the page says so and the button is off; at the cap it is on.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DAY = 86400;
const PROFILE_ID = 'github.com/humanagencyprotocol/hap-profiles/example@0.3';
const PROFILE = {
  id: PROFILE_ID, name: 'Example', version: '0.3',
  commitment_modes: ['review', 'automatic'],
  boundsSchema: {
    keyOrder: ['profile', 'amount_max', 'daily_total', 'read_access'],
    fields: {
      profile: { type: 'string', required: true },
      amount_max: { type: 'number', displayName: 'Amount', unit: 'EUR' },
      daily_total: { type: 'number', displayName: 'Daily total', unit: 'EUR' },
      read_access: { type: 'string', displayName: 'Read access', boundType: { kind: 'enum', values: ['unlimited', 'recent', 'none'] } },
    },
  },
  scopeSchema: { keyOrder: [], fields: {} },
  ttl: { default: DAY, max: 30 * DAY },
};

let config: Record<string, unknown> | null = null;

vi.mock('../lib/sp-client', () => ({
  spClient: {
    getIdentityDisclosure: async () => ({ always: false }),
    getProfile: async () => PROFILE,
    getEnrichedAuthorizations: async () => [],
    getTeamProfileConfig: async () => config,
    getGroupById: async () => ({ members: [{ userId: 'u-ben', name: 'Ben', email: 'ben@x.at' }, { userId: 'u1', name: 'Owner', email: 'o@x.at', role: 'admin' }] }),
    listUsers: async () => [],
    signMandate: async () => ({ authorizationId: 'auth-1' }),
  },
  effectiveGrantors: () => 'all',
  MandateSignError: class extends Error {},
}));
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u1', did: 'did:key:u1', name: 'Owner' }, activeMembership: null, activeTeam: null }),
}));
vi.mock('../lib/use-device-chain', () => ({ useDeviceChain: () => false }));
vi.mock('../lib/use-check-modes', () => ({ useCheckModes: () => null }));
vi.mock('../lib/use-sp-url', () => ({ useSpUrl: () => '', teamSettingsHref: () => '', ENABLE_IN_TEAM_SETTINGS: '' }));
vi.mock('../hooks/useSimulationMode', () => ({ useSimulationMode: () => ({ enabled: false, loading: false }) }));
vi.mock('@suveren/approval-card/lib/source-manifests', () => ({ useSourceManifests: () => [] }));
vi.mock('../components/StepIndicator', async (orig) => ({ ...(await orig<typeof import('../components/StepIndicator')>()), StepIndicator: () => null }));

const { AgentReviewPage } = await import('./AgentReviewPage');

async function open(bounds: Record<string, unknown>) {
  sessionStorage.setItem('agentAuth', JSON.stringify({ profileId: PROFILE_ID, groupId: 'g-team', groupName: 'Office', domain: 'owner', isPersonal: false }));
  sessionStorage.setItem('agentGate', JSON.stringify({ bounds: { profile: PROFILE_ID, ...bounds }, context: {}, gateContent: { intent: 'Do the example work.' }, ttlConfig: PROFILE.ttl, templateTitle: 'Example work' }));
  render(<MemoryRouter><AgentReviewPage /></MemoryRouter>);
  await screen.findByPlaceholderText('Custom');
  // the team config is read after the profile; wait until the approvers row has left "Loading…"
  await vi.waitFor(() => expect(document.body.textContent).not.toContain('Loading…'));
  // a duration, so only the caps can keep the button off
  fireEvent.click(screen.getByRole('button', { name: '30 days' }));
  return document.body.textContent ?? '';
}

beforeEach(() => { sessionStorage.clear(); config = null; });
afterEach(() => cleanup());

const REFUSED = 'If an action breaks a cap (100 EUR), it is refused. Nobody can approve it.';

describe('give page in a team: what the caps sentences say', () => {
  it('caps and no approver at all: the refusal is said (row and bottom note), never "must approve"', async () => {
    config = { caps: { amount_max: 100 }, approvers: [], approvals: 1, grantors: 'all' };
    const t = await open({ amount_max: 50 });
    expect(t).toContain(REFUSED);
    expect(t).not.toMatch(/must approve/);
    // said once: in the approvers row, not again under the button
    expect(t.split(REFUSED).length - 1).toBe(1);
    expect(screen.queryByTestId('give-bottom-note')).toBeNull();
  });

  it('only hard caps, with an approver: refused, nobody can approve', async () => {
    config = { caps: { amount_max: 100 }, capKinds: { amount_max: 'hard' }, approvers: ['u-ben'], approvals: 1, grantors: 'all' };
    const t = await open({ amount_max: 50 });
    expect(t).toContain(REFUSED);
    expect(t).not.toMatch(/must approve/);
  });

  it('fewer other approvers than approvals: refused', async () => {
    config = { caps: { amount_max: 100 }, capKinds: { amount_max: 'approval' }, approvers: ['u-ben'], approvals: 2, grantors: 'all' };
    const t = await open({ amount_max: 50 });
    expect(t).toContain(REFUSED);
    expect(t).not.toMatch(/must approve/);
  });

  it('the giver is the only approver: refused', async () => {
    config = { caps: { amount_max: 100 }, capKinds: { amount_max: 'approval' }, approvers: ['u1'], approvals: 1, grantors: 'all' };
    const t = await open({ amount_max: 50 });
    expect(t).toContain(REFUSED);
    expect(t).not.toMatch(/must approve/);
  });

  it('mixed caps: the approval cap names its approver, the hard cap is named as refused', async () => {
    config = { caps: { amount_max: 100, daily_total: 500 }, capKinds: { amount_max: 'approval', daily_total: 'hard' }, approvers: ['u-ben'], approvals: 1, grantors: 'all' };
    const t = await open({ amount_max: 50, daily_total: 200 });
    expect(t).toContain('Ben must approve');
    expect(t).toContain('If an action breaks the other cap (Daily total 500 EUR), it is refused. Nobody can approve it.');
    expect(t).not.toContain('Above Amount 100 EUR, Daily total 500 EUR');
  });

  it('the mandate\'s own limit above a hard cap: said at the limit and above the button, and the button is off', async () => {
    config = { caps: { amount_max: 100 }, capKinds: { amount_max: 'hard' }, approvers: ['u-ben'], approvals: 1, grantors: 'all' };
    await open({ amount_max: 101 });
    const line = 'Amount is 101 EUR, above your team\'s cap of 100 EUR. Nobody can approve more than that cap. Lower Amount to 100 EUR or less to give this mandate.';
    expect(screen.getByTestId('limit-above-hard-cap').textContent).toBe(line);
    expect(screen.getByTestId('give-blocked-reason').textContent).toBe(line);
    expect(giveButton().disabled).toBe(true);
  });

  it('at the hard cap exactly: accepted by the server, so nothing is said and the button is on', async () => {
    config = { caps: { amount_max: 100 }, capKinds: { amount_max: 'hard' }, approvers: ['u-ben'], approvals: 1, grantors: 'all' };
    await open({ amount_max: 100 });
    expect(screen.queryByTestId('limit-above-hard-cap')).toBeNull();
    expect(giveButton().disabled).toBe(false);
  });

  it('above a cap an approver can clear: the server signs it (review above the cap), so the give is not blocked', async () => {
    config = { caps: { amount_max: 100 }, capKinds: { amount_max: 'approval' }, approvers: ['u-ben'], approvals: 1, grantors: 'all' };
    await open({ amount_max: 500 });
    expect(screen.queryByTestId('limit-above-hard-cap')).toBeNull();
    expect(giveButton().disabled).toBe(false);
  });

  it('a choice above a choice cap: names the choices that are allowed, never "or less"', async () => {
    config = { caps: { read_access: 'recent' }, approvers: ['u-ben'], approvals: 1, grantors: 'all' };
    await open({ read_access: 'unlimited' });
    const t = screen.getByTestId('limit-above-hard-cap').textContent ?? '';
    expect(t).toMatch(/^Read access is [^.]+\. Your team allows at most [^,]+, and nobody can approve more\. Set Read access to .+ or .+ to give this mandate\.$/);
    expect(t).not.toMatch(/or less/);
    expect(giveButton().disabled).toBe(true);
  });
  it('a choice at the choice cap or below it: allowed', async () => {
    config = { caps: { read_access: 'recent' }, approvers: ['u-ben'], approvals: 1, grantors: 'all' };
    await open({ read_access: 'none' });
    expect(screen.queryByTestId('limit-above-hard-cap')).toBeNull();
    expect(giveButton().disabled).toBe(false);
  });

  it('no approver at all: every cap is hard (as on the server), so a limit above it is blocked', async () => {
    config = { caps: { amount_max: 100 }, approvers: [], approvals: 1, grantors: 'all' };
    await open({ amount_max: 150 });
    expect(screen.getByTestId('limit-above-hard-cap')).toBeTruthy();
    expect(giveButton().disabled).toBe(true);
  });
});

/** The give button (the plain path, no device keys). */
const giveButton = () => screen.getAllByRole('button').find(b => /sign mandate/i.test(b.textContent ?? '')) as HTMLButtonElement;
