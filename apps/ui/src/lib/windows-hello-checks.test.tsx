/**
 * Windows Hello for the remaining typed-password checks (owner decision "Option 1", 2026-11-30): adding a phone or a computer, approving a
 * dashboard passkey, replacing the master code, cancelling a request for a new identity, confirming a change to a connector login.
 * Where the gateway says Windows Hello may stand in (`presenceForPassword`), the request body is `{ withPlatform: true }` and carries no
 * password; a typed password still goes as `{ password }`; where it is not offered nothing changes and no switch is drawn.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { resetHelperPlatform } from '@suveren/approval-card/lib/platform-words';
import { PW } from './device-texts';
import { checkModesOf } from './check-modes';
import { WITH_HELLO } from './check-secret';
import { fakeClient, refuse } from './device-test-kit';
import { PairingDriver } from './pairing-driver';
import { RecoverDriver } from './recover-driver';
import { ResetDriver } from './reset-driver';
import { ConfirmDriver } from './confirm-driver';
import { AddPhoneScreen } from '../components/device/PairingScreens';
import { RecoverScreen } from '../components/device/RecoverScreens';
import { IdentityResetNotice } from '../components/device/IdentityResetBanner';
import { ConfirmChange } from '../components/device/ConfirmChange';
import type { PairingUiState } from './pairing-driver';

// The screens import the top bar, which touches localStorage and the network; the screens are what is under test.
vi.mock('../components/TopNav', () => ({ TopNav: () => <nav data-stub="top-nav" /> }));
vi.mock('../components/UpdateBanner', () => ({ UpdateBanner: () => null }));
vi.mock('../components/SimulationBanner', () => ({ SimulationBanner: () => null }));

afterEach(() => { resetHelperPlatform(); vi.restoreAllMocks(); });
const noop = () => {};
const body = (calls: Array<{ path: string; init?: RequestInit }>, suffix: string) => JSON.parse(calls.find(c => c.path.endsWith(suffix))!.init!.body as string) as Record<string, unknown>;

// What the gateway says: Windows with unlock by Windows Hello on, a Mac without Touch ID, a Windows computer with it off.
const windowsHello = checkModesOf({ unlockEnabled: true, checkKey: false, checkWith: 'password', newCheckWith: 'password', presenceForPassword: true } as never);
const plainPassword = checkModesOf({ unlockEnabled: false, checkKey: false, checkWith: 'password', newCheckWith: 'password' } as never);
const touch = checkModesOf({ unlockEnabled: true, checkKey: true, checkWith: 'touch', newCheckWith: 'touch' } as never);
const hello = (offered: boolean, useHello = true) => ({ offered, hello: offered && useHello, switchTo: noop });

describe('the gateway decides whether Windows Hello is offered', () => {
  it('only checkWith password with presenceForPassword', () => {
    expect(windowsHello.presenceForPassword).toBe(true);
    expect(plainPassword.presenceForPassword).toBeUndefined();
    expect(touch.presenceForPassword).toBeUndefined();
  });
});

describe('request bodies: Windows Hello is withPlatform and no password; a typed password is only the password', () => {
  const view = { flow: 'admit', step: 'checking' };
  it('add a phone (admit/choose)', async () => {
    for (const [secret, want] of [[WITH_HELLO, { code: '12', withPlatform: true }], ['pw', { code: '12', password: 'pw' }], [undefined, { code: '12' }]] as const) {
      const { client, calls } = fakeClient({ '/auth/device/pairing/admit/choose': { body: { view } } });
      await new PairingDriver({ client, flow: 'admit' }).choose('12', secret);
      expect(body(calls, 'admit/choose')).toEqual(want);
    }
  });
  it('add this computer (join/confirm)', async () => {
    for (const [secret, want] of [[WITH_HELLO, { label: 'L', withPlatform: true }], ['pw', { label: 'L', password: 'pw' }], [undefined, { label: 'L' }]] as const) {
      const { client, calls } = fakeClient({ '/auth/device/pairing/join/confirm': { body: { view: { flow: 'join', step: 'working', doing: 'send' } } } });
      await new PairingDriver({ client, flow: 'join' }).confirm('L', secret);
      expect(body(calls, 'join/confirm')).toEqual(want);
    }
  });
  it('approve a dashboard passkey', async () => {
    for (const [secret, want] of [[WITH_HELLO, { withPlatform: true }], ['pw', { password: 'pw' }], [undefined, {}]] as const) {
      const { client, calls } = fakeClient({ '/auth/device/dashboard-passkeys/r1/approve': { body: { registered: true, credId: 'c', code: '1' } } });
      await client.approveDashboardPasskey('r1', secret);
      expect(body(calls, 'r1/approve')).toEqual(want);
    }
  });
  it('replace the master code (rotate-root/submit)', async () => {
    for (const [secret, want] of [[WITH_HELLO, { withPlatform: true }], ['pw', { password: 'pw' }]] as const) {
      const { client, calls } = fakeClient({
        '/auth/device/rotate-root/start': { body: { rotateId: 'n1', recoveryCode: 'N', expiresAt: 1 } },
        '/auth/device/rotate-root/submit': refuse(400, 'new_code_mismatch'),
      });
      const d = new RecoverDriver({ client, passwordCheck: true, open: vi.fn() }, 'rotate');
      await d.rotateStart(); d.toggleWritten(true); d.writtenDown();
      await d.rotateSubmit('o', 'n', secret);
      expect(body(calls, 'rotate-root/submit')).toEqual({ rotateId: 'n1', oldCode: 'o', newCode: 'n', ...want });
    }
  });
  it('cancel a request for a new identity', async () => {
    for (const [secret, want] of [[WITH_HELLO, { requestId: 'r', withPlatform: true }], ['pw', { requestId: 'r', password: 'pw' }], [undefined, { requestId: 'r' }]] as const) {
      const { client, calls } = fakeClient({
        '/auth/device/status': { body: { setUp: true, setupPending: false, signedIn: true, pendingIdentityReset: { id: 'r', effectiveAt: 9 } } },
        '/auth/device/identity-reset/cancel': { body: { cancelled: true, requestId: 'r' } },
      });
      const d = new ResetDriver(client);
      await d.refresh();
      await d.cancel(secret);
      expect(body(calls, 'identity-reset/cancel')).toEqual(want);
      expect(d.get().cancelled).toBe(true);
    }
  });
  it('confirm a change to a login: Windows Hello goes to /auth/confirm/check with withPlatform, the password to /auth/confirm', async () => {
    const routes = {
      '/auth/platform/capabilities': { body: { unlockEnabled: true, checkKey: false, checkWith: 'password', presenceForPassword: true } },
      '/auth/confirm/request': { body: { request: { request_id: 'q1', kind: 'replace', name: 'Gmail', change_hash: 'h', expires_at: 9 } } },
      '/auth/confirm/phone': refuse(409, 'no_phone'),
      '/auth/confirm/check': { body: { confirmation: 'q1' } },
      '/auth/confirm': { body: { confirmation: 'q1' } },
    };
    let f = fakeClient(routes);
    const settle = vi.fn();
    let d = new ConfirmDriver({ client: f.client, ask: { kind: 'replace', name: 'Gmail', change: {} }, settle });
    await d.begin();
    await d.withHello();
    const check = f.calls.find(c => c.path === '/auth/confirm/check')!;
    expect(JSON.parse(check.init!.body as string)).toEqual({ request_id: 'q1', withPlatform: true });
    expect(f.calls.some(c => c.path === '/auth/confirm')).toBe(false);
    expect(settle).toHaveBeenCalledWith('q1');

    f = fakeClient(routes);
    d = new ConfirmDriver({ client: f.client, ask: { kind: 'replace', name: 'Gmail', change: {} }, settle: vi.fn() });
    await d.begin();
    await d.withPassword('pw');
    expect(JSON.parse(f.calls.find(c => c.path === '/auth/confirm')!.init!.body as string)).toEqual({ request_id: 'q1', password: 'pw' });
    expect(f.calls.some(c => c.path === '/auth/confirm/check')).toBe(false);
  });
});

describe('the screens: Windows Hello first, the password behind the switch; nothing new where it is not offered', () => {
  const choose: PairingUiState = {
    view: { flow: 'admit', step: 'choose', label: 'Phone', kind: 'approve-app', codes: ['11', '22', '33'], rows: [] }, busy: false, loading: false,
  };
  const phone = (h: ReturnType<typeof hello> | undefined, passwordCheck = true) =>
    renderToStaticMarkup(<AddPhoneScreen state={choose} nowSeconds={0} onStart={noop} onChoose={noop} onCancel={noop} onDone={noop} passwordCheck={passwordCheck} hello={h} />);

  it('add a phone', () => {
    const on = phone(hello(true));
    expect(on).not.toContain('type="password"');
    expect(on).toContain(PW.helloUsePassword);
    expect(on).toContain(PW.helloHint);
    const back = phone(hello(true, false));
    expect(back).toContain('type="password"');
    expect(back).toContain(PW.helloUseHello);
    const mac = phone(hello(false));
    expect(mac).toContain('type="password"');
    expect(mac).not.toContain(PW.helloUsePassword); expect(mac).not.toContain(PW.helloUseHello);
    const noCheck = phone(undefined, false);
    expect(noCheck).not.toContain('type="password"'); expect(noCheck).not.toContain(PW.helloUsePassword);
  });

  const rotate = (h: ReturnType<typeof hello> | undefined) =>
    renderToStaticMarkup(<RecoverScreen state={{ kind: 'rotate', step: 'enter', rotateId: 'n', busy: false }} onStart={noop} onCancel={noop} onRotateStart={noop} onRotateSubmit={noop} onDone={noop} passwordCheck hello={h} />);
  it('replace the master code', () => {
    expect(rotate(hello(true))).not.toContain('id="rotate-password"');
    expect(rotate(hello(true))).toContain(PW.helloUsePassword);
    expect(rotate(hello(true, false))).toContain('id="rotate-password"');
    expect(rotate(hello(true, false))).toContain(PW.helloUseHello);
    const mac = rotate(hello(false));
    expect(mac).toContain('id="rotate-password"'); expect(mac).not.toContain(PW.helloUseHello); expect(mac).not.toContain(PW.helloUsePassword);
  });

  const reset = (modes: typeof windowsHello | undefined, passwordCheck = true) =>
    renderToStaticMarkup(<IdentityResetNotice state={{ pending: { id: 'r', effectiveAt: 9999 }, busy: false, cancelled: false }} nowSeconds={0} onCancel={noop} passwordCheck={passwordCheck} modes={modes} />);
  it('cancel a request for a new identity', () => {
    const on = reset(windowsHello);
    expect(on).not.toContain('type="password"'); expect(on).toContain(PW.helloUsePassword);
    const pw = reset(plainPassword);
    expect(pw).toContain('type="password"'); expect(pw).not.toContain(PW.helloUsePassword); expect(pw).not.toContain(PW.helloUseHello);
    expect(reset(touch, false)).not.toContain('type="password"');
  });

  const confirm = (modes: typeof windowsHello | undefined) =>
    renderToStaticMarkup(<ConfirmChange state={{ phase: 'asking', kind: 'replace', name: 'Gmail', mode: 'password' }} onPassword={noop} onTouch={noop} onHello={noop} modes={modes} onCancel={noop} />);
  it('confirm a change to a login', () => {
    const on = confirm(windowsHello);
    expect(on).not.toContain('type="password"');
    expect(on).toContain(PW.helloButton); expect(on).toContain(PW.helloUsePassword);
    const pw = confirm(plainPassword);
    expect(pw).toContain('type="password"'); expect(pw).toContain('Replace login');
    expect(pw).not.toContain(PW.helloButton); expect(pw).not.toContain(PW.helloUsePassword);
  });
});
