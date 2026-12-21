/**
 * Windows Hello on the gateway page (owner decision 2026-11-30): the words follow the platform the GATEWAY reports (never the user
 * agent), and on a computer whose check is the unlock password, Windows Hello is offered first where the gateway says it can stand in
 * (`presenceForPassword`); the request then carries `withPlatform: true` instead of a password.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { setHelperPlatform, resetHelperPlatform, isWindowsHelper, onWindows } from '@suveren/approval-card/lib/platform-words';
import { S13 } from '@suveren/approval-card/mandate-screens';
import { T, DRAFT, PW, textForCode } from './device-texts';
import { checkModesOf } from './check-modes';
import { WITH_HELLO, checkBody } from './check-secret';
import { spClient } from './sp-client';
import { fakeClient } from './device-test-kit';
import { UnlockDriver } from './unlock-driver';
import { GivePasswordFooter } from '../components/device/GivePasswordFooter';
import { TouchNotOnYet } from '../components/device/TouchNotOnYet';

vi.mock('../components/TopNav', () => ({ TopNav: () => null }));
vi.mock('../components/UpdateBanner', () => ({ UpdateBanner: () => null }));
vi.mock('../components/SimulationBanner', () => ({ SimulationBanner: () => null }));

const noop = () => {};
const realFetch = globalThis.fetch;
afterEach(() => { resetHelperPlatform(); globalThis.fetch = realFetch; vi.restoreAllMocks(); });

describe('the platform the gateway reports names the prompt', () => {
  it('only "macos" or "windows" is taken; anything else changes nothing', () => {
    expect(setHelperPlatform('linux')).toBe(false);
    expect(setHelperPlatform(undefined)).toBe(false);
    expect(isWindowsHelper()).toBe(false);
    expect(setHelperPlatform('windows')).toBe(true);
    expect(setHelperPlatform('windows')).toBe(false);
    expect(isWindowsHelper()).toBe(true);
  });

  it('onWindows lays the Windows words over the base only on a Windows gateway', () => {
    const t = onWindows({ a: 'Touch ID', b: 'same' }, { a: 'Windows Hello' });
    expect(t.a).toBe('Touch ID');
    setHelperPlatform('windows');
    expect(t.a).toBe('Windows Hello');
    expect(t.b).toBe('same');
    setHelperPlatform('macos');
    expect(t.a).toBe('Touch ID');
  });

  it('the unlock button, the unlock refusals, the settings card and the give button say Windows Hello on Windows, Touch ID on a Mac', () => {
    expect(T.unlockTouchButton).toBe('Unlock with Touch ID');
    expect(S13.giveButton).toBe('Give this mandate with Touch ID');
    setHelperPlatform('windows');
    expect(T.unlockTouchButton).toBe('Unlock with Windows Hello');
    expect(textForCode('cancelled', { screen: 'unlock' })).toBe(T.touchCancelled);
    expect(T.touchCancelled).toContain('Windows Hello');
    expect(textForCode('not_recognised', { screen: 'unlock' })).toContain('Windows Hello');
    expect(textForCode('biometry_locked')).toContain('Windows Hello');
    expect(textForCode('busy')).toContain('Windows Hello');
    expect(DRAFT.touchCardTitle).toBe('Unlock with Windows Hello');
    expect(DRAFT.touchCardButton).toBe('Turn on Windows Hello');
    expect(S13.giveButton).toBe('Give this mandate with Windows Hello');
    expect(S13.joinAddButton('Maria')).toBe('Add Maria with Windows Hello');
    expect(textForCode('hello_not_deterministic')).toContain('Windows Hello');
    // nothing of a Windows text says Touch ID
    for (const s of [T.unlockTouchButton, T.touchCancelled, T.touchNotRecognised, T.touchLocked, T.touchCannot, T.touchNoAsk, DRAFT.touchCardBody, DRAFT.touchSetupWaiting, S13.giveButton, S13.changeButton]) expect(s).not.toContain('Touch ID');
  });

  it('the unlock screen learns the platform from /auth/platform/status before it shows its button', async () => {
    const { client } = fakeClient({ '/auth/platform/status': { body: { ok: true, unlockEnabled: true, platform: 'windows' } }, '/health': { body: { status: 'ok', vaultUnlocked: false } } });
    const u = new UnlockDriver({ client, onSession: noop, onIn: async () => true, onAccountKey: noop });
    await u.init();
    expect(u.get().touchAvailable).toBe(true);
    expect(T.unlockTouchButton).toBe('Unlock with Windows Hello');
  });
});

describe('Windows Hello in place of the typed password', () => {
  it('checkModesOf reads presenceForPassword only as true; an older gateway offers nothing', () => {
    expect(checkModesOf({ unlockEnabled: true, checkKey: false, checkWith: 'password', newCheckWith: 'password', presenceForPassword: true } as never)).toEqual({ checkWith: 'password', newCheckWith: 'password', presenceForPassword: true });
    expect(checkModesOf({ unlockEnabled: true, checkKey: false, checkWith: 'password', newCheckWith: 'password' })).toEqual({ checkWith: 'password', newCheckWith: 'password' });
    expect(checkModesOf({ unlockEnabled: true, checkKey: false, checkWith: 'password', newCheckWith: 'password', presenceForPassword: 'yes' } as never)).not.toHaveProperty('presenceForPassword');
  });

  it('the body carries withPlatform for WITH_HELLO, the password for a typed one, nothing for none', () => {
    expect(checkBody(WITH_HELLO)).toEqual({ withPlatform: true });
    expect(checkBody('typed-123')).toEqual({ password: 'typed-123' });
    expect(checkBody('')).toEqual({});
    expect(checkBody(undefined)).toEqual({});
  });

  it('give footer: Windows Hello first, "Use my unlock password instead" below it, no password field until chosen', () => {
    setHelperPlatform('windows');
    const offered = renderToStaticMarkup(<GivePasswordFooter view={{ s: 'offered' }} onGive={noop} onBack={noop} onClose={noop} helloOffered />);
    expect(offered).toContain('Give this mandate with Windows Hello');
    expect(offered).toContain(PW.helloUsePassword);
    expect(offered).not.toContain('type="password"');
    expect(renderToStaticMarkup(<GivePasswordFooter view={{ s: 'touch' }} onGive={noop} onBack={noop} onClose={noop} helloOffered />)).toContain(S13.giveBusy);
    // without the offer: the password footer as before
    const pw = renderToStaticMarkup(<GivePasswordFooter view={{ s: 'offered' }} onGive={noop} onBack={noop} onClose={noop} />);
    expect(pw).toContain('type="password"');
    expect(pw).not.toContain(PW.helloUsePassword);
  });

  it('a give, a change and the team-list calls send withPlatform: true and no password', async () => {
    const answer = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, authorizationId: 'a1', version: 3 }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = answer as unknown as typeof fetch;
    await spClient.signMandate({ team: 'personal', profile: 'p', limits: {}, scope: {}, intent: 'i', mode: 'review', ttlSeconds: 60, title: 't', discloseIdentity: true, planHash: 'h', ...checkBody(WITH_HELLO) }).catch(() => {});
    await spClient.changeMandate('a1', { mode: 'review' }, {}, undefined, WITH_HELLO);
    await spClient.teamChanges.remove('t1', 'did:x', WITH_HELLO);
    await spClient.memberJoin.anchor('t1', WITH_HELLO);
    await spClient.adminJoin.add('t1', 'u1', WITH_HELLO);
    const bodies = answer.mock.calls.map(c => JSON.parse((c[1] as RequestInit).body as string) as Record<string, unknown>);
    expect(bodies).toHaveLength(5);
    for (const b of bodies) {
      expect(b.withPlatform).toBe(true);
      expect(b).not.toHaveProperty('password');
    }
  });
});

describe('the set-up screen when the touch did not turn it on (DEC-92)', () => {
  const screenText = (code: string, extra: { retryAfterSeconds?: number } = {}) => renderToStaticMarkup(<TouchNotOnYet password="p" reason={{ code, ...extra }} onContinue={noop} />).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  it('says Touch ID on a Mac and Windows Hello on a Windows gateway, in the sentence, the reasons and the no-retry line', () => {
    expect(screenText('cancelled')).toContain('Touch ID is not on yet. Try again or turn it on later in Settings.');
    expect(screenText('cancelled')).toContain('You cancelled the touch.');
    expect(screenText('helper_unavailable')).toContain('Touch ID is not on yet. Turn it on later in Settings.');
    expect(screenText('helper_unavailable')).toContain('Touch ID is not available right now.');
    expect(screenText('helper_failed')).toContain('Touch ID could not be turned on right now.');
    expect(screenText('not_recognised')).toContain('Touch ID did not recognise you.');
    expect(screenText('biometry_locked')).toContain('Touch ID is locked. Unlock your Mac with its password first.');
    setHelperPlatform('windows');
    expect(screenText('cancelled')).toContain('Windows Hello is not on yet. Try again or turn it on later in Settings.');
    expect(screenText('cancelled')).toContain('You cancelled the touch.');
    expect(screenText('helper_unavailable')).toContain('Windows Hello is not on yet. Turn it on later in Settings.');
    expect(screenText('no_biometry')).toContain('Windows Hello is not available right now.');
    expect(screenText('wrap_mismatch')).toContain('Windows Hello could not be turned on right now.');
    expect(screenText('not_recognised')).toContain('Windows Hello did not recognise you.');
    expect(screenText('biometry_locked')).toContain('Windows Hello is locked after too many tries.');
    expect(screenText('key_invalid')).toContain('Windows Hello could not be turned on right now.');
    expect(screenText('check_invalid')).toContain('Windows Hello could not be turned on right now.');
    expect(screenText('hello_not_deterministic')).toContain('Windows Hello does not work for the gateway on this computer.');
    for (const code of ['cancelled', 'helper_unavailable', 'helper_failed', 'not_recognised', 'biometry_locked', 'key_invalid', 'check_invalid', 'hello_not_deterministic']) expect(screenText(code), code).not.toContain('Touch ID');
  });
});
