// @vitest-environment jsdom
/**
 * The give page's approvers row and bottom note in a team (independent review of the text round, 2027-01-01): every sentence
 * about caps must be true. Nobody can approve above a cap when the team set only hard caps, too few other approvers, or none:
 * the page says the action is refused (the Authority Server answers APPROVAL_IMPOSSIBLE) and never "must approve first"; with
 * caps of both kinds it names each cap by what happens above it.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DAY = 86400;
const PROFILE_ID = 'github.com/humanagencyprotocol/hap-profiles/example@0.3';
const PROFILE = {
  id: PROFILE_ID, name: 'Example', version: '0.3',
  commitment_modes: ['review', 'automatic'],
  boundsSchema: {
    keyOrder: ['profile', 'amount_max', 'daily_total'],
    fields: {
      profile: { type: 'string', required: true },
      amount_max: { type: 'number', displayName: 'Amount', unit: 'EUR' },
      daily_total: { type: 'number', displayName: 'Daily total', unit: 'EUR' },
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
vi.mock('../components/StepIndicator', () => ({ StepIndicator: () => null }));

const { AgentReviewPage } = await import('./AgentReviewPage');

async function open(bounds: Record<string, unknown>) {
  sessionStorage.setItem('agentAuth', JSON.stringify({ profileId: PROFILE_ID, groupId: 'g-team', groupName: 'Office', domain: 'owner', isPersonal: false }));
  sessionStorage.setItem('agentGate', JSON.stringify({ bounds: { profile: PROFILE_ID, ...bounds }, context: {}, gateContent: { intent: 'Do the example work.' }, ttlConfig: PROFILE.ttl }));
  render(<MemoryRouter><AgentReviewPage /></MemoryRouter>);
  await screen.findByPlaceholderText('Custom');
  // the team config is read after the profile; wait until the approvers row has left "Loading…"
  await vi.waitFor(() => expect(document.body.textContent).not.toContain('Loading…'));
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
    // the note under the button is shown too (it was hidden while the team named no approver)
    const note = screen.getByTestId('give-bottom-note');
    expect(note.textContent).toContain(REFUSED);
    expect(note.style.display).toBe('block');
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
});
