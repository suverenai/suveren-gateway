/** The locked notice the AI gets asks the control plane whether an unlock password exists; with device keys on a doubt is never the API key text. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { lockedNoticeNow, ASK_AGAIN_MS } from '../src/lib/locked-notice-now';
import { asCpPeer } from './helpers/internal-peer';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const cp = (answer: () => Response) => {
  const f = vi.fn(async () => answer());
  vi.stubGlobal('fetch', asCpPeer(f));
  return f;
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const noWait = async () => {};

describe('lockedNoticeNow', () => {
  it('device keys on and a password set: the unlock password', async () => {
    vi.stubEnv('SUVEREN_DEVICE_KEYS', 'on'); vi.stubEnv('SUVEREN_INTERNAL_SECRET', 's');
    const f = cp(() => json({ hasPassword: true }));
    expect(await lockedNoticeNow('list authorizations', 'restart', undefined, noWait)).toContain('unlock it with your unlock password');
    expect(String((f.mock.calls[0] as unknown[])[0])).toContain('/internal/unlock-password');
  });
  it('device keys on, no password: finish setting it up, never the API key', async () => {
    vi.stubEnv('SUVEREN_DEVICE_KEYS', 'on'); vi.stubEnv('SUVEREN_INTERNAL_SECRET', 's');
    cp(() => json({ hasPassword: false }));
    const notice = await lockedNoticeNow(undefined, 'restart', undefined, noWait);
    expect(notice).toContain('finish setting it up there');
    expect(notice).not.toMatch(/API key/);
  });
  it('the control plane does not answer: asked once more after a short wait, then the unlock password text (never the API key)', async () => {
    vi.stubEnv('SUVEREN_DEVICE_KEYS', 'on'); vi.stubEnv('SUVEREN_INTERNAL_SECRET', 's');
    const f = cp(() => json({}, 500));
    const waits: number[] = [];
    const notice = await lockedNoticeNow(undefined, 'restart', undefined, async ms => { waits.push(ms); });
    expect(f).toHaveBeenCalledTimes(2);
    expect(waits).toEqual([ASK_AGAIN_MS]);
    expect(notice).toContain('unlock it with your unlock password');
    expect(notice).not.toMatch(/API key/);
  });
  it('the control plane answers the second time: that answer counts', async () => {
    vi.stubEnv('SUVEREN_DEVICE_KEYS', 'on'); vi.stubEnv('SUVEREN_INTERNAL_SECRET', 's');
    let n = 0;
    cp(() => (++n === 1 ? json({}, 503) : json({ hasPassword: false })));
    expect(await lockedNoticeNow(undefined, 'restart', undefined, noWait)).toContain('finish setting it up there');
  });
  it('after Logout with device keys on: the Logout text', async () => {
    vi.stubEnv('SUVEREN_DEVICE_KEYS', 'on'); vi.stubEnv('SUVEREN_INTERNAL_SECRET', 's');
    cp(() => json({ hasPassword: true }));
    expect(await lockedNoticeNow('use x', 'locked', undefined, noWait)).toContain('is locked because Logout was pressed on its page');
  });
  it('reconnecting: names the Authority Server and does not ask the control plane', async () => {
    vi.stubEnv('SUVEREN_DEVICE_KEYS', 'on'); vi.stubEnv('SUVEREN_INTERNAL_SECRET', 's');
    const f = cp(() => json({ hasPassword: true }));
    expect(await lockedNoticeNow('use x', 'reconnecting', 'https://as.example.com', noWait)).toContain('cannot reach as.example.com right now and is reconnecting by itself');
    expect(f).not.toHaveBeenCalled();
  });
  it('device keys off: the API key, and the control plane is not asked', async () => {
    vi.stubEnv('SUVEREN_DEVICE_KEYS', 'off');
    const f = cp(() => json({ hasPassword: true }));
    expect(await lockedNoticeNow(undefined, 'restart', 'https://www.suveren.ai', noWait)).toMatch(/enter your Suveren API key/);
    expect(f).not.toHaveBeenCalled();
  });
});
