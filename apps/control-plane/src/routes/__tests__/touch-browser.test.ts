/**
 * Security review 2026-12, finding 1b: a touch must open a page session only for the person's own browser.
 *
 * Before: `POST /auth/unlock/platform` checked only Host and Origin (request headers any program can set). Any program
 * that reached 127.0.0.1 on the page's port, also one of another OS user, made the prompt appear, and the person's
 * habitual touch handed THAT program a page session (cookie and token in the answer).
 * Now: only a browser that signed in here with the password before (its HttpOnly cookie AND the key the page keeps)
 * may ask; anyone else is refused before a prompt appears. Through the REAL routers, vault, page sessions and the
 * fake helper process (a real touch cannot be automated). A spy on the vault's two touch calls counts the prompts.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StubAs } from '../../__tests__/helpers/stub-as';
import { bootGateway, call, sessionHeaders, sessionOf, browserHeaders, withBrowser, touchBrowserOf, tmpDir, PW, type GatewayRig, type TouchBrowser } from '../../__tests__/helpers/device-rig';
import { PlatformHelper } from '../../lib/platform-helper';

const FAKE = fileURLToPath(new URL('../../../../../packages/unlock-helper/test/fake-helper.mjs', import.meta.url));

const hosts: PlatformHelper[] = [];
const open: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  for (const o of open.splice(0).reverse()) await o.close();
  for (const h of hosts.splice(0)) h.close();
  vi.restoreAllMocks();
});

/** The fake helper as the macOS helper (Touch ID) or as the Windows helper (Windows Hello, as windows-hello.test.ts has it). */
function fakeHost(platform: 'darwin' | 'win32' = 'darwin'): PlatformHelper {
  const env = platform === 'win32' ? { ...process.env, FAKE_PLATFORM: 'windows', FAKE_BIOMETRY: '0' } : { ...process.env };
  const h = new PlatformHelper({ platform, ...(platform === 'win32' ? { arch: 'x64' } : {}), locate: () => ({ spec: { command: process.execPath, args: [FAKE], env, files: [] } }), idleMs: 30, touchTimeoutMs: 20_000 });
  hosts.push(h);
  return h;
}
/** How often the gateway asked the helper for a touch (the vault's two ways to ask: unlock, or verify on an open vault). */
function promptCounter(gw: GatewayRig): () => number {
  const a = vi.spyOn(gw.vault, 'unlockWithPlatform');
  const b = vi.spyOn(gw.vault, 'verifyWithPlatform');
  return () => a.mock.calls.length + b.mock.calls.length;
}

async function boot(as: StubAs, dir: string, platform: PlatformHelper): Promise<GatewayRig> {
  const gw = await bootGateway({ as, dir, fresh: !existsSync(join(dir, 'vault.enc.json')), platform });
  open.push(gw);
  return gw;
}

/** A gateway whose person turned Touch ID unlock on in their browser; returns that browser's secrets. Then a restart: locked. */
async function touchOn(platform: 'darwin' | 'win32' = 'darwin') {
  const as = await new StubAs().listen();
  open.push(as);
  const dir = tmpDir();
  const gw1 = await boot(as, dir, fakeHost(platform));
  const s = await gw1.unlock();
  const en = await call(gw1.port, 'POST', '/auth/platform/enable', { headers: withBrowser(sessionHeaders(s), s.touch, gw1.port), body: { password: PW } });
  expect(en.status).toBe(200);
  const browser = (touchBrowserOf(en) ?? s.touch) as TouchBrowser;
  await gw1.close();
  open.splice(open.indexOf(gw1), 1);
  const gw = await boot(as, dir, fakeHost(platform));
  expect(gw.vault.isUnlocked()).toBe(false);
  return { as, dir, gw, browser, prompts: promptCounter(gw) };
}

describe('a touch opens the page only for a browser that signed in with the password (finding 1b)', () => {
  for (const platform of ['darwin', 'win32'] as const) {
    const name = platform === 'darwin' ? 'Touch ID' : 'Windows Hello';

    it(`${name}: the reported attack — a program with only Host and Origin headers gets no page session from a touch`, async () => {
      const { gw, prompts } = await touchOn(platform);
      const r = await call(gw.port, 'POST', '/auth/unlock/platform', { body: {} });   // what curl sends
      expect(r.body.sessionToken).toBeUndefined();
      expect(String(r.headers['set-cookie'] ?? '')).not.toMatch(/suveren_page_session=/);
      expect(gw.sessions.count()).toBe(0);
      expect(prompts()).toBe(0);                                                       // and the person was not even asked
    });

    it(`${name}: a password sign-in gives the browser its touch secrets`, async () => {
      const { browser } = await touchOn(platform);
      expect(browser?.cookie).toBeTruthy();
      expect(browser?.key).toBeTruthy();
    });

    it(`${name}, locked vault: a caller without the browser's secrets gets no prompt and no session; the person's browser does`, async () => {
      const { gw, prompts, browser } = await touchOn(platform);
      const before = prompts();

      // Any local program (curl sets Host and Origin): refused before a prompt, nothing opened.
      const stranger = await call(gw.port, 'POST', '/auth/unlock/platform', { body: {} });
      expect(stranger.status).toBe(403);
      expect(stranger.body).toMatchObject({ code: 'touch_not_here' });
      expect(stranger.body.sessionToken).toBeUndefined();
      expect(String(stranger.headers['set-cookie'] ?? '')).not.toMatch(/suveren_page_session=/);
      expect(prompts()).toBe(before);
      expect(gw.vault.isUnlocked()).toBe(false);
      expect(gw.sessions.count()).toBe(0);

      // Half of the secrets is not enough: the cookie alone (a server on another port of localhost receives it) ...
      const cookieOnly = await call(gw.port, 'POST', '/auth/unlock/platform', { body: {}, headers: { cookie: browserHeaders(browser, gw.port).cookie } });
      expect(cookieOnly.body).toMatchObject({ code: 'touch_not_here' });
      // ... and the key alone (script on the page could read it) neither.
      const keyOnly = await call(gw.port, 'POST', '/auth/unlock/platform', { body: {}, headers: { 'x-suveren-touch-browser': browser.key } });
      expect(keyOnly.body).toMatchObject({ code: 'touch_not_here' });
      expect(prompts()).toBe(before);

      // The status the page reads says so, without opening anything.
      expect((await call(gw.port, 'GET', '/auth/platform/status')).body).toMatchObject({ unlockEnabled: true, touchHere: false });
      expect((await call(gw.port, 'GET', '/auth/platform/status', { headers: browserHeaders(browser, gw.port) })).body).toMatchObject({ unlockEnabled: true, touchHere: true });

      // The person's browser: one touch, the vault opens and the page has its session (DEC-92 kept).
      const own = await call(gw.port, 'POST', '/auth/unlock/platform', { body: {}, headers: browserHeaders(browser, gw.port) });
      expect(own.status).toBe(200);
      expect(own.body).toMatchObject({ ok: true, unlocked: true, sessionOpened: true });
      expect(prompts()).toBe(before + 1);
      expect(gw.vault.isUnlocked()).toBe(true);
      const session = sessionOf(own);
      expect((await call(gw.port, 'GET', '/auth/platform/capabilities', { headers: sessionHeaders(session) })).status).toBe(200);
    });

    it(`${name}, open vault: a caller without the browser's secrets cannot get a session from a touch either`, async () => {
      const { gw, prompts, browser } = await touchOn(platform);
      await gw.unlock(browser);                 // the vault is open (the person signed in in their browser)
      const before = prompts();
      const sessions = gw.sessions.count();
      const stranger = await call(gw.port, 'POST', '/auth/unlock/platform', { body: {} });
      expect(stranger.status).toBe(403);
      expect(stranger.body).toMatchObject({ code: 'touch_not_here' });
      expect(stranger.body.sessionToken).toBeUndefined();
      expect(prompts()).toBe(before);
      expect(gw.sessions.count()).toBe(sessions);
      // The person's browser, after its page session ended (a reload, idle): a touch brings the page back.
      const own = await call(gw.port, 'POST', '/auth/unlock/platform', { body: {}, headers: browserHeaders(browser, gw.port) });
      expect(own.body).toMatchObject({ ok: true, sessionOpened: true });
    });
  }

  it('turning Touch ID unlock off forgets every browser; changing the password keeps only the browser it was typed in', async () => {
    const { gw, dir, browser } = await touchOn();
    const s = await gw.unlock(browser);
    const file = join(dir, 'touch-browsers.json');
    expect(existsSync(file)).toBe(true);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o077).toBe(0);
    expect(readFileSync(file, 'utf-8')).not.toContain(browser.cookie);   // hashes only
    expect(readFileSync(file, 'utf-8')).not.toContain(browser.key);

    // A second browser signs in with the password.
    const other = sessionOf(await call(gw.port, 'POST', '/auth/unlock', { body: { password: PW } })).touch!;
    expect(other.key).not.toBe(browser.key);
    const status = (b: TouchBrowser) => call(gw.port, 'GET', '/auth/platform/status', { headers: browserHeaders(b, gw.port) }).then(r => r.body.touchHere);
    expect(await status(other)).toBe(true);
    // The person changes the password in the first browser: the other one must type it once again.
    const NEW = 'another long password';
    const ch = await call(gw.port, 'POST', '/auth/password/change', { headers: withBrowser(sessionHeaders(s), browser, gw.port), body: { currentPassword: PW, newPassword: NEW } });
    expect(ch.status).toBe(200);
    const kept = touchBrowserOf(ch);
    expect(kept).toBeTruthy();
    expect(await status(other)).toBe(false);
    expect(await status(kept!)).toBe(true);
    // Touch ID unlock off: no browser may ask for a touch any more.
    const off = await call(gw.port, 'POST', '/auth/platform/disable', { headers: withBrowser(sessionHeaders(s), kept, gw.port), body: { password: NEW } });
    expect(off.status).toBeLessThan(300);
    expect(await status(kept!)).toBe(false);
  });
});
