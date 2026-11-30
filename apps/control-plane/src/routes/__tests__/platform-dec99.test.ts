/**
 * DEC-99, as it stands since the owner decision of 2026-11-30: only macOS gets a Touch ID check key; Windows uses its helper for
 * unlock by Windows Hello only (routes/__tests__/windows-hello.test.ts); on Linux the control plane never starts a helper — no
 * capability, no check key, no unlock wrap, no touch — even when a working helper is there. Decided by the gateway's own OS
 * (`process.platform`), never by the helper's description of itself.
 */
import { describe, it, expect } from 'vitest';
import { PlatformHelper, platformKeysAllowed, checkPolicyFor, CHECK_POLICY, HelperUnavailableError } from '../../lib/platform-helper';
import { PlatformChecks } from '../../lib/platform-checks';

/** A locate() that would hand out a helper: it must never even be called off macOS. */
function countingLocate() {
  const calls = { n: 0 };
  const locate = () => { calls.n++; return { spec: { command: process.execPath, args: ['-e', 'process.exit(1)'], files: [] } }; };
  return { calls, locate };
}

describe('DEC-99: no platform authenticator on Linux; a Touch ID check key only on macOS', () => {
  it('platformKeysAllowed: darwin and win32 (Windows Hello unlock), never Linux', () => {
    expect(platformKeysAllowed('darwin')).toBe(true);
    expect(platformKeysAllowed('win32')).toBe(true);
    for (const p of ['linux', 'freebsd'] as NodeJS.Platform[]) expect(platformKeysAllowed(p)).toBe(false);
  });

  it('the check policy is biometric, with no Windows user-presence path left', () => {
    expect(checkPolicyFor()).toBe(CHECK_POLICY);
    expect(CHECK_POLICY).toBe('biometry-current-set');
  });

  it('win32: no check key can be made in the helper, and the helper is not even asked', async () => {
    const { calls, locate } = countingLocate();
    const host = new PlatformHelper({ platform: 'win32', locate, idleMs: 30 });
    const checks = new PlatformChecks(host);
    expect(await checks.possible()).toMatchObject({ ok: false, code: 'unsupported_platform' });
    await expect(checks.createKey()).rejects.toMatchObject({ code: 'unsupported_platform' });
    expect(calls.n).toBe(0);
    host.close();
  });

  for (const platform of ['linux'] as NodeJS.Platform[]) {
    it(`${platform}: status says unsupported and the helper is never located or started`, async () => {
      const { calls, locate } = countingLocate();
      const host = new PlatformHelper({ platform, locate, idleMs: 30 });
      const s = await host.status();
      expect(s).toMatchObject({ available: false, reason: 'unsupported_platform' });
      expect(calls.n).toBe(0);
      await expect(host.use(async () => 'used')).rejects.toBeInstanceOf(HelperUnavailableError);
      expect(calls.n).toBe(0);
      host.close();
    });

    it(`${platform}: no check key can be made`, async () => {
      const { calls, locate } = countingLocate();
      const host = new PlatformHelper({ platform, locate, idleMs: 30 });
      const checks = new PlatformChecks(host);
      expect(await checks.possible()).toMatchObject({ ok: false, code: 'unsupported_platform' });
      await expect(checks.createKey()).rejects.toMatchObject({ code: 'unsupported_platform' });
      expect(calls.n).toBe(0);
      host.close();
    });
  }
});
