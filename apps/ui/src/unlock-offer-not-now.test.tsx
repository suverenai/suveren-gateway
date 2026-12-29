// @vitest-environment jsdom
/**
 * Text round 2026-12-31, item 5 (decided A, "Not now"): the one-time unlock-password offer after an account-key sign-in is never
 * forced. "Not now" leaves it; the person stays signed in with the account key, and the offer comes back at the next sign-in.
 * Through the real routes (AppRoutes) and the real screen; the other pages are stand-ins.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AuthContext, type AuthContextValue } from './contexts/AuthContext';
import { T } from './lib/device-texts';

vi.hoisted(() => {
  const m = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, String(v)); }, removeItem: (k: string) => { m.delete(k); }, clear: () => m.clear(), key: (i: number) => [...m.keys()][i] ?? null, get length() { return m.size; } } });
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('./components/TopNav', () => ({ TopNav: () => <nav /> }));
vi.mock('./components/UpdateBanner', () => ({ UpdateBanner: () => null }));
vi.mock('./components/SimulationBanner', () => ({ SimulationBanner: () => null }));
vi.mock('./components/AsVersionsBanner', () => ({ AsVersionsBanner: () => null }));
vi.mock('./hooks/useUpdateCheck', () => ({ useUpdateCheck: () => ({ serverRestarted: false, updateAvailable: false, installMethod: 'dev', version: '', latestVersion: null, startFastPolling: () => {}, dismiss: () => {} }) }));
vi.mock('./lib/sp-client', () => ({ spClient: { getApiKey: () => 'the-api-key', hasPageSession: () => false } }));
vi.mock('./components/AppShell', async () => {
  const { Outlet } = await import('react-router-dom');
  return { AppShell: () => <Outlet /> };
});
vi.mock('./pages/OnboardingPage', () => ({ OnboardingPage: () => <div data-testid="onboarding" /> }));
vi.mock('./pages/DashboardPage', () => ({ DashboardPage: () => <div data-testid="dashboard" /> }));
vi.mock('./pages/GateWizardPage', () => ({ GateWizardPage: () => null }));
vi.mock('./pages/AgentReviewPage', () => ({ AgentReviewPage: () => null }));
vi.mock('./pages/IntegrationsPage', () => ({ IntegrationsPage: () => null }));
vi.mock('./pages/GroupsPage', () => ({ GroupsPage: () => null }));
vi.mock('./pages/AuthorizationsPage', () => ({ AuthorizationsPage: () => null }));
vi.mock('./pages/AuditPage', () => ({ AuditPage: () => null }));
vi.mock('./pages/BlockedPage', () => ({ BlockedPage: () => null }));
vi.mock('./pages/SettingsServicesPage', () => ({ SettingsServicesPage: () => null }));
vi.mock('./pages/ProposalReviewPage', () => ({ ProposalReviewPage: () => null }));
vi.mock('./pages/AgentBriefPage', () => ({ AgentBriefPage: () => null }));
vi.mock('./pages/ReportsPage', () => ({ ReportsPage: () => null }));
vi.mock('./contexts/EventSourceContext', () => ({ EventSourceProvider: ({ children }: { children: unknown }) => children, useSSEEvent: () => {} }));

import { AppRoutes } from './App';

const user = { id: 'u-1', name: 'Ann', email: 'ann@test.local', did: '' };
const auth = (over: Partial<AuthContextValue> = {}): AuthContextValue => ({
  user, access: 'legacy', deviceKeysSwitch: true, passwordSet: false, pageSessionOpen: false, sessionEnd: null,
  refreshAccess: async () => ({ access: 'legacy', switchOn: true, passwordSet: false }), openPageSession: () => {}, adoptSessionUser: async () => true, clearSessionEnd: () => {},
  mode: 'personal', group: null, domain: 'owner', groupId: null, activeTeam: null, activeMembership: null, pendingRequest: null,
  isLoading: false, error: '', login: async () => {}, logout: async () => {}, clearError: () => {}, handleSessionLocked: () => {},
  activeGroup: null, activeDomain: '', groups: [], setActiveContext: () => {}, refreshGroups: async () => {},
  ...over,
});
const app = (over: Partial<AuthContextValue>) => (
  <AuthContext.Provider value={auth(over)}><AppRoutes /></AuthContext.Provider>
);

afterEach(() => cleanup());

describe('item 5: "Not now" on the unlock-password offer', () => {
  for (const [name, over, landing] of [
    ['personal', {}, 'dashboard'],
    ['a team without a team yet (onboarding)', { mode: 'team' as const, domain: '' }, 'onboarding'],
  ] as const) {
    it(`${name}: the offer shows, "Not now" leaves it to the ${landing}, and it stays away until the next sign-in`, async () => {
      const view = render(<MemoryRouter initialEntries={['/']}>{app(over)}</MemoryRouter>);
      expect(await screen.findByRole('heading', { name: T.passwordTitle })).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: T.passwordNotNow }));
      expect(await screen.findByTestId(landing)).toBeTruthy();
      expect(screen.queryByRole('heading', { name: T.passwordTitle })).toBeNull();

      // Still signed in with the account key: a re-render with the same sign-in does not bring the offer back.
      // (MemoryRouter keeps its first history on a re-render: the path is where the page went, not set here.)
      view.rerender(<MemoryRouter>{app({ ...over })}</MemoryRouter>);
      expect(screen.queryByRole('heading', { name: T.passwordTitle })).toBeNull();

      // Sign out, sign in again: the offer is back.
      await act(async () => { view.rerender(<MemoryRouter>{app({ ...over, user: null })}</MemoryRouter>); });
      view.rerender(<MemoryRouter>{app(over)}</MemoryRouter>);
      expect(await screen.findByRole('heading', { name: T.passwordTitle })).toBeTruthy();
    });
  }

  it('after "Not now" the password can still be set later: /device-password opens (the link on Settings)', async () => {
    const { declineSetUpOffer, resetSetUpOffer } = await import('./lib/access');
    declineSetUpOffer();
    render(<MemoryRouter initialEntries={['/device-password']}>{app({})}</MemoryRouter>);
    expect(await screen.findByRole('heading', { name: T.passwordTitle })).toBeTruthy();
    resetSetUpOffer();
  });

  it('the button is not there once the password is set (nothing to leave)', async () => {
    const { PasswordScreen } = await import('./components/device/PasswordScreen');
    render(<PasswordScreen busy={false} success={T.passwordSet} onSubmit={() => {}} onNotNow={() => {}} />);
    expect(screen.queryByRole('button', { name: T.passwordNotNow })).toBeNull();
  });
});
