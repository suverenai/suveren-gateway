// @vitest-environment jsdom
/**
 * DEC-92: the set-up tried to turn on Touch ID and it did not succeed. The page wiring (skipped -> the screen -> navigate), the
 * buttons (Try again, Continue) and the reasons, through the real components over a stand-in gateway client. The screen's own
 * words are the owner-approved sentence; the reasons are the words Settings uses (textForCode).
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { AuthContext, type AuthContextValue } from '../../contexts/AuthContext';
import { T, DRAFT, textForCode, touchScreenReason } from '../../lib/device-texts';

vi.hoisted(() => {
  const m = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, String(v)); }, removeItem: (k: string) => { m.delete(k); }, clear: () => m.clear(), key: (i: number) => [...m.keys()][i] ?? null, get length() { return m.size; } } });
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../TopNav', () => ({ TopNav: () => <nav /> }));
vi.mock('../UpdateBanner', () => ({ UpdateBanner: () => null }));
vi.mock('../SimulationBanner', () => ({ SimulationBanner: () => null }));
vi.mock('../../lib/sp-client', () => ({ spClient: { getApiKey: () => 'the-api-key' } }));
vi.mock('../../lib/start-claim', () => ({ carriedClaim: () => 'CODE-1234', hasOpener: () => false, takeOpener: () => null }));

const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });
const fail = (code: string, extra: { retryAfterSeconds?: number } = {}) => ({ ok: false as const, status: 409, code, extra: {}, ...extra });
const client = vi.hoisted(() => ({
  startStatus: vi.fn(), startOpen: vi.fn(), startConnectStatus: vi.fn(), startPassword: vi.fn(), setPassword: vi.fn(),
  platformCapabilities: vi.fn(), enablePlatform: vi.fn(), platformStatus: vi.fn(),
}));
vi.mock('../../lib/device-client', () => ({ deviceClient: client }));

import { StartPage } from './StartScreens';
import { SetPasswordPage } from './PasswordScreen';
import { TouchNotOnYet } from './TouchNotOnYet';

const PW = 'a long unlock password';
const caps = (over: Record<string, unknown> = {}) => ok({ available: true, unlockEnabled: false, checkKey: false, ...over });
const auth = (): AuthContextValue => ({
  user: { id: 'u1' }, access: 'password', deviceKeysSwitch: true, passwordSet: false, pageSessionOpen: false, sessionEnd: null,
  refreshAccess: async () => ({ access: 'password', switchOn: true, passwordSet: true }), openPageSession: () => {}, adoptSessionUser: async () => true, clearSessionEnd: () => {},
  mode: 'personal', group: null, domain: '', groupId: null, activeTeam: null, activeMembership: null, pendingRequest: null,
  isLoading: false, error: '', login: async () => {}, logout: async () => {}, clearError: () => {}, handleSessionLocked: () => {},
  activeGroup: null, activeDomain: '', groups: [], setActiveContext: () => {}, refreshGroups: async () => {},
} as unknown as AuthContextValue);
function Where() { return <div data-testid="where">{useLocation().pathname}</div>; }
const at = (el: React.ReactElement, path: string) => render(
  <MemoryRouter initialEntries={[path]}><AuthContext.Provider value={auth()}>
    <Routes><Route path="/device-setup" element={<div data-testid="device-setup" />} /><Route path="*" element={<>{el}<Where /></>} /></Routes>
  </AuthContext.Provider></MemoryRouter>);

beforeEach(() => {
  for (const f of Object.values(client)) f.mockReset();
  client.setPassword.mockResolvedValue({ ok: true, status: 200, data: { sessionToken: 't', rekeyPending: false } });
  client.startStatus.mockResolvedValue(ok({ available: true, resume: true }));
  client.startOpen.mockResolvedValue(ok({ startToken: 'tok', resumed: true }));
  client.startConnectStatus.mockResolvedValue(ok({ state: 'ready', account: { name: 'Ann', email: 'a@b.c' } }));
  client.startPassword.mockResolvedValue(ok({ sessionToken: 'sess' }));
});
afterEach(cleanup);

const fillAndSet = async () => {
  fireEvent.change(await screen.findByLabelText(T.passwordLabel), { target: { value: PW } });
  fireEvent.change(screen.getByLabelText(T.passwordAgainLabel), { target: { value: PW } });
  fireEvent.click(screen.getByRole('button', { name: T.passwordButton }));
};
const where = () => screen.getByTestId('where').textContent;

describe('the first-start page: the touch did not turn Touch ID on', () => {
  it('does not move on silently; Try again with the same password goes on when the touch works', async () => {
    client.platformCapabilities.mockResolvedValue(caps());
    client.enablePlatform.mockResolvedValueOnce(fail('cancelled')).mockResolvedValueOnce(ok({ backend: 'x', policy: 'y' }));
    at(<StartPage />, '/start');
    await fillAndSet();
    const msg = await screen.findByTestId('touch-not-on-yet');
    expect(msg.textContent).toBe(`${DRAFT.touchNotOnYet} ${DRAFT.tryAgain} ${DRAFT.touchOnLater}`);
    expect(screen.getByText('You cancelled the touch.')).toBeTruthy();
    expect(screen.queryByTestId('device-setup')).toBeNull();
    expect(client.enablePlatform).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: DRAFT.tryAgain }));
    await waitFor(() => expect(screen.getByTestId('device-setup')).toBeTruthy());
    expect(client.enablePlatform.mock.calls).toEqual([[PW], [PW]]);
  });

  it('a second miss stays on the screen; Continue goes on without it', async () => {
    client.platformCapabilities.mockResolvedValue(caps());
    client.enablePlatform.mockResolvedValue(fail('interaction_required'));
    at(<StartPage />, '/start');
    await fillAndSet();
    await screen.findByTestId('touch-not-on-yet');
    fireEvent.click(screen.getByRole('button', { name: DRAFT.tryAgain }));
    await waitFor(() => expect(client.enablePlatform).toHaveBeenCalledTimes(2));
    await screen.findByTestId('touch-not-on-yet');
    expect(screen.queryByTestId('device-setup')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: T.connectedContinue }));
    await waitFor(() => expect(screen.getByTestId('device-setup')).toBeTruthy());
    expect(client.enablePlatform).toHaveBeenCalledTimes(2);
  });

  it('no Touch ID on this computer, or it is on already: straight on, no screen', async () => {
    for (const c of [caps({ available: false }), caps({ unlockEnabled: true })]) {
      client.platformCapabilities.mockResolvedValue(c);
      at(<StartPage />, '/start');
      await fillAndSet();
      await waitFor(() => expect(screen.getByTestId('device-setup')).toBeTruthy());
      expect(screen.queryByTestId('touch-not-on-yet')).toBeNull();
      expect(client.enablePlatform).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it('a retry whose capabilities call fails stays on the screen with the reason, and offers no Try again for an ended session', async () => {
    client.platformCapabilities.mockResolvedValueOnce(caps()).mockResolvedValueOnce(fail('unauthorized'));
    client.enablePlatform.mockResolvedValue(fail('cancelled'));
    at(<StartPage />, '/start');
    await fillAndSet();
    await screen.findByTestId('touch-not-on-yet');
    fireEvent.click(screen.getByRole('button', { name: DRAFT.tryAgain }));
    await waitFor(() => expect(screen.getByText(T.sessionClosed)).toBeTruthy());
    expect(screen.queryByTestId('device-setup')).toBeNull();
    expect(screen.queryByRole('button', { name: DRAFT.tryAgain })).toBeNull();
    expect(screen.getByRole('button', { name: T.connectedContinue })).toBeTruthy();
  });
});

describe('the account-key set-password page: the same screen', () => {
  it('skipped -> the screen -> Continue goes on', async () => {
    client.platformCapabilities.mockResolvedValue(caps());
    client.enablePlatform.mockResolvedValue(fail('cancelled'));
    at(<SetPasswordPage />, '/set-password');
    await fillAndSet();
    await screen.findByTestId('touch-not-on-yet');
    expect(screen.queryByTestId('device-setup')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: T.connectedContinue }));
    await waitFor(() => expect(screen.getByTestId('device-setup')).toBeTruthy());
  });
});

describe('the reasons', () => {
  it('too many tries: the wait is said, only Continue is offered', () => {
    render(<MemoryRouter><TouchNotOnYet password={PW} reason={{ code: 'too_many_attempts', retryAfterSeconds: 120 }} onContinue={() => {}} /></MemoryRouter>);
    expect(screen.getByText(textForCode('too_many_attempts', { retryAfterSeconds: 120 }))).toBeTruthy();
    expect(screen.queryByRole('button', { name: DRAFT.tryAgain })).toBeNull();
    expect(screen.getByTestId('touch-not-on-yet').textContent).toBe('Touch ID is not on yet. Turn it on later in Settings.');
    expect(screen.getByRole('button', { name: T.connectedContinue })).toBeTruthy();
  });

  it('too many tries: Try again is offered again once the wait has passed', () => {
    vi.useFakeTimers();
    try {
      render(<MemoryRouter><TouchNotOnYet password={PW} reason={{ code: 'too_many_attempts', retryAfterSeconds: 30 }} onContinue={() => {}} /></MemoryRouter>);
      expect(screen.queryByRole('button', { name: DRAFT.tryAgain })).toBeNull();
      act(() => { vi.advanceTimersByTime(29_000); });
      expect(screen.queryByRole('button', { name: DRAFT.tryAgain })).toBeNull();
      act(() => { vi.advanceTimersByTime(2_000); });
      expect(screen.getByRole('button', { name: DRAFT.tryAgain })).toBeTruthy();
      expect(screen.getByTestId('touch-not-on-yet').textContent).toBe(`${DRAFT.touchNotOnYet} ${DRAFT.tryAgain} ${DRAFT.touchOnLater}`);
    } finally { vi.useRealTimers(); }
  });

  it('the approved reason texts, each in its box', () => {
    const cases: Array<[string, string]> = [
      ['cancelled', 'You cancelled the touch.'],
      ['helper_unavailable', 'Touch ID is not available right now.'],
      ['no_biometry', 'Touch ID is not available right now.'],
      ['helper_failed', 'Touch ID could not be turned on right now.'],
      ['wrap_mismatch', 'Touch ID could not be turned on right now.'],
      ['key_invalid', 'Touch ID could not be turned on right now.'],
      ['check_invalid', 'Touch ID could not be turned on right now.'],
      ['not_recognised', 'Touch ID did not recognise you.'],
      ['biometry_locked', 'Touch ID is locked. Unlock your Mac with its password first.'],
      ['hello_not_deterministic', 'Windows Hello does not work for the gateway on this computer.'],
    ];
    for (const [code, text] of cases) {
      expect(touchScreenReason(code), code).toBe(text);
      render(<MemoryRouter><TouchNotOnYet password={PW} reason={{ code }} onContinue={() => {}} /></MemoryRouter>);
      expect(screen.getByText(text), code).toBeTruthy();
      cleanup();
    }
  });

  it('Try again follows the reason: offered for a miss and for a locked sensor, hidden where a retry cannot work', () => {
    for (const [code, offered] of [['not_recognised', true], ['biometry_locked', true], ['interaction_required', true], ['key_invalid', false], ['check_invalid', false], ['hello_not_deterministic', false]] as const) {
      render(<MemoryRouter><TouchNotOnYet password={PW} reason={{ code }} onContinue={() => {}} /></MemoryRouter>);
      expect(screen.queryByRole('button', { name: DRAFT.tryAgain }) !== null, code).toBe(offered);
      cleanup();
    }
  });

  it('any other code keeps the unlock screen\'s text for it', () => {
    for (const code of ['interaction_required', 'busy', 'rekey_pending', 'vault_changed', 'unauthorized', 'something_new']) {
      expect(touchScreenReason(code), code).toBe(textForCode(code, { screen: 'unlock' }));
    }
  });
});
