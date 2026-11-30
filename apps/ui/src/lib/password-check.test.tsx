/**
 * A computer WITHOUT Touch ID gives every "grant" by typing the unlock password again (owner decision 2026-11-30). These tests pin: the
 * field appears where `checkWith === 'password'` (and not on a Touch ID computer), the request carries the password, the field is
 * cleared after a try, and a refused password shows its (placeholder) text and keeps the step. Texts here are PLACEHOLDERS: the tests
 * compare against the text maps, never against a wording.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { DeviceClient, type PairingView, type Result } from './device-client';
import { fakeClient, refuse } from './device-test-kit';
import { checkModesOf, canAddCheckKey, takePassword } from './check-modes';
import { PW, textForCode, passwordCheckText } from './device-texts';
import { pairingErrorText } from './pairing-texts';
import { SetupDriver } from './setup-driver';
import { CheckKeyDriver, type CheckKeyDeps } from './check-key-driver';
import { RecoverDriver } from './recover-driver';
import { ResetDriver } from './reset-driver';
import { PairingDriver } from './pairing-driver';
import { spClient, MandateSignError } from './sp-client';
import { giveRefusalText } from './give-error-text';
import { GivePasswordFooter } from '../components/device/GivePasswordFooter';
import { SetupScreen } from '../components/device/SetupScreens';
import { IdentityResetNotice } from '../components/device/IdentityResetBanner';
import { RecoverScreen } from '../components/device/RecoverScreens';
import { AddPhoneScreen, AddComputerScreen } from '../components/device/PairingScreens';
import { AuthContext, type AuthContextValue } from '../contexts/AuthContext';

vi.mock('../components/TopNav', () => ({ TopNav: () => <nav /> }));
vi.mock('../components/UpdateBanner', () => ({ UpdateBanner: () => null }));
vi.mock('../components/SimulationBanner', () => ({ SimulationBanner: () => null }));

const auth = {
  user: null, access: 'password', deviceKeysSwitch: true, passwordSet: true, pageSessionOpen: false, sessionEnd: null,
  refreshAccess: async () => ({ access: 'password', switchOn: true, passwordSet: true }), openPageSession: () => {}, adoptSessionUser: async () => true, clearSessionEnd: () => {},
  mode: 'personal', group: null, domain: '', groupId: null, activeTeam: null, activeMembership: null, pendingRequest: null,
  isLoading: false, error: '', login: async () => {}, logout: async () => {}, clearError: () => {}, handleSessionLocked: () => {},
  activeGroup: null, activeDomain: '', groups: [], setActiveContext: () => {}, refreshGroups: async () => {},
} as unknown as AuthContextValue;
const html = (el: ReactElement): string => renderToStaticMarkup(<MemoryRouter><AuthContext.Provider value={auth}>{el}</AuthContext.Provider></MemoryRouter>);
const noop = () => {};
const body = (c: { init?: RequestInit }) => JSON.parse(c.init!.body as string) as Record<string, unknown>;
const ok = <T,>(data: T): Result<T> => ({ ok: true, data, status: 200 });

describe('how this computer gives a check', () => {
  it('reads the gateway\'s checkWith / newCheckWith; an older gateway reads as Touch ID or none', () => {
    expect(checkModesOf({ unlockEnabled: false, checkKey: false, checkWith: 'password', newCheckWith: 'password' })).toEqual({ checkWith: 'password', newCheckWith: 'password' });
    expect(checkModesOf({ unlockEnabled: true, checkKey: true, available: true })).toEqual({ checkWith: 'touch', newCheckWith: 'touch' });
    expect(checkModesOf({ unlockEnabled: false, checkKey: false })).toEqual({ checkWith: null, newCheckWith: null });
    expect(checkModesOf(null)).toEqual({ checkWith: null, newCheckWith: null });
  });
  it('"add the check key later" is offered for Touch ID as before, and where a password check can be made and none exists', () => {
    expect(canAddCheckKey({ unlockEnabled: false, checkKey: false, available: true })).toBe(true);
    expect(canAddCheckKey({ unlockEnabled: false, checkKey: true, available: true })).toBe(false);
    expect(canAddCheckKey({ unlockEnabled: false, checkKey: false, checkWith: null, newCheckWith: 'password' })).toBe(true);
    expect(canAddCheckKey({ unlockEnabled: false, checkKey: false, checkWith: 'password', newCheckWith: 'password' })).toBe(false);
    expect(canAddCheckKey({ unlockEnabled: false, checkKey: false, checkWith: null, newCheckWith: null })).toBe(false);
    // a Mac whose check key is the password key is never offered "add Touch ID" (the gateway refuses: check_key_present)
    expect(canAddCheckKey({ unlockEnabled: false, checkKey: false, available: true, checkWith: 'password', newCheckWith: 'touch' })).toBe(false);
    expect(canAddCheckKey({ unlockEnabled: false, checkKey: false, available: true, checkWith: 'password', newCheckWith: null })).toBe(false);
    expect(canAddCheckKey({ unlockEnabled: false, checkKey: false, available: true, checkWith: null, newCheckWith: 'touch' })).toBe(true);
  });
  it('the password is taken out of its field: the value is returned and the field cleared at once', () => {
    const clear = vi.fn();
    expect(takePassword('secret-pw', clear)).toBe('secret-pw');
    expect(clear).toHaveBeenCalledTimes(1);
  });
});

describe('the refusal codes of a check by password', () => {
  it('map to the placeholder texts, on any screen that sends a password', () => {
    expect(textForCode('check_password_required')).toBe(PW.required);
    expect(textForCode('wrong_password', { check: 'password' })).toBe(PW.wrong);
    expect(textForCode('too_many_attempts', { check: 'password', retryAfterSeconds: 120 })).toBe(PW.tooMany('2 minutes'));
    expect(passwordCheckText('wrong_password')).toBe(PW.wrong);
    expect(pairingErrorText('wrong_password')).toBe(PW.wrong);
    expect(pairingErrorText('check_password_required')).toBe(PW.required);
    // unchanged where no password was sent
    expect(textForCode('wrong_password')).not.toBe(PW.wrong);
  });
  it('a refused give is told by the code (grantCode on the mandate routes), not the HTTP status', () => {
    expect(giveRefusalText({ code: 'wrong_password', reason: undefined, retryAfterSeconds: undefined })).toBe(PW.wrong);
    expect(giveRefusalText({ code: 'too_many_attempts', reason: undefined, retryAfterSeconds: 60 })).toBe(PW.tooMany('1 minute'));
  });
});

describe('set up this computer', () => {
  const start = { body: { ok: true, setupId: 's1', recoveryCode: 'SV1-AAAA', rootDid: 'did:x', deviceKeyId: 'k', label: 'PC' } };
  it('on a password computer nothing begins on mount; the screen asks for the password first', async () => {
    const { client, calls } = fakeClient({ '/auth/device/status': { body: { setUp: false, setupPending: false, signedIn: false } }, '/auth/device/setup/start': start });
    const d = new SetupDriver({ client, open: noop, passwordCheck: () => true });
    await d.resume();
    expect(calls.map(c => c.path)).toEqual(['/auth/device/status']);
    expect(d.get()).toMatchObject({ step: 'start', needsPassword: true });
    const h = html(<SetupScreen state={d.get()} code={null} onBegin={noop} onConnect={noop} onCancel={noop} onKept={noop} onFinish={noop} onRetrySignIn={noop} onDone={noop} />);
    expect(h).toContain('type="password"');
    expect(h).toContain(PW.setupHint);
  });
  it('the begin request carries checkKey:true and the password; a wrong one keeps the step with its text', async () => {
    const { client, calls } = fakeClient({ '/auth/device/setup/start': [refuse(403, 'wrong_password'), start] });
    const d = new SetupDriver({ client, open: noop, passwordCheck: () => true }, { step: 'start', busy: false, needsPassword: true });
    await d.begin('hunter2-hunter2');
    expect(body(calls[0])).toEqual({ checkKey: true, password: 'hunter2-hunter2' });
    expect(d.get()).toMatchObject({ step: 'start', busy: false, needsPassword: true, error: PW.wrong });
    await d.begin('right-password');
    expect(d.get()).toMatchObject({ step: 'connect', setupId: 's1' });
    expect(JSON.stringify(d.get())).not.toContain('right-password');
  });
  it('no password typed: nothing is sent', async () => {
    const { client, calls } = fakeClient({ '/auth/device/setup/start': start });
    const d = new SetupDriver({ client, open: noop, passwordCheck: () => true }, { step: 'start', busy: false, needsPassword: true });
    await d.begin();
    expect(calls).toEqual([]);
    expect(d.get()).toMatchObject({ error: PW.required });
  });
  it('a Touch ID computer: begins by itself, as before, no password field, no password in the body', async () => {
    const { client, calls } = fakeClient({ '/auth/device/status': { body: { setUp: false, setupPending: false, signedIn: false } }, '/auth/device/setup/start': start });
    const d = new SetupDriver({ client, open: noop, wantCheckKey: () => true, passwordCheck: () => false });
    await d.resume();
    expect(body(calls[1])).toEqual({ checkKey: true });
    const h = html(<SetupScreen state={{ step: 'start', busy: false }} code={null} onBegin={noop} onConnect={noop} onCancel={noop} onKept={noop} onFinish={noop} onRetrySignIn={noop} onDone={noop} />);
    expect(h).not.toContain('type="password"');
  });
});

describe('add the check key later (a password check)', () => {
  const client = (over: Partial<CheckKeyDeps['client']> = {}): CheckKeyDeps['client'] => ({
    checkKeySubmit: vi.fn(async () => ok({ recoveryId: 'r1', pageUrl: 'http://as/x', confirmCode: '123456', expiresAt: 0 })),
    checkKeyStatus: vi.fn(async () => ok({ state: 'authorised' as const })),
    checkKeyFinish: vi.fn(async () => ok({ rootDid: 'did:x', checkKey: true as const })),
    recoverCancel: vi.fn(async () => ok({ cancelled: true })),
    platformCapabilities: vi.fn(async () => ok({ unlockEnabled: false, checkKey: false })),
    enablePlatform: vi.fn(async () => ok({ backend: 'x', policy: 'p' })),
    ...over,
  } as unknown as CheckKeyDeps['client']);
  it('sends the password with the recovery code, then asks for no Touch ID unlock', async () => {
    const c = client();
    const d = new CheckKeyDriver({ client: c, open: noop, passwordCheck: true });
    await d.submit(' CODE ', 'pw-1234567');
    expect(c.checkKeySubmit).toHaveBeenCalledWith('CODE', 'pw-1234567');
    // through the email-link wait the password is not kept anywhere in the driver
    expect(d.get().step).toBe('waiting');
    expect((d as unknown as { password: string | null }).password).toBeNull();
    expect(JSON.stringify(d.get())).not.toContain('pw-1234567');
    await d.poll();
    expect(c.enablePlatform).not.toHaveBeenCalled();
    expect(d.get().step).toBe('done');
  });
  it('a wrong password returns to the form with its text; the password is not kept', async () => {
    const c = client({ checkKeySubmit: vi.fn(async () => ({ ok: false as const, code: 'wrong_password', status: 403, extra: {} })) });
    const d = new CheckKeyDriver({ client: c, open: noop, passwordCheck: true });
    await d.submit('c', 'bad');
    expect(d.get()).toMatchObject({ step: 'form', busy: false, error: PW.wrong });
    expect((d as unknown as { password: string | null }).password).toBeNull();
  });
});

describe('replace the recovery code (a password check)', () => {
  const enter = { kind: 'rotate' as const, step: 'enter' as const, rotateId: 'rot1', busy: false };
  const handoff = { body: { ok: true, recoveryId: 'r', pageUrl: 'http://as/x', confirmCode: '1', expiresAt: 1 } };
  it('the submit carries the password; a wrong one keeps the step', async () => {
    const { client, calls } = fakeClient({ '/auth/device/rotate-root/submit': [refuse(403, 'wrong_password'), handoff] });
    const d = new RecoverDriver({ client, open: noop, passwordCheck: true }, 'rotate');
    (d as unknown as { set: (s: unknown) => void }).set(enter);
    await d.rotateSubmit('old', 'new', 'pw-typed-123');
    expect(body(calls[0])).toMatchObject({ rotateId: 'rot1', oldCode: 'old', newCode: 'new', password: 'pw-typed-123' });
    expect(d.get()).toMatchObject({ step: 'enter', busy: false, error: PW.wrong });
  });
  it('shows the field only for a password check', () => {
    const state = { ...enter } as const;
    const props = { state, onStart: noop, onCancel: noop, onRotateStart: noop, onRotateSubmit: noop, onDone: noop };
    expect(html(<RecoverScreen {...props} passwordCheck />)).toContain('type="password"');
    expect(html(<RecoverScreen {...props} />)).not.toContain('type="password"');
  });
});

describe('cancel a request for a new identity', () => {
  it('carries the password; a refused one keeps the alarm with its text', async () => {
    const { client, calls } = fakeClient({ '/auth/device/identity-reset/cancel': refuse(403, 'wrong_password') });
    const d = new ResetDriver(client);
    (d as unknown as { set: (s: unknown) => void }).set({ pending: { id: 'req1', effectiveAt: 1 }, busy: false, cancelled: false });
    await d.cancel('pw-typed-123');
    expect(body(calls[0])).toEqual({ requestId: 'req1', password: 'pw-typed-123' });
    expect(d.get()).toMatchObject({ pending: { id: 'req1' }, busy: false, error: PW.wrong });
  });
  it('the banner shows the field only on a password computer', () => {
    const state = { pending: { id: 'r', effectiveAt: 100 }, busy: false, cancelled: false };
    expect(html(<IdentityResetNotice state={state} nowSeconds={0} onCancel={noop} passwordCheck />)).toContain('type="password"');
    expect(html(<IdentityResetNotice state={state} nowSeconds={0} onCancel={noop} />)).not.toContain('type="password"');
  });
});

describe('add a phone / add this computer (a password check)', () => {
  const choose: PairingView = { flow: 'admit', step: 'choose', label: 'Phone', kind: 'approve-app', codes: ['111', '222', '333'], rows: [] };
  const review: PairingView = { flow: 'join', step: 'review', identityCode: 'ABC', origin: null, devices: [], admitterLabel: 'Phone', suggestedLabel: 'PC', canGrant: true };
  const refusedAnswer = (code: string) => ({ status: 403, body: { error: code, code, message: 'x' } });
  function plane(route: string, answer: { status: number; body: unknown }) {
    const calls: Array<Record<string, unknown>> = [];
    const client = new DeviceClient(async (path, init) => {
      if (path === route) { calls.push(JSON.parse(init!.body as string)); return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': 'application/json' } }); }
      throw new Error(`unexpected ${path}`);
    });
    return { client, calls };
  }
  it('choose carries the password; a wrong one is an error answer and the step stays', async () => {
    const { client, calls } = plane('/auth/device/pairing/admit/choose', refusedAnswer('wrong_password'));
    const d = new PairingDriver({ client, flow: 'admit' }, { view: choose, busy: false, loading: false });
    await d.choose('222', 'pw-typed-123');
    expect(calls[0]).toEqual({ code: '222', password: 'pw-typed-123' });
    expect(d.get().view).toEqual(choose);
    expect(d.get().error).toBe(PW.wrong);
  });
  it('confirm carries the password; the review stays on a refusal', async () => {
    const { client, calls } = plane('/auth/device/pairing/join/confirm', refusedAnswer('too_many_attempts'));
    const d = new PairingDriver({ client, flow: 'join' }, { view: review, busy: false, loading: false });
    await d.confirm('PC', 'pw-typed-123');
    expect(calls[0]).toEqual({ label: 'PC', password: 'pw-typed-123' });
    expect(d.get().view).toEqual(review);
    expect(d.get().error).toBe(PW.tooMany('10 minutes'));
  });
  it('the fields appear only where the check is a password', () => {
    const phoneProps = { nowSeconds: 0, onStart: noop, onChoose: noop, onCancel: noop, onDone: noop };
    expect(html(<AddPhoneScreen {...phoneProps} state={{ view: choose, busy: false, loading: false }} passwordCheck />)).toContain('type="password"');
    expect(html(<AddPhoneScreen {...phoneProps} state={{ view: choose, busy: false, loading: false }} />)).not.toContain('type="password"');
    const compProps = { nowSeconds: 0, onStart: noop, onConfirm: noop, onCancel: noop, onDone: noop, onRetrySignIn: noop };
    expect(html(<AddComputerScreen {...compProps} state={{ view: review, busy: false, loading: false }} passwordCheck />)).toContain('type="password"');
    expect(html(<AddComputerScreen {...compProps} state={{ view: review, busy: false, loading: false }} />)).not.toContain('type="password"');
  });
});

describe('dashboard passkey', () => {
  it('the approve request carries the password in its body only', async () => {
    const { client, calls } = fakeClient({ '/auth/device/dashboard-passkeys/req%201/approve': { body: { registered: true, credId: 'c', code: '1' } } });
    await client.approveDashboardPasskey('req 1', 'pw-typed-123');
    expect(body(calls[0])).toEqual({ password: 'pw-typed-123' });
    expect(calls[0].path).not.toContain('pw-typed');
    await client.approveDashboardPasskey('req 1');
    expect(body(calls[1])).toEqual({});
  });
});

describe('the give footer', () => {
  it('on a password computer the offer has a password field and no Touch ID wording; the wait is one line', () => {
    const offered = html(<GivePasswordFooter view={{ s: 'offered' }} onGive={noop} onBack={noop} onClose={noop} />);
    expect(offered).toContain('type="password"');
    expect(offered).toContain('autoComplete="current-password"');
    expect(offered).toContain(PW.giveHint);
    expect(offered).toContain(PW.giveButton);
    expect(html(<GivePasswordFooter view={{ s: 'touch' }} onGive={noop} onBack={noop} onClose={noop} />)).toContain(PW.giveBusy);
  });
  it('a refusal (a wrong password) stays in the offer with its words', () => {
    expect(html(<GivePasswordFooter view={{ s: 'offered' }} error={PW.wrong} onGive={noop} onBack={noop} onClose={noop} />)).toContain(PW.wrong);
  });
});

describe('the mandate routes', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; vi.restoreAllMocks(); });
  const answer = (status: number, b: unknown) => vi.fn().mockResolvedValue(new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch;

  it('a change carries the password; its refusal is the grantCode', async () => {
    globalThis.fetch = answer(422, { error: 'mandate_refused', code: 'grant_refused', grantCode: 'wrong_password' });
    const r = await spClient.changeMandate('a1', { mode: 'review' }, {}, undefined, 'pw-typed-123');
    expect(r).toEqual({ ok: false, code: 'wrong_password' });
    const init = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1] as RequestInit;
    expect(JSON.parse(init.body as string).password).toBe('pw-typed-123');
  });
  it('a give carries the password; a too-many refusal keeps the wait', async () => {
    globalThis.fetch = answer(422, { error: 'mandate_refused', code: 'grant_refused', grantCode: 'too_many_attempts', retryAfterSeconds: 300 });
    const err = await spClient.signMandate({ team: 'personal', profile: 'p', limits: {}, scope: {}, intent: 'i', mode: 'review', ttlSeconds: 60, title: 't', discloseIdentity: true, planHash: 'h', password: 'pw-typed-123' }).catch(e => e);
    expect(err).toBeInstanceOf(MandateSignError);
    expect(err).toMatchObject({ code: 'too_many_attempts', retryAfterSeconds: 300 });
    expect(giveRefusalText(err)).toBe(PW.tooMany('5 minutes'));
    const init = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1] as RequestInit;
    expect(JSON.parse(init.body as string)).toMatchObject({ planHash: 'h', password: 'pw-typed-123' });
  });
  it('the team-list calls carry the password in the body', async () => {
    globalThis.fetch = answer(200, { ok: true, version: 3 });
    await spClient.teamChanges.remove('t1', 'did:x', 'pw-typed-123');
    await spClient.memberJoin.anchor('t1', 'pw-typed-123');
    await spClient.adminJoin.add('t1', 'u1', 'pw-typed-123');
    const calls = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.map(c => JSON.parse((c[1] as RequestInit).body as string).password)).toEqual(['pw-typed-123', 'pw-typed-123', 'pw-typed-123']);
    await spClient.memberJoin.anchor('t1');
    expect(JSON.parse(((globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[3][1] as RequestInit).body as string)).toEqual({});
  });
});
