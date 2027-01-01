/** The button the AI names on the Sign step follows how this computer gives a mandate, as the control plane says it (approved copy A4). */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { signWayNow } from '../src/lib/guidance-runtime';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const cp = (answer: () => Response) => {
  const f = vi.fn(async () => answer());
  vi.stubGlobal('fetch', asCpPeer(f));
  return f;
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const on = () => { vi.stubEnv('SUVEREN_DEVICE_KEYS', 'on'); vi.stubEnv('SUVEREN_INTERNAL_SECRET', 's'); };

describe('signWayNow', () => {
  it('device keys off: the old button, the control plane is not asked', async () => {
    vi.stubEnv('SUVEREN_DEVICE_KEYS', 'off');
    const f = cp(() => json({ chain: true, touch: true, phone: false }));
    expect(await signWayNow()).toBe('legacy');
    expect(f).not.toHaveBeenCalled();
  });
  it('Touch ID here or a phone: the device button', async () => {
    on();
    const f = cp(() => json({ chain: true, touch: true, phone: false }));
    expect(await signWayNow()).toBe('device');
    expect(String((f.mock.calls[0] as unknown[])[0])).toContain('/internal/give-way');
    cp(() => json({ chain: true, touch: false, phone: true }));
    expect(await signWayNow()).toBe('device');
  });
  it('a password check key here: the password button, with or without a phone', async () => {
    on();
    cp(() => json({ chain: true, touch: false, phone: false, password: true }));
    expect(await signWayNow()).toBe('password');
    cp(() => json({ chain: true, touch: false, phone: true, password: true }));
    expect(await signWayNow()).toBe('password');
  });
  it('a Sign step on a password computer is rebuilt with the password words', async () => {
    on();
    cp(() => json({ chain: true, touch: false, phone: false, password: true }));
    const text = await withSignWay(way => signStep(way));
    expect(text).toContain('then type their unlock password on the page and press the button that starts with **Give**. If the page offers Windows Hello instead, pressing that button is enough.');
  });
  it('neither Touch ID nor a phone: none', async () => {
    on();
    cp(() => json({ chain: true, touch: false, phone: false }));
    expect(await signWayNow()).toBe('none');
  });
  it('no device chain on this gateway: the old button', async () => {
    on();
    cp(() => json({ chain: false }));
    expect(await signWayNow()).toBe('legacy');
  });
  it('the control plane does not answer: the device button (device keys are on)', async () => {
    on();
    cp(() => json({ error: 'unavailable' }, 503));
    expect(await signWayNow()).toBe('device');
  });
});

import { withSignWay } from '../src/lib/guidance-runtime';
import { signStep } from '../src/lib/guidance';
import { asCpPeer } from './helpers/internal-peer';

describe('withSignWay — the control plane is asked only for a text that names the give button', () => {
  it('a text without a Sign step: built once, the control plane is not asked', async () => {
    on();
    const f = cp(() => json({ chain: true, touch: false, phone: false }));
    expect(await withSignWay(() => 'Your mandates: Email, Calendar.')).toBe('Your mandates: Email, Calendar.');
    expect(f).not.toHaveBeenCalled();
  });
  it('a Sign step: asked, and rebuilt when the computer has neither Touch ID nor a phone', async () => {
    on();
    const f = cp(() => json({ chain: true, touch: false, phone: false }));
    const ways: string[] = [];
    const out = await withSignWay(way => { ways.push(way); return signStep(way); });
    expect(f).toHaveBeenCalledTimes(1);
    expect(ways).toEqual(['device', 'none']);
    expect(out).toContain('add your phone under **Devices** first');
  });
  it('a Sign step with Touch ID or a phone: built once', async () => {
    on();
    cp(() => json({ chain: true, touch: true, phone: false }));
    const ways: string[] = [];
    await withSignWay(way => { ways.push(way); return signStep(way); });
    expect(ways).toEqual(['device']);
  });
  it('device keys off: "Sign mandate", never asked', async () => {
    vi.stubEnv('SUVEREN_DEVICE_KEYS', 'off');
    const f = cp(() => json({ chain: true, touch: false, phone: false }));
    expect(await withSignWay(signStep)).toContain('**Sign mandate**');
    expect(f).not.toHaveBeenCalled();
  });
});
