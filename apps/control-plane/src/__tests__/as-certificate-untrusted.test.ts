/**
 * An Authority Server whose certificate comes from a CA this computer does not trust (a company CA never added) must not read
 * as "check your internet connection". Real HTTPS server, real fetch, no mocks: the failure is named in gateway.log and the
 * answer carries `certificate`, which Connect turns into its own code (`as_certificate`).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkAsKeyBeforeLogin } from '../routes/auth';
import { DeviceAsClient, AsUnreachableError } from '../lib/device-as-client';
import { signInFailedReason } from '../lib/session-reasons';
import { createAsKeyCheck } from '../lib/device-as-trust';

const dir = mkdtempSync(join(tmpdir(), 'as-untrusted-'));
let server: Server;
let url: string;

beforeAll(async () => {
  delete process.env.NODE_EXTRA_CA_CERTS;
  const key = join(dir, 'k.pem'), cert = join(dir, 'c.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_req, res) => res.end('{}'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });

describe('an untrusted Authority Server certificate', () => {
  it('the key check says so, with the fix, in the log and in its answer', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await checkAsKeyBeforeLogin(url, dir);
    expect(r).toMatchObject({ ok: false, error: 'as_unreachable', certificate: true });
    const logged = log.mock.calls.map((c) => String(c[0])).join('\n');
    log.mockRestore();
    expect(logged).toMatch(/certificate/i);
    expect(logged).toMatch(/config set ca-file/);
    expect(logged).toMatch(/CaFile/);
  });

  it('a call made as the device flags it too', async () => {
    const c = new DeviceAsClient({ asUrl: url, pinning: () => ({ enforce: false }) });
    const err = await c.call('GET', '/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AsUnreachableError);
    expect((err as AsUnreachableError).certificate).toBe(true);
  });

  it('a server that is simply not there is NOT called a certificate problem', async () => {
    const c = new DeviceAsClient({ asUrl: 'https://127.0.0.1:1', pinning: () => ({ enforce: false }) });
    const err = await c.call('GET', '/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AsUnreachableError);
    expect((err as AsUnreachableError).certificate).toBe(false);
  });

  it('sign-in and unlock get the same code, and it stays a transient failure', async () => {
    const { DeviceSignin } = await import('../lib/device-signin');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const checkAs = createAsKeyCheck(url, dir, checkAsKeyBeforeLogin, () => {});
    const si = new DeviceSignin({ vault: { isUnlocked: () => true, onLocked: () => {} }, checkAs, log: () => {} } as never);
    const r = await (si as unknown as { performSignIn(ref: unknown, o: unknown): Promise<{ ok: boolean; code: string; transient: boolean }> })
      .performSignIn({ rootDid: 'd', keyId: 'k', head: { seq: 0, hash: 'h' } }, { storeHead: false });
    log.mockRestore();
    expect(r).toMatchObject({ ok: false, code: 'as_certificate', transient: true });
    expect(signInFailedReason({ code: 'as_certificate' })).toBe('reconnecting');
  });
});
