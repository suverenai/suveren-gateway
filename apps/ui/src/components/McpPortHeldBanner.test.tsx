// @vitest-environment jsdom
/**
 * Re-check R1 F3 (review M1, M3; text round addendum 2, item R1a B): another program holds the port the AI connects to.
 * The banner follows only /health's `mcpPortHeld`, shows the approved text with the port from that answer, and is on the
 * sign-in and unlock screens too (signing in cannot finish while the port is held), not only behind the page session.
 *
 * MCP_PORT_HELD_HEALTH_FILE: a /health answer of the shipped gateway with the port held, written by
 * scripts/mcp-port-held-smoke.mjs (bundle-smoke CI step); the banner is then rendered from that real answer.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AuthContext, type AuthContextValue } from '../contexts/AuthContext';
import { McpPortHeldBanner, MCP_PORT_HELD_BANNER } from './McpPortHeldBanner';
import { UnlockScreen } from './device/UnlockScreen';
import { LoginPage } from '../pages/LoginPage';

vi.mock('./TopNav', () => ({ TopNav: () => <nav data-stub="top-nav" /> }));
vi.mock('./UpdateBanner', () => ({ UpdateBanner: () => null }));
vi.mock('./SimulationBanner', () => ({ SimulationBanner: () => null }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function health(body: unknown) {
  const f = vi.fn(async () => ({ ok: true, status: 200, json: async () => body }));
  vi.stubGlobal('fetch', f);
  return f;
}

const R1A_B_3430 = 'Your AI cannot reach the gateway: another program on this computer uses its port (3430). Close that program, or ask IT to give the gateway another port. The gateway then starts the connection by itself within a few minutes.';

const auth = (over: Partial<AuthContextValue> = {}): AuthContextValue => ({
  user: null, access: 'password', deviceKeysSwitch: true, passwordSet: true, pageSessionOpen: false, sessionEnd: null,
  refreshAccess: async () => ({ access: 'password', switchOn: true, passwordSet: true }), openPageSession: () => {}, adoptSessionUser: async () => true, clearSessionEnd: () => {},
  mode: 'personal', group: null, domain: '', groupId: null, activeTeam: null, activeMembership: null, pendingRequest: null,
  isLoading: false, error: '', login: async () => {}, logout: async () => {}, clearError: () => {}, handleSessionLocked: () => {},
  activeGroup: null, activeDomain: '', groups: [], setActiveContext: () => {}, refreshGroups: async () => {},
  ...over,
});

describe('McpPortHeldBanner', () => {
  it('R1a B, verbatim, with the port from /health', async () => {
    health({ status: 'ok', mcpPortHeld: { state: 'other_program', port: 3430 } });
    render(<McpPortHeldBanner />);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(R1A_B_3430));
    expect(MCP_PORT_HELD_BANNER(3430)).toBe(R1A_B_3430);
    expect(R1A_B_3430).not.toMatch(/DRAFT/);
  });

  it('the port is whatever the gateway reports', async () => {
    health({ status: 'ok', mcpPortHeld: { state: 'other_program', port: 7430 } });
    render(<McpPortHeldBanner />);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('uses its port (7430).'));
  });

  it.each([
    ['no field (the port is ours, or an older gateway)', { status: 'ok' }],
    ['another state', { status: 'ok', mcpPortHeld: { state: 'something', port: 3430 } }],
    ['no port number', { status: 'ok', mcpPortHeld: { state: 'other_program' } }],
  ])('%s: nothing', async (_n, body) => {
    health(body);
    render(<McpPortHeldBanner />);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('on the unlock screen, before any page session', async () => {
    health({ status: 'ok', mcpPortHeld: { state: 'other_program', port: 3430 } });
    render(<MemoryRouter><AuthContext.Provider value={auth()}>
      <UnlockScreen state={{ phase: 'form', busy: false, touchBusy: false, touchAvailable: false, passwordOnly: false, ready: true }} onPassword={() => {}} onTouch={() => {}} onRetry={() => {}} />
    </AuthContext.Provider></MemoryRouter>);
    await waitFor(() => expect(screen.getByText(R1A_B_3430)).toBeTruthy());
  });

  it('on the account-key sign-in screen', async () => {
    health({ status: 'ok', mcpPortHeld: { state: 'other_program', port: 3430 } });
    render(<MemoryRouter><AuthContext.Provider value={auth({ access: 'legacy', deviceKeysSwitch: false, passwordSet: false })}>
      <LoginPage />
    </AuthContext.Provider></MemoryRouter>);
    await waitFor(() => expect(screen.getByText(R1A_B_3430)).toBeTruthy());
  });

  const realFile = process.env.MCP_PORT_HELD_HEALTH_FILE;
  it.skipIf(!realFile)('rendered from the shipped gateway\'s real /health answer', async () => {
    const real = JSON.parse(readFileSync(realFile!, 'utf8')) as { mcpPortHeld?: { port?: number } };
    expect(real.mcpPortHeld).toMatchObject({ state: 'other_program' });
    const port = real.mcpPortHeld!.port!;
    expect(Number.isInteger(port)).toBe(true);
    health(real);
    render(<McpPortHeldBanner />);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(MCP_PORT_HELD_BANNER(port)));
    expect(screen.getByRole('alert').textContent).toBe(R1A_B_3430.replace('(3430)', `(${port})`));
  });
});
