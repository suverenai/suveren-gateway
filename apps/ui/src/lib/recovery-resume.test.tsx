import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { fakeClient, refuse } from './device-test-kit';
import { RecoverDriver } from './recover-driver';
import { CheckKeyDriver } from './check-key-driver';
import { T, DT, textForCode } from './device-texts';
import { RecoverScreen } from '../components/device/RecoverScreens';
import { CheckKeyScreen } from '../components/device/CheckKeyScreens';

// The top bar and banners read the browser's localStorage; the screens are what is under test.
vi.mock('../components/TopNav', () => ({ TopNav: () => <nav data-stub="top-nav" /> }));
vi.mock('../components/UpdateBanner', () => ({ UpdateBanner: () => null }));
vi.mock('../components/SimulationBanner', () => ({ SimulationBanner: () => null }));

type Rec = Record<string, unknown>;
const status = (recovery: Rec) => ({ '/auth/device/status': { body: { setUp: true, setupPending: false, signedIn: true, recovery } } });
const noHandoff = { recoveryPending: true, recoveryId: 'r1' };
const cancelOk = { '/auth/device/recover/cancel': { body: { cancelled: true } } };
const pendingText = textForCode('recovery_pending', { screen: 'recover' });
const refusedText = textForCode('cancel_refused', { screen: 'recover' });

const FLOWS = [
  { name: 'set (add check key)', kind: 'set', statusPath: '/auth/device/check-key/status', finishPath: '/auth/device/check-key/finish', finishBody: { rootDid: 'd', checkKey: true } },
  { name: 'rotate (replace master code)', kind: 'rotate', statusPath: '/auth/device/rotate-root/status', finishPath: '/auth/device/rotate-root/finish', finishBody: { rootDid: 'd' } },
  { name: 'reset (recovery)', kind: 'reset', statusPath: '/auth/device/recover/status', finishPath: '/auth/device/recover/finish', finishBody: { rootDid: 'd', deviceKeyId: 'k', signedIn: true } },
] as const;

function build(kind: 'set' | 'rotate' | 'reset', routes: Parameters<typeof fakeClient>[0]) {
  const f = fakeClient({ '/auth/platform/capabilities': { body: { unlockEnabled: true, checkKey: true, available: true } }, ...routes });
  const drv = kind === 'set' ? new CheckKeyDriver({ client: f.client, open: vi.fn() }) : new RecoverDriver({ client: f.client, open: vi.fn(), onSignedIn: async () => true }, kind);
  const state = () => drv.get() as unknown as Record<string, unknown>;
  return { ...f, drv, state, resume: () => (drv as { resume(): Promise<void> }).resume(), cancel: () => (drv as { cancel(): Promise<void> }).cancel() };
}
const formStep = (kind: string) => (kind === 'rotate' ? 'intro' : 'form');
const finishCalls = (calls: Array<{ path: string }>, p: string) => calls.filter(c => c.path === p).length;

for (const fl of FLOWS) {
  describe(`resume a running ${fl.name} flow`, () => {
    it('live: the waiting screen with the confirm code from the status', async () => {
      const t = build(fl.kind, status({ recoveryPending: true, kind: fl.kind, recoveryId: 'r1', handoff: 'waiting', confirmCode: '4821' }));
      await t.resume();
      expect(t.state()).toMatchObject({ step: 'waiting', recoveryId: 'r1', confirmCode: '4821' });
      expect(t.state().stale).toBeUndefined();
    });

    it('a server without email: after a reload the screen still asks for the administrator\'s code, and speaks of no email', async () => {
      const t = build(fl.kind, status({ recoveryPending: true, kind: fl.kind, recoveryId: 'r1', handoff: 'waiting', confirmCode: '4821', byAdminCode: true }));
      await t.resume();
      expect(t.state()).toMatchObject({ step: 'waiting', byAdminCode: true });
      const noop = () => undefined;
      const out = fl.kind === 'set'
        ? renderToStaticMarkup(<CheckKeyScreen state={t.drv.get() as never} onSubmit={noop} onCancel={noop} onBack={noop} onDone={noop} />)
        : renderToStaticMarkup(<RecoverScreen state={t.drv.get() as never} onStart={noop} onCancel={noop} onRotateStart={noop} onRotateSubmit={noop} onDone={noop} />);
      expect(out).toContain('asks for a one-time code');
      expect(out).not.toMatch(/email|link/i);
    });

    it('link used (authorised): goes on to finish, not the form', async () => {
      const t = build(fl.kind, { ...status({ recoveryPending: true, kind: fl.kind, recoveryId: 'r1', handoff: 'authorised' }), [fl.finishPath]: { body: fl.finishBody } });
      await t.resume();
      expect(finishCalls(t.calls, fl.finishPath)).toBe(1);
      expect(t.calls.find(c => c.path === fl.finishPath)!.init!.body).toContain('r1');
      expect(t.state().step).not.toBe(formStep(fl.kind));
      expect(t.state().step).toBe('done');
    });

    for (const h of ['expired', 'failed'] as const) {
      it(`${h}: cancels and shows the start form with the usual text`, async () => {
        const t = build(fl.kind, { ...status({ recoveryPending: true, kind: fl.kind, recoveryId: 'r1', handoff: h }), ...cancelOk });
        await t.resume();
        expect(finishCalls(t.calls, '/auth/device/recover/cancel')).toBe(1);
        expect(t.state()).toMatchObject({ step: formStep(fl.kind), error: textForCode(h === 'expired' ? 'handoff_timeout' : 'handoff_failed', { screen: 'recover' }) });
      });
    }

    it('no hand-off (gateway restarted): waiting with only Cancel, no polling, the handoff_not_started text', async () => {
      const t = build(fl.kind, status({ ...noHandoff, kind: fl.kind }));
      await t.resume();
      expect(t.state()).toMatchObject({ step: 'waiting', stale: true, error: textForCode('handoff_not_started', { screen: 'recover' }) });
      await (t.drv as { poll(): Promise<void> }).poll();
      expect(t.calls.filter(c => c.path === fl.statusPath)).toHaveLength(0);
    });

    it('cancel from the waiting screen calls recoverCancel and returns to the form', async () => {
      const t = build(fl.kind, { ...status({ recoveryPending: true, kind: fl.kind, recoveryId: 'r1', handoff: 'waiting', confirmCode: '1' }), ...cancelOk });
      await t.resume();
      await t.cancel();
      expect(finishCalls(t.calls, '/auth/device/recover/cancel')).toBe(1);
      expect(t.state()).toMatchObject({ step: formStep(fl.kind), busy: false });
      expect(t.state().error).toBeUndefined();
    });

    it('cancel refused: the text shows and the waiting screen stays', async () => {
      const t = build(fl.kind, { ...status({ recoveryPending: true, kind: fl.kind, recoveryId: 'r1', handoff: 'waiting', confirmCode: '1' }), '/auth/device/recover/cancel': refuse(502, 'as_unreachable') });
      await t.resume();
      await t.cancel();
      expect(t.state()).toMatchObject({ step: 'waiting', error: textForCode('as_unreachable', { screen: 'recover' }) });
      const u = build(fl.kind, { ...status({ recoveryPending: true, kind: fl.kind, recoveryId: 'r1', handoff: 'waiting', confirmCode: '1' }), '/auth/device/recover/cancel': refuse(500, 'something_odd') });
      await u.resume();
      await u.cancel();
      expect(u.state()).toMatchObject({ step: 'waiting', error: refusedText });
    });

    it('another kind live: start form with the recovery_pending error, then Cancel returns to a clean form', async () => {
      const other = fl.kind === 'set' ? 'rotate' : 'set';
      const t = build(fl.kind, { ...status({ recoveryPending: true, kind: other, recoveryId: 'x', handoff: 'waiting', confirmCode: '1' }), ...cancelOk });
      await t.resume();
      expect(t.state()).toMatchObject({ step: formStep(fl.kind), error: pendingText, pending: true });
      expect(finishCalls(t.calls, fl.statusPath)).toBe(0);
      await t.cancel();
      expect(finishCalls(t.calls, '/auth/device/recover/cancel')).toBe(1);
      expect(t.state()).toMatchObject({ step: formStep(fl.kind) });
      expect(t.state().error).toBeUndefined();
      expect(t.state().pending).toBeUndefined();
    });

    it('recovery_pending after the start press: error carries Cancel; refused cancel keeps the form with text', async () => {
      const routes: Parameters<typeof fakeClient>[0] = fl.kind === 'set' ? { '/auth/device/check-key/submit': refuse(409, 'recovery_pending') }
        : fl.kind === 'rotate' ? { '/auth/device/rotate-root/start': refuse(409, 'recovery_pending') }
        : { '/auth/device/recover/start': refuse(409, 'recovery_pending') };
      const t = build(fl.kind, { ...routes, '/auth/device/recover/cancel': refuse(409, 'setup_busy') });
      if (fl.kind === 'set') await (t.drv as CheckKeyDriver).submit('c', 'pw');
      else if (fl.kind === 'rotate') await (t.drv as RecoverDriver).rotateStart();
      else await (t.drv as RecoverDriver).start('c');
      expect(t.state()).toMatchObject({ step: formStep(fl.kind), error: pendingText, pending: true });
      await t.cancel();
      expect(t.state()).toMatchObject({ step: formStep(fl.kind), pending: true, error: textForCode('setup_busy', { screen: 'recover' }) });
    });

    it('nothing running: stays on the start form', async () => {
      const t = build(fl.kind, status({ recoveryPending: false }));
      await t.resume();
      expect(t.state().step).toBe(formStep(fl.kind));
    });
  });
}

describe('rotate: the pending error from the last step also has Cancel', () => {
  it('rotateSubmit recovery_pending keeps the enter step with pending', async () => {
    const t = build('rotate', { '/auth/device/rotate-root/start': { body: { rotateId: 'a', recoveryCode: 'NEW', expiresAt: 1 } }, '/auth/device/rotate-root/submit': refuse(409, 'recovery_pending') });
    const d = t.drv as RecoverDriver;
    await d.rotateStart(); d.toggleWritten(true); d.writtenDown();
    await d.rotateSubmit('old', 'NEW');
    expect(t.state()).toMatchObject({ step: 'enter', pending: true, error: pendingText });
  });
});

describe('Touch ID add-check, resumed after the email link', () => {
  const authorised = { ...status({ recoveryPending: true, kind: 'set', recoveryId: 'r1', handoff: 'authorised' }), '/auth/device/check-key/finish': { body: { rootDid: 'd', checkKey: true } } };
  it('asks for the unlock password on the unlock step (none was held), then turns it on once', async () => {
    const t = build('set', { ...authorised, '/auth/platform/capabilities': { body: { unlockEnabled: false, checkKey: true, available: true } }, '/auth/platform/enable': { body: { backend: 'se', policy: 'p' } } });
    await t.resume();
    expect(t.state()).toMatchObject({ step: 'unlock-password', busy: false });
    expect(t.calls.some(c => c.path === '/auth/platform/enable')).toBe(false);
    await (t.drv as CheckKeyDriver).unlockSubmit('pw-1234567');
    expect(JSON.parse(String(t.calls.find(c => c.path === '/auth/platform/enable')!.init!.body))).toEqual({ password: 'pw-1234567' });
    expect(t.state()).toEqual({ step: 'done', unlockOn: true });
    expect(JSON.stringify(t.state())).not.toContain('pw-1234567');
  });
  it('a wrong password stays on the step with the text', async () => {
    const t = build('set', { ...authorised, '/auth/platform/capabilities': { body: { unlockEnabled: false, checkKey: true, available: true } }, '/auth/platform/enable': refuse(403, 'wrong_password') });
    await t.resume();
    await (t.drv as CheckKeyDriver).unlockSubmit('nope');
    expect(t.state()).toMatchObject({ step: 'unlock-password' });
    expect(t.state().error).toBeTruthy();
  });
  it('a Mac without Touch ID that chose the password check (the choice is not in the status): the stored key is the password key, so no unlock step', async () => {
    const t = build('set', { ...authorised, '/auth/platform/capabilities': { body: { unlockEnabled: false, checkKey: false, available: true, checkWith: 'password', newCheckWith: null, passwordChoice: true } } });
    await t.resume();
    expect(t.state()).toEqual({ step: 'done', unlockOn: false });
    expect(t.calls.some(c => c.path === '/auth/platform/enable')).toBe(false);
  });
  it('unlock already on: no password asked, done', async () => {
    const t = build('set', authorised);
    await t.resume();
    expect(t.state()).toEqual({ step: 'done', unlockOn: true });
  });
  it('password check path: finishing needs no password and no unlock step', async () => {
    const f = fakeClient(authorised);
    const d = new CheckKeyDriver({ client: f.client, open: vi.fn(), passwordCheck: true });
    await d.resume();
    expect(d.get()).toEqual({ step: 'done', unlockOn: false });
    expect(f.calls.some(c => c.path === '/auth/platform/capabilities')).toBe(false);
  });
});

describe('screens', () => {
  const html = (el: JSX.Element) => renderToStaticMarkup(<MemoryRouter>{el}</MemoryRouter>);
  const noop = () => {};
  const rp = { onStart: noop, onCancel: noop, onRotateStart: noop, onRotateSubmit: noop, onDone: noop };
  const cp = { onSubmit: noop, onCancel: noop, onBack: noop, onDone: noop };
  it('every pending form shows Cancel; a plain form does not', () => {
    expect(html(<RecoverScreen {...rp} state={{ kind: 'reset', step: 'form', busy: false, error: pendingText, pending: true }} />)).toContain('recover-pending-cancel');
    expect(html(<RecoverScreen {...rp} state={{ kind: 'rotate', step: 'intro', busy: false, error: pendingText, pending: true }} />)).toContain('recover-pending-cancel');
    expect(html(<CheckKeyScreen {...cp} state={{ step: 'form', busy: false, error: pendingText, pending: true }} />)).toContain('addcheck-pending-cancel');
    expect(html(<RecoverScreen {...rp} state={{ kind: 'reset', step: 'form', busy: false }} />)).not.toContain('recover-pending-cancel');
    expect(html(<CheckKeyScreen {...cp} state={{ step: 'form', busy: false }} />)).not.toContain('addcheck-pending-cancel');
  });
  it('stale waiting screens show the error and Cancel only', () => {
    const err = textForCode('handoff_not_started', { screen: 'recover' });
    for (const [el, ] of [
      [<RecoverScreen {...rp} state={{ kind: 'reset', step: 'waiting', recoveryId: '', confirmCode: '', removes: [], hadPendingReset: false, stale: true, error: err }} />],
      [<RecoverScreen {...rp} state={{ kind: 'rotate', step: 'waiting', recoveryId: '', confirmCode: '', stale: true, error: err }} />],
      [<CheckKeyScreen {...cp} state={{ step: 'waiting', recoveryId: '', confirmCode: '', stale: true, error: err }} />],
    ] as Array<[JSX.Element]>) {
      const h = html(el);
      expect(h).toContain(T.connectCancel);
      expect(h).toContain(err);
      expect(h).not.toContain(DT.recoverWaiting);
    }
  });
  it('the unlock-password step shows a password field and the button', () => {
    const h = html(<CheckKeyScreen {...cp} onUnlockSubmit={noop} state={{ step: 'unlock-password', busy: false }} />);
    expect(h).toContain('type="password"');
    expect(h).toContain('addcheck-unlock-submit');
  });
});
