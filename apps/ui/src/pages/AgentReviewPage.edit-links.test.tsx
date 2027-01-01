// @vitest-environment jsdom
/**
 * The sign page's "edit in step N" links name the number the person sees in the step circles above them (walkthrough
 * 2027-01-01: they said 3 and 2 while the circles showed 2 and 1), on every way onto the page: from the wizard, a mandate the
 * AI prepared, and a change of a mandate. Each link opens the step it names.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const navigated: string[] = [];
vi.mock('react-router-dom', async (orig) => ({ ...(await orig<typeof import('react-router-dom')>()), useNavigate: () => navigate }));
const navigate = (to: string) => { navigated.push(to); };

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

const { AgentReviewPage } = await import('./AgentReviewPage');

afterEach(() => cleanup());

/** The number in the circle of the step with this label (the circles before the current step show a check mark, so read the label's position). */
function circleNumber(label: string): number {
  const steps = [...document.querySelectorAll('.wizard-steps > li')];
  const i = steps.findIndex(li => li.querySelector('.step-label-text')?.textContent === label);
  expect(i).toBeGreaterThanOrEqual(0);
  return i + 1;
}

const paths: Array<[string, () => void]> = [
  ['from the wizard', () => {}],
  ['a mandate the AI prepared', () => sessionStorage.setItem('agentReplacesProposal', 'prop-1')],
  ['a change of a mandate', () => sessionStorage.setItem('agentEditReplaces', 'authz-old')],
];

describe('the sign page\'s edit links name the steps as the circles number them', () => {
  for (const [name, entry] of paths) {
    it(name, async () => {
      sessionStorage.clear(); config = null;
      entry();
      sessionStorage.setItem('agentAuth', JSON.stringify({ profileId: PROFILE_ID, groupId: 'g-p', groupName: 'Personal', domain: 'owner', isPersonal: true }));
      sessionStorage.setItem('agentGate', JSON.stringify({ bounds: { profile: PROFILE_ID, amount_max: 50 }, context: {}, gateContent: { intent: 'Do the example work.' }, ttlConfig: PROFILE.ttl, templateTitle: 'Example work' }));
      render(<MemoryRouter><AgentReviewPage /></MemoryRouter>);
      const intent = await screen.findByTestId('edit-intent');
      expect(intent.textContent).toBe(`edit in step ${circleNumber('Intent')}`);
      expect(screen.getByTestId('edit-limits').textContent).toBe(`edit in step ${circleNumber('Scope & Limits')}`);
      fireEvent.click(intent);
      expect(navigated.at(-1)).toBe('/mandates/new/intent?step=3');
      fireEvent.click(screen.getByTestId('edit-limits'));
      expect(navigated.at(-1)).toBe('/mandates/new/intent?step=2');
    });
  }
});
