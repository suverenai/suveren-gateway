/**
 * An Apple silicon Mac WITHOUT a Touch ID sensor (owner decision 2026-11-30): the unlock password is an explicit CHOICE. The gateway says
 * `passwordChoice: true`; the page shows the line and the button, sends nothing before the press, and after it continues exactly like a
 * password computer, sending `checkWith: 'password'` with the password.
 */
import { describe, it, expect, vi } from 'vitest';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { Result } from './device-client';
import { fakeClient } from './device-test-kit';
import { checkModesOf, canAddCheckKey, passwordChoiceOf } from './check-modes';
import { PW, textForCode } from './device-texts';
import { SetupDriver } from './setup-driver';
import { CheckKeyDriver, type CheckKeyDeps } from './check-key-driver';
import { SetupScreen } from '../components/device/SetupScreens';
import { CheckKeyScreen } from '../components/device/CheckKeyScreens';
import { AuthContext, type AuthContextValue } from '../contexts/AuthContext';

vi.mock('../components/TopNav', () => ({ TopNav: () => <nav /> }));
vi.mock('../components/UpdateBanner', () => ({ UpdateBanner: () => null }));
vi.mock('../components/SimulationBanner', () => ({ SimulationBanner: () => null }));

const auth = { user: null, access: 'password', pageSessionOpen: false } as unknown as AuthContextValue;
const html = (el: ReactElement): string => renderToStaticMarkup(<MemoryRouter><AuthContext.Provider value={auth}>{el}</AuthContext.Provider></MemoryRouter>);
const noop = () => {};
const body = (c: { init?: RequestInit }) => JSON.parse(c.init!.body as string) as Record<string, unknown>;
const ok = <T,>(data: T): Result<T> => ({ ok: true, data, status: 200 });

const choiceCaps = { unlockEnabled: false, checkKey: false, available: false, checkWith: null, newCheckWith: null, passwordChoice: true } as const;
const noChoiceCaps = { unlockEnabled: false, checkKey: false, available: false, checkWith: null, newCheckWith: null, passwordChoice: false } as const;

describe('the choice is read from the gateway', () => {
  it('passwordChoice is true only where the gateway says so and no check key can be made', () => {
    expect(passwordChoiceOf(choiceCaps)).toBe(true);
    expect(passwordChoiceOf(noChoiceCaps)).toBe(false);
    expect(passwordChoiceOf({ unlockEnabled: false, checkKey: false })).toBe(false);
    expect(passwordChoiceOf(null)).toBe(false);
    expect(passwordChoiceOf({ ...choiceCaps, newCheckWith: 'touch' })).toBe(false);
    expect(checkModesOf(choiceCaps)).toEqual({ checkWith: null, newCheckWith: null, passwordChoice: true });
    expect(checkModesOf(noChoiceCaps)).toEqual({ checkWith: null, newCheckWith: null });
  });
  it('"add the check later" is offered on such a Mac, and not where nothing can be made', () => {
    expect(canAddCheckKey(choiceCaps)).toBe(true);
    expect(canAddCheckKey(noChoiceCaps)).toBe(false);
  });
  it('password_check_not_offered has a text of its own', () => {
    expect(textForCode('password_check_not_offered')).toBe('Touch ID works on this Mac now. Nothing changed. Try again.');
  });
});

describe('set up this computer: the choice', () => {
  const start = { body: { ok: true, setupId: 's1', recoveryCode: 'SV1-AAAA', rootDid: 'did:x', deviceKeyId: 'k', label: 'Mac' } };
  const status = { body: { setUp: false, setupPending: false, signedIn: false } };
  const screen = (state: ReturnType<SetupDriver['get']>, onChoosePassword = noop) =>
    html(<SetupScreen state={state} code={null} onBegin={noop} onChoosePassword={onChoosePassword} onConnect={noop} onCancel={noop} onKept={noop} onFinish={noop} onRetrySignIn={noop} onDone={noop} />);

  it('shows the line and the button, and nothing is sent before the press', async () => {
    const { client, calls } = fakeClient({ '/auth/device/status': status, '/auth/device/setup/start': start });
    const d = new SetupDriver({ client, open: noop, passwordCheck: () => false, passwordChoice: () => true });
    await d.resume();
    expect(calls.map(c => c.path)).toEqual(['/auth/device/status']);
    expect(d.get()).toMatchObject({ step: 'start', offerPasswordChoice: true });
    const h = screen(d.get());
    expect(h).toContain('This Mac has no Touch ID. Use your unlock password instead.');
    expect(h).toContain('Use my unlock password');
    expect(h).not.toContain('type="password"');
    await d.begin('pw-1234567890');   // a stray call before the press sends nothing
    expect(calls.map(c => c.path)).toEqual(['/auth/device/status']);
  });
  it('after the press it is a password computer: the field, then checkWith:password and the password', async () => {
    const { client, calls } = fakeClient({ '/auth/device/status': status, '/auth/device/setup/start': start });
    const d = new SetupDriver({ client, open: noop, passwordCheck: () => false, passwordChoice: () => true });
    await d.resume();
    d.choosePassword();
    expect(calls.map(c => c.path)).toEqual(['/auth/device/status']);
    expect(d.get()).toMatchObject({ step: 'start', needsPassword: true });
    const h = screen(d.get());
    expect(h).toContain('type="password"');
    expect(h).toContain(PW.setupHint);
    expect(h).not.toContain('Use my unlock password');
    await d.begin('pw-1234567890');
    expect(body(calls[1])).toEqual({ checkKey: true, checkWith: 'password', password: 'pw-1234567890' });
    expect(d.get()).toMatchObject({ step: 'connect', setupId: 's1' });
  });
  it('a refusal of the choice (409) keeps the step with its text', async () => {
    const { client } = fakeClient({ '/auth/device/status': status, '/auth/device/setup/start': { status: 409, body: { code: 'password_check_not_offered' } } });
    const d = new SetupDriver({ client, open: noop, passwordCheck: () => false, passwordChoice: () => true });
    await d.resume();
    d.choosePassword();
    await d.begin('pw-1234567890');
    expect(d.get()).toMatchObject({ step: 'start', needsPassword: true, error: 'Touch ID works on this Mac now. Nothing changed. Try again.' });
  });
  it('no choice offered and no check possible: as today (it begins by itself, no flag, no choice shown)', async () => {
    const { client, calls } = fakeClient({ '/auth/device/status': status, '/auth/device/setup/start': start });
    const d = new SetupDriver({ client, open: noop, passwordCheck: () => false, passwordChoice: () => false });
    await d.resume();
    expect(body(calls[1])).toEqual({});
    expect(screen({ step: 'start', busy: false })).not.toContain('Use my unlock password');
  });
});

describe('add the check later: the choice', () => {
  const client = (): CheckKeyDeps['client'] => ({
    checkKeySubmit: vi.fn(async () => ok({ recoveryId: 'r1', pageUrl: 'http://as/x', confirmCode: '123456', expiresAt: 0 })),
    checkKeyStatus: vi.fn(), checkKeyFinish: vi.fn(), recoverCancel: vi.fn(), platformCapabilities: vi.fn(), enablePlatform: vi.fn(),
  } as unknown as CheckKeyDeps['client']);
  const form = { step: 'form' as const, busy: false };
  const screen = (extra: { passwordCheck?: boolean; offerPasswordChoice?: boolean }) =>
    html(<CheckKeyScreen state={form} onSubmit={noop} onCancel={noop} onBack={noop} onDone={noop} {...extra} />);

  it('the choice is shown only with passwordChoice, instead of the form', () => {
    const h = screen({ offerPasswordChoice: true });
    expect(h).toContain('This Mac has no Touch ID. Use your unlock password instead.');
    expect(h).toContain('Use my unlock password');
    expect(h).not.toContain('addcheck-submit');
    expect(screen({})).not.toContain('Use my unlock password');
    // after the press the form of a password computer
    const after = screen({ offerPasswordChoice: true, passwordCheck: true });
    expect(after).toContain('addcheck-submit');
    expect(after).not.toContain('Use my unlock password');
  });
  it('the request carries checkWith:password and the password; without the press nothing was sent', async () => {
    const c = client();
    expect(c.checkKeySubmit).not.toHaveBeenCalled();
    const d = new CheckKeyDriver({ client: c, open: noop, passwordCheck: true, chose: true });
    await d.submit(' CODE ', 'pw-1234567');
    expect(c.checkKeySubmit).toHaveBeenCalledWith('CODE', 'pw-1234567', 'password');
  });
  it('a password computer without a choice sends no checkWith, as before', async () => {
    const c = client();
    const d = new CheckKeyDriver({ client: c, open: noop, passwordCheck: true });
    await d.submit('CODE', 'pw-1234567');
    expect(c.checkKeySubmit).toHaveBeenCalledWith('CODE', 'pw-1234567');
  });
});
