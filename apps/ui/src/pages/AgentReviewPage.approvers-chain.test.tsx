// @vitest-environment jsdom
/**
 * The same as AgentReviewPage.approvers.test.tsx, on a gateway WITH device keys: the page hands the caps to GiveApprovers (the
 * approvers list with confirmations). The give page's approvers row in a team (independent review of the text round, 2027-01-01): every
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
vi.mock('../lib/use-device-chain', () => ({ useDeviceChain: () => true }));
// The give driver (lib/use-give.ts) with a plan as the control plane prepares it: the approvers it names. The page's own wiring
// from here to GiveApprovers is what this file tests.
let planApprovers: Array<{ userId: string; did: string; identityCode: string; isYou: boolean; confirmed: boolean }> = [];
vi.mock('../lib/use-give', () => ({
  closeReplacedProposal: async () => {},
  useGive: () => ({
    prepared: { planHash: 'h', profileId: PROFILE_ID, profileName: 'Example', profileHash: 'p', mode: 'automatic', ttlSeconds: 86400, expiresAt: 0, bounds: [], scope: [], intent: '', team: { approvers: planApprovers, approvals: 1, caps: [] }, blocked: null },
    signedSeconds: 86400, locked: false, prepareError: '', recheck: () => {}, touchView: { s: 'offered' }, phoneGive: { s: 'offered' },
    phoneOffered: false, givenId: null, error: '', blockedNames: [], give: async () => {}, giveOnPhone: async () => {}, resetPhone: () => {}, stopPhone: () => {},
  }),
}));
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
  await screen.findByTestId('give-approvers');
  return screen.getByTestId('give-approvers').textContent ?? '';
}

const ben = { userId: 'u-ben', did: 'did:key:ben', identityCode: 'X', isYou: false, confirmed: true };
const me = { userId: 'u1', did: 'did:key:u1', identityCode: 'Y', isYou: true, confirmed: true };
beforeEach(() => { sessionStorage.clear(); config = null; planApprovers = [ben, me]; });
afterEach(() => cleanup());

describe('give page with device keys: the page wires the caps into GiveApprovers truly', () => {
  it('an approval cap: the header names it and its approver; the giver\'s note is there', async () => {
    config = { caps: { amount_max: 100 }, capKinds: { amount_max: 'approval' }, approvers: ['u-ben', 'u1'], approvals: 1, grantors: 'all' };
    const t = await open({ amount_max: 50 });
    expect(t).toContain('Above 100 EUR, 1 of these people must approve first:');
    expect(t).toContain('Ben');
    expect(t).toContain('Someone else must approve');
  });
  it('only hard caps: the refusal, no "must approve first", no "You" note', async () => {
    config = { caps: { amount_max: 100 }, capKinds: { amount_max: 'hard' }, approvers: ['u-ben', 'u1'], approvals: 1, grantors: 'all' };
    const t = await open({ amount_max: 50 });
    expect(t).toContain('If an action breaks a cap (100 EUR), it is refused. Nobody can approve it.');
    expect(t).not.toMatch(/must approve/);
    expect(document.body.textContent!.split('If an action breaks a cap (100 EUR)').length - 1).toBe(1);
  });
  it('the giver the only approver: the refusal, no list', async () => {
    config = { caps: { amount_max: 100 }, capKinds: { amount_max: 'approval' }, approvers: ['u1'], approvals: 1, grantors: 'all' };
    planApprovers = [me];
    const t = await open({ amount_max: 50 });
    expect(t).toContain('it is refused. Nobody can approve it.');
    expect(t).not.toMatch(/must approve/);
    expect(screen.getByTestId('give-approvers').querySelector('ul')).toBeNull();
  });
  it('mixed caps: the approval cap first, then "the other cap" after it', async () => {
    config = { caps: { amount_max: 100, daily_total: 500 }, capKinds: { amount_max: 'approval', daily_total: 'hard' }, approvers: ['u-ben', 'u1'], approvals: 1, grantors: 'all' };
    const t = await open({ amount_max: 50, daily_total: 200 });
    const header = t.indexOf('Above 100 EUR, 1 of these people must approve first:');
    const other = t.indexOf('If an action breaks the other cap (Daily total 500 EUR), it is refused. Nobody can approve it.');
    expect(header).toBeGreaterThanOrEqual(0);
    expect(other).toBeGreaterThan(header);
  });
  it('no caps and the giver the only approver: one true sentence, no empty list', async () => {
    config = { caps: {}, approvers: ['u1'], approvals: 1, grantors: 'all' };
    planApprovers = [me];
    const t = await open({});
    expect(t).toBe('Your team set no caps, so no action needs anyone else\'s approval.');
    expect(screen.getByTestId('give-approvers').querySelector('ul')).toBeNull();
  });
});
