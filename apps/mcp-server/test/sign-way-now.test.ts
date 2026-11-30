/** The button the AI names on the Sign step follows how this computer gives a mandate, as the control plane says it (approved copy A4). */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { signWayNow } from '../src/lib/guidance-runtime';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const cp = (answer: () => Response) => {
  const f = vi.fn(async () => answer());
  vi.stubGlobal('fetch', f);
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
