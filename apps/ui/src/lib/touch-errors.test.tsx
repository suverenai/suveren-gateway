/**
 * Touch ID / Windows Hello errors (owner decision 2026-12-30, "as you recommend"):
 *  1. the error sits right above the button that failed, in a role="alert" region, and that button is offered again;
 *  2. a touch that never started (the helper could not be used: `helper_unavailable`, `caller_refused`, a helper that did not start)
 *     says so and is never silent; on the unlock screen it never turns into "Touch ID is not offered in this browser yet" after a
 *     single-use opener was used up by that failed press.
 * The Playwright check of the same against a real gateway is suveren-e2e e2e/phone/touch-id-start-fails.spec.ts.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { resetHelperPlatform, setHelperPlatform } from '@suveren/approval-card/lib/platform-words';
import { APPROVE_GATE_TEXTS } from '@suveren/approval-card/lib/approve-gate';
import { GiveTouchFooter, S13, changeErrorText } from '@suveren/approval-card/mandate-screens';
import { T, touchStartRefusal } from './device-texts';
import { fakeClient, refuse } from './device-test-kit';
import { UnlockDriver, type UnlockState } from './unlock-driver';
import { readClaimFromAddress, takeOpener } from './start-claim';
import { ApproveCheckError, spClient } from './sp-client';
import { approveCheckWords } from './card-approve';
import { giveRefusalText } from './give-error-text';
import { UnlockScreen } from '../components/device/UnlockScreen';
import { TouchUnlockForm } from '../components/device/DeviceKeysCard';

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({}) }));
vi.mock('../components/TopNav', () => ({ TopNav: () => null }));
vi.mock('../components/UpdateBanner', () => ({ UpdateBanner: () => null }));
vi.mock('../components/SimulationBanner', () => ({ SimulationBanner: () => null }));
vi.mock('../components/AuthorityServerInUse', () => ({ AuthorityServerInUse: () => null }));

const realFetch = globalThis.fetch;
afterEach(() => { resetHelperPlatform(); globalThis.fetch = realFetch; vi.restoreAllMocks(); takeOpener(); });

const deps = (client: ReturnType<typeof fakeClient>['client']) => ({ client, onSession: () => undefined, onIn: async () => true, onAccountKey: () => undefined });
const unlockWith = (answer: ReturnType<typeof refuse> | Array<ReturnType<typeof refuse>>, statusBody: Record<string, unknown> = { unlockEnabled: true, touchHere: true }) =>
  fakeClient({ '/auth/platform/status': { body: statusBody }, '/auth/unlock/platform': answer });

/** Where `needle` starts in `html`, failing loudly when it is not there. */
function at(html: string, needle: string): number {
  const i = html.indexOf(needle);
  expect(i, `${needle} is on screen`).toBeGreaterThanOrEqual(0);
  return i;
}

describe('the texts (verbatim, owner 2026-12-30)', () => {
  it('unlock: "Touch ID did not start. Type your unlock password instead."; Windows names Windows Hello', () => {
    expect(T.touchNotStarted).toBe('Touch ID did not start. Type your unlock password instead.');
    setHelperPlatform('windows');
    expect(T.touchNotStarted).toBe('Windows Hello did not start. Type your unlock password instead.');
  });
  it('give and approve on a Mac (no password to type instead): "Touch ID did not start. Nothing changed. Try again."', () => {
    expect(S13.giveErrTouchNotStarted).toBe('Touch ID did not start. Nothing changed. Try again.');
    expect(APPROVE_GATE_TEXTS.touchNotStarted).toBe('Touch ID did not start. Nothing changed. Try again.');
    // On Windows the unlock password is the choice right below the Windows Hello button: the owner's sentence as it is.
    setHelperPlatform('windows');
    expect(S13.giveErrTouchNotStarted).toBe('Windows Hello did not start. Type your unlock password instead.');
    expect(APPROVE_GATE_TEXTS.touchNotStarted).toBe('Windows Hello did not start. Type your unlock password instead.');
  });
  it('Turn on Touch ID (the password there turns it on, it cannot be typed "instead")', () => {
    expect(T.touchOnNotStarted).toBe('Touch ID did not start. Nothing changed. Try again.');
    setHelperPlatform('windows');
    expect(T.touchOnNotStarted).toBe('Windows Hello did not start. Nothing changed. Try again.');
  });
});

describe('a touch that never started, as each route answers it', () => {
  it('the unlock and Turn-on routes: helper_unavailable (any reason), or helper_failed whose helper code is a start failure', () => {
    expect(touchStartRefusal({ code: 'helper_unavailable', extra: { reason: 'caller_refused' } })).toBe(true);
    expect(touchStartRefusal({ code: 'helper_unavailable' })).toBe(true);
    expect(touchStartRefusal({ code: 'helper_failed', extra: { helperCode: 'helper_failed' } })).toBe(true);
    // A helper that ran and then failed is "did not work", not "did not start".
    expect(touchStartRefusal({ code: 'helper_failed', extra: { helperCode: 'helper_exited' } })).toBe(false);
    expect(touchStartRefusal({ code: 'helper_failed' })).toBe(false);
    expect(touchStartRefusal({ code: 'cancelled' })).toBe(false);
  });

  it('a give: check_failed with the helper code as reason', () => {
    for (const reason of ['caller_refused', 'helper_failed', 'helper_modified', 'helper_not_installed', 'no_secure_hardware', 'no_helper']) {
      expect(giveRefusalText({ code: 'check_failed', reason }), reason).toBe(S13.giveErrTouchNotStarted);
    }
    expect(giveRefusalText({ code: 'check_failed', reason: 'internal' })).toBe(S13.giveErrTouch);
    expect(giveRefusalText({ code: 'check_failed', reason: 'user_cancelled' })).toBe(S13.giveErrCancelled);
  });

  it('an approval: check_unavailable with the helper code', () => {
    expect(approveCheckWords(new ApproveCheckError('check_unavailable', 409, undefined, 'caller_refused'))).toBe(APPROVE_GATE_TEXTS.touchNotStarted);
    expect(approveCheckWords(new ApproveCheckError('check_unavailable', 409, undefined, 'auth_failed'))).toBe(APPROVE_GATE_TEXTS.touchFailed);
    expect(approveCheckWords(new ApproveCheckError('check_unavailable', 409))).toBe(APPROVE_GATE_TEXTS.touchFailed);
  });

  it('the approval check carries the helper code from the answer to the words', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ code: 'check_unavailable', helperCode: 'caller_refused' }), { status: 409, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch;
    const err = await spClient.approveCheck('p1', 'sha256:x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApproveCheckError);
    expect(approveCheckWords(err)).toBe(APPROVE_GATE_TEXTS.touchNotStarted);
  });

  it('a change on the card: a touch that never started is not "Cancelled"', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ code: 'grant_refused', grantCode: 'check_failed', reason: 'caller_refused' }), { status: 422, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch;
    const r = await spClient.changeMandate('a1', { mode: 'review' }, {});
    expect(r).toEqual({ ok: false, code: 'touch_not_started' });
    expect(changeErrorText({ code: 'touch_not_started' })).toBe(S13.giveErrTouchNotStarted);
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ code: 'grant_refused', grantCode: 'check_failed', reason: 'user_cancelled' }), { status: 422, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch;
    expect(await spClient.changeMandate('a1', { mode: 'review' }, {})).toEqual({ ok: false, code: 'cancelled' });
  });
});

describe('unlock: never silent, and never "not offered in this browser" after a failed touch', () => {
  it('helper_unavailable (the 0.59 caller_refused): the words, and the Touch ID button stays usable', async () => {
    const u = new UnlockDriver(deps(unlockWith(refuse(409, 'helper_unavailable', { reason: 'caller_refused' })).client));
    await u.init();
    await u.withTouch();
    expect(u.get()).toMatchObject({ error: T.touchNotStarted, errorFrom: 'touch', touchAvailable: true, touchBusy: false });
    expect(u.get().touchNotHere).toBeUndefined();
  });

  it('a helper that did not start (helper_failed, helperCode helper_failed): the same words', async () => {
    const u = new UnlockDriver(deps(unlockWith(refuse(502, 'helper_failed', { helperCode: 'helper_failed' })).client));
    await u.init();
    await u.withTouch();
    expect(u.get()).toMatchObject({ error: T.touchNotStarted, touchAvailable: true });
  });

  it('the opener was used up by the failed press: the next press is told the touch did not start, never that the browser is unknown', async () => {
    readClaimFromAddress({ hash: '#open=' + 'o'.repeat(32), pathname: '/', search: '' }, { replaceState: () => undefined, state: null });
    const { client, calls } = unlockWith([refuse(409, 'helper_unavailable', { reason: 'caller_refused' }), refuse(403, 'touch_not_here')], { unlockEnabled: true, touchHere: false });
    const u = new UnlockDriver(deps(client));
    await u.init();
    expect(u.get().touchAvailable).toBe(true);
    await u.withTouch();
    expect(JSON.parse(String(calls.filter(c => c.path === '/auth/unlock/platform')[0]?.init?.body))).toEqual({ opener: 'o'.repeat(32) });
    // No touch can work in this browser now (the opener is used up): the button goes at once, the words stay above the password field,
    // and there is no "not offered" claim.
    expect(u.get()).toMatchObject({ error: T.touchNotStarted, touchAvailable: false });
    expect(u.get().touchNotHere).toBeUndefined();
    const html = renderToStaticMarkup(<UnlockScreen state={u.get()} onPassword={() => undefined} onTouch={() => undefined} onRetry={() => undefined} />);
    expect(html).not.toContain('not offered in this browser');
    expect(at(html, T.touchNotStarted)).toBeLessThan(at(html, 'id="unlock-password"'));
  });

  it('a known browser whose touch did not start: a second press is told the same, and its button stays', async () => {
    const { client } = unlockWith([refuse(409, 'helper_unavailable', { reason: 'caller_refused' }), refuse(403, 'touch_not_here')]);
    const u = new UnlockDriver(deps(client));
    await u.init();
    await u.withTouch();
    expect(u.get()).toMatchObject({ error: T.touchNotStarted, touchAvailable: true });
    await u.withTouch();
    expect(u.get()).toMatchObject({ error: T.touchNotStarted, touchAvailable: false });
    expect(u.get().touchNotHere).toBeUndefined();
  });

  it('a press with an opener that was cancelled or not recognised: the button goes, and the words never invite another touch', async () => {
    for (const code of ['cancelled', 'not_recognised', 'interaction_required']) {
      readClaimFromAddress({ hash: '#open=' + 'c'.repeat(32), pathname: '/', search: '' }, { replaceState: () => undefined, state: null });
      const u = new UnlockDriver(deps(unlockWith(refuse(409, code), { unlockEnabled: true, touchHere: false }).client));
      await u.init();
      await u.withTouch();
      expect(u.get(), code).toMatchObject({ error: T.touchCannot, touchAvailable: false });
      expect(u.get().touchNotHere, code).toBeUndefined();
      takeOpener();
    }
  });

  it('a browser that never signed in here is still told so (no failed touch before)', async () => {
    const u = new UnlockDriver(deps(unlockWith(refuse(403, 'touch_not_here')).client));
    await u.init();
    await u.withTouch();
    expect(u.get()).toMatchObject({ touchNotHere: true, touchAvailable: false });
    expect(u.get().error).toBeUndefined();
  });
});

describe('the error sits right above the button that failed', () => {
  const base: UnlockState = { phase: 'form', busy: false, touchBusy: false, touchAvailable: true, passwordOnly: false, ready: true };
  const screen = (s: Partial<UnlockState>) => renderToStaticMarkup(<UnlockScreen state={{ ...base, ...s }} onPassword={() => undefined} onTouch={() => undefined} onRetry={() => undefined} />);

  it('unlock: a touch error directly above the Touch ID button (role="alert"), the button enabled', () => {
    const html = screen({ error: T.touchNotStarted, errorFrom: 'touch' });
    const err = at(html, T.touchNotStarted);
    const button = at(html, T.unlockTouchButton);
    expect(err).toBeLessThan(button);
    // Nothing else between the words and the button.
    expect(html.slice(err, button)).not.toMatch(/<p|<input|login-divider/);
    expect(html.slice(html.lastIndexOf('<div', err), err)).toContain('role="alert"');
    expect(html.slice(html.lastIndexOf('<button', button), button)).not.toContain('disabled');
  });

  it('unlock: a password error above the password field, not above the Touch ID button', () => {
    const html = screen({ error: T.wrongPassword, errorFrom: 'password' });
    const text = T.wrongPassword;
    expect(at(html, text)).toBeGreaterThan(at(html, T.unlockTouchButton));
    expect(at(html, text)).toBeLessThan(at(html, 'id="unlock-password"'));
  });

  it('give: the refusal inside the footer, directly above the give button, which is enabled', () => {
    const html = renderToStaticMarkup(<GiveTouchFooter view={{ s: 'offered' }} error={S13.giveErrTouchNotStarted} onGive={() => undefined} onBack={() => undefined} onClose={() => undefined} />);
    const err = at(html, S13.giveErrTouchNotStarted);
    const button = at(html, 'data-testid="give-touch-button"');
    expect(err).toBeLessThan(button);
    expect(html.slice(html.lastIndexOf('<p', err), err)).toContain('role="alert"');
    expect(html.slice(html.lastIndexOf('<button', button), html.indexOf('>', button))).not.toContain('disabled');
  });

  it('Turn on Touch ID: the refusal between the password field and the button', () => {
    const html = renderToStaticMarkup(<TouchUnlockForm password="secret-pass" onPassword={() => undefined} busy={false} error={T.touchOnNotStarted} onTurnOn={() => undefined} />);
    const err = at(html, T.touchOnNotStarted);
    expect(err).toBeGreaterThan(at(html, 'id="touch-unlock-password"'));
    expect(err).toBeLessThan(at(html, 'data-testid="touch-on-button"'));
    expect(html.slice(html.lastIndexOf('<div', err), err)).toContain('role="alert"');
  });
});
