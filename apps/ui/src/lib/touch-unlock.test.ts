import { describe, it, expect, vi } from 'vitest';
import { turnOnTouchUnlock, touchNeedsNotice, retryCanWork } from './touch-unlock';

const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });
const fail = (code: string) => ({ ok: false as const, status: 409, code });

describe('turnOnTouchUnlock (DEC-92: Touch ID on at set-up)', () => {
  it('turns it on where this computer has Touch ID and it is off, with the password just set', async () => {
    const enablePlatform = vi.fn(async () => ok({ backend: 'secure-enclave', policy: 'user-presence' }));
    const c = { platformCapabilities: async () => ok({ available: true, unlockEnabled: false, checkKey: false }), enablePlatform };
    expect(await turnOnTouchUnlock(c as never, 'the password')).toMatchObject({ outcome: 'on' });
    expect(enablePlatform).toHaveBeenCalledWith('the password');
  });
  it('asks nothing on a computer without Touch ID', async () => {
    const enablePlatform = vi.fn();
    const c = { platformCapabilities: async () => ok({ available: false, unlockEnabled: false, checkKey: false }), enablePlatform };
    expect(await turnOnTouchUnlock(c as never, 'p')).toMatchObject({ outcome: 'unavailable' });
    expect(enablePlatform).not.toHaveBeenCalled();
  });
  it('asks nothing when the capabilities cannot be read', async () => {
    const enablePlatform = vi.fn();
    const c = { platformCapabilities: async () => fail('unauthorized'), enablePlatform };
    expect(await turnOnTouchUnlock(c as never, 'p')).toMatchObject({ outcome: 'unavailable' });
    expect(enablePlatform).not.toHaveBeenCalled();
  });
  it('does not turn it on twice', async () => {
    const enablePlatform = vi.fn();
    const c = { platformCapabilities: async () => ok({ available: true, unlockEnabled: true, checkKey: true }), enablePlatform };
    expect(await turnOnTouchUnlock(c as never, 'p')).toMatchObject({ outcome: 'already-on' });
    expect(enablePlatform).not.toHaveBeenCalled();
  });
  it('a cancelled touch does not block the set-up: skipped, the password stays the way in', async () => {
    const c = { platformCapabilities: async () => ok({ available: true, unlockEnabled: false, checkKey: false }), enablePlatform: async () => fail('cancelled') };
    expect(await turnOnTouchUnlock(c as never, 'p')).toMatchObject({ outcome: 'skipped', code: 'cancelled' });
  });
});

describe('the result after the set-up step and on "Try again"', () => {
  const caps = async () => ok({ available: true, unlockEnabled: false, checkKey: false });
  it('only skipped holds the person on the screen', () => {
    expect(touchNeedsNotice({ outcome: 'skipped' })).toBe(true);
    for (const outcome of ['on', 'already-on', 'unavailable'] as const) expect(touchNeedsNotice({ outcome })).toBe(false);
  });
  it('a refusal comes back with its code and wait', async () => {
    const c = { platformCapabilities: caps, enablePlatform: async () => ({ ok: false as const, status: 429, code: 'too_many_attempts', retryAfterSeconds: 30, extra: {} }) };
    expect(await turnOnTouchUnlock(c as never, 'p')).toEqual({ outcome: 'skipped', code: 'too_many_attempts', retryAfterSeconds: 30 });
  });
  it('at set-up a capabilities call that fails is silent; on a retry it stays with its reason', async () => {
    const c = { platformCapabilities: async () => fail('unauthorized'), enablePlatform: vi.fn() };
    expect(await turnOnTouchUnlock(c as never, 'p')).toEqual({ outcome: 'unavailable' });
    expect(await turnOnTouchUnlock(c as never, 'p', { retry: true })).toMatchObject({ outcome: 'skipped', code: 'unauthorized' });
    expect(c.enablePlatform).not.toHaveBeenCalled();
  });
  it('on a retry a helper that is gone stays with its reason', async () => {
    const c = { platformCapabilities: async () => ok({ available: false, unlockEnabled: false, checkKey: false }), enablePlatform: vi.fn() };
    expect(await turnOnTouchUnlock(c as never, 'p')).toEqual({ outcome: 'unavailable' });
    expect(await turnOnTouchUnlock(c as never, 'p', { retry: true })).toEqual({ outcome: 'skipped', code: 'helper_unavailable' });
  });
  it('another try is offered only where it can work', () => {
    for (const code of ['cancelled', 'interaction_required', 'not_recognised', 'biometry_locked', 'busy', 'rekey_pending', 'gateway_unreachable', 'something_new', undefined]) expect(retryCanWork(code), String(code)).toBe(true);
    for (const code of ['too_many_attempts', 'helper_unavailable', 'unauthorized', 'locked', 'no_password', 'key_invalid', 'check_invalid', 'hello_not_deterministic']) expect(retryCanWork(code), code).toBe(false);
  });
});
