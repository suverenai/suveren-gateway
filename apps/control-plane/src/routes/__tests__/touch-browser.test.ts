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
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StubAs } from '../../__tests__/helpers/stub-as';
import { bootGateway, call, sessionHeaders, sessionOf, browserHeaders, withBrowser, touchBrowserOf, tmpDir, PW, type GatewayRig, type TouchBrowser } from '../../__tests__/helpers/device-rig';
import { PlatformHelper } from '../../lib/platform-helper';
import { TouchBrowsers, TOUCH_BROWSER_IDLE_MS, TOUCH_BROWSER_MAX } from '../../lib/touch-browsers';
import { writeOpener, OPENER_TTL_MS, TOUCH_OPENER_DIR } from '../../../../../bundle/lib/first-start-opener.mjs';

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

async function boot(as: StubAs, dir: string, platform: PlatformHelper, opensPageSession?: boolean): Promise<GatewayRig> {
  const gw = await bootGateway({ as, dir, fresh: !existsSync(join(dir, 'vault.enc.json')), platform, ...(opensPageSession === undefined ? {} : { opensPageSession }) });
  open.push(gw);
  return gw;
}

/** A gateway whose person turned Touch ID unlock on in their browser; returns that browser's secrets. Then a restart: locked. */
async function touchOn(platform: 'darwin' | 'win32' = 'darwin', opensPageSession?: boolean) {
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
  const gw = await boot(as, dir, fakeHost(platform), opensPageSession);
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
  it('a touch sign-in sends the touch cookie again (its 30 days restart in the browser too)', async () => {
    const { gw, browser } = await touchOn();
    const own = await call(gw.port, 'POST', '/auth/unlock/platform', { body: {}, headers: browserHeaders(browser, gw.port) });
    const c = (own.headers['set-cookie'] ?? []).map(String).find(x => x.startsWith(`suveren_touch_${gw.port}=`));
    expect(c).toContain(`=${browser.cookie};`);
    expect(c).toMatch(/Path=\/auth; Max-Age=2592000; HttpOnly; SameSite=Strict/);
  });

  // Owner decision 2026-12-28 (DEC-92, option E): a browser's trust lasts 30 days WITHOUT USE, not 30 days since the last
  // password. Pinned through the real route: touch sign-ins alone keep a browser past 30 days from its password; 30 days
  // without any sign-in there and the touch is refused before a prompt.
  it('30 days without use, not 30 days since the password: touch sign-ins alone keep the browser trusted (DEC-92)', async () => {
    const { gw, browser, prompts } = await touchOn();
    const DAY = 24 * 60 * 60 * 1000;
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    try {
      const touch = () => call(gw.port, 'POST', '/auth/unlock/platform', { body: {}, headers: browserHeaders(browser, gw.port) });
      vi.setSystemTime(Date.now() + 25 * DAY);
      expect((await touch()).body).toMatchObject({ unlocked: true, sessionOpened: true });
      vi.setSystemTime(Date.now() + 25 * DAY); // 50 days after the password, 25 after the last use
      expect((await touch()).body).toMatchObject({ unlocked: true, sessionOpened: true });
      const before = prompts();
      vi.setSystemTime(Date.now() + 30 * DAY + 1000); // 30 days without use
      expect((await touch()).body).toMatchObject({ code: 'touch_not_here' });
      expect(prompts()).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the cookie of one browser with the key of another is not a browser', async () => {
    const { gw, browser, prompts } = await touchOn();
    const other = sessionOf(await call(gw.port, 'POST', '/auth/unlock', { body: { password: PW } })).touch!;
    const mixed = await call(gw.port, 'POST', '/auth/unlock/platform', { body: {}, headers: { cookie: browserHeaders(browser, gw.port).cookie, 'x-suveren-touch-browser': other.key } });
    expect(mixed.body).toMatchObject({ code: 'touch_not_here' });
    expect(prompts()).toBe(0);
  });

  it('typing the password again in the same browser keeps its pair and does not fill the list', async () => {
    const { gw, dir, browser } = await touchOn();
    const n = new TouchBrowsers(dir).count();
    for (let i = 0; i < 3; i++) {
      const again = sessionOf(await call(gw.port, 'POST', '/auth/unlock', { body: { password: PW }, headers: browserHeaders(browser, gw.port) }));
      expect(again.touch).toEqual(browser);
    }
    // A browser that lost only its key (storage cleared, cookie kept) gets a new pair; its old entry goes.
    const fresh = sessionOf(await call(gw.port, 'POST', '/auth/unlock', { body: { password: PW }, headers: { cookie: browserHeaders(browser, gw.port).cookie } })).touch!;
    expect(fresh.key).not.toBe(browser.key);
    expect(new TouchBrowsers(dir).count()).toBe(n);
  });

  it('with the constant off (the vault alone) a stranger cannot make the prompt appear either', async () => {
    const { gw, prompts, browser } = await touchOn('darwin', false);
    expect((await call(gw.port, 'POST', '/auth/unlock/platform', { body: {} })).body).toMatchObject({ code: 'touch_not_here' });
    expect(prompts()).toBe(0);
    expect((await call(gw.port, 'POST', '/auth/unlock/platform', { body: {}, headers: browserHeaders(browser, gw.port) })).body).toMatchObject({ unlocked: true, sessionOpened: false });
  });

  it('clear() forgets every browser (used by the first password, a password change and turning Touch ID off)', async () => {
    const dir = tmpDir();
    const tb = new TouchBrowsers(dir);
    const old = tb.issue(4000);
    expect(tb.knows({ cookie: old.setCookie.split(';')[0].split('=')[1], key: old.key })).toBe(true);
    tb.clear();
    expect(tb.knows({ cookie: old.setCookie.split(';')[0].split('=')[1], key: old.key })).toBe(false);
  });
});

describe('the store of browsers (lib/touch-browsers.ts)', () => {
  const pair = (b: { setCookie: string; key: string }) => ({ cookie: b.setCookie.split(';')[0].split('=')[1], key: b.key });

  it('30 days without use and the browser is gone; use restarts the 30 days', () => {
    let t = 1_000_000;
    const tb = new TouchBrowsers(tmpDir(), () => t);
    const a = pair(tb.issue(4000));
    t += TOUCH_BROWSER_IDLE_MS - 1;
    expect(tb.renew(a)).toBe(true);
    t += TOUCH_BROWSER_IDLE_MS - 1;
    expect(tb.knows(a)).toBe(true);
    t += 2;
    expect(tb.knows(a)).toBe(false);
  });

  it(`at most ${TOUCH_BROWSER_MAX} browsers: the one used longest ago goes`, () => {
    let t = 1;
    const tb = new TouchBrowsers(tmpDir(), () => t);
    const all = Array.from({ length: TOUCH_BROWSER_MAX + 1 }, () => { t += 1; return pair(tb.issue(4000)); });
    expect(tb.count()).toBe(TOUCH_BROWSER_MAX);
    expect(tb.knows(all[0])).toBe(false);
    expect(tb.knows(all[TOUCH_BROWSER_MAX])).toBe(true);
  });

  it('an unreadable store knows no browser (a touch is not asked for; the password still works)', () => {
    const dir = tmpDir();
    const tb = new TouchBrowsers(dir);
    const a = pair(tb.issue(4000));
    writeFileSync(join(dir, 'touch-browsers.json'), '{ not json');
    expect(tb.knows(a)).toBe(false);
  });

  // A read-only folder: not on Windows (chmod does not stop writes there), not as root.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a clear that cannot be written still forgets every browser in this process', () => {
    const dir = tmpDir();
    const tb = new TouchBrowsers(dir);
    const a = pair(tb.issue(4000));
    chmodSync(dir, 0o500);
    try {
      expect(() => tb.clear()).toThrow();
      expect(tb.knows(a)).toBe(false);
    } finally { chmodSync(dir, 0o700); }
    const b = pair(tb.issue(4000));
    expect(tb.knows(b)).toBe(true);
  });
});

// After the update to 0.59 no browser is known yet (touch-browsers.json does not exist): every browser needs the password
// once. A person who only ever used Touch ID and forgot the password had no way back in: the touch was refused before a
// prompt, the master-code recovery and the password change need a page session, reset-data needs the password. The way
// back: a single-use opener that only this OS user can make (a file in the owner-only data folder), carried in the
// address by `suveren-gateway open` and the "unlock me" notification. Another OS user (the case of finding 1b) cannot
// make one, so it still gets no prompt.
describe('after the update: Touch ID still opens the page from `suveren-gateway open` or the notification (no password)', () => {
  /** Touch ID on, then the update: the gateway restarts and knows no browser. */
  async function afterUpdate() {
    const t = await touchOn();
    rmSync(join(t.dir, 'touch-browsers.json'), { force: true });
    await t.gw.close();
    open.splice(open.indexOf(t.gw), 1);
    const gw = await boot(t.as, t.dir, fakeHost());
    expect(gw.vault.isUnlocked()).toBe(false);
    return { ...t, gw, prompts: promptCounter(gw) };
  }

  it('locked out before the fix: a fresh browser gets no Touch ID, and nothing else opens the page without the password', async () => {
    const { gw, prompts } = await afterUpdate();
    expect((await call(gw.port, 'GET', '/auth/platform/status')).body).toMatchObject({ unlockEnabled: true, touchHere: false });
    expect((await call(gw.port, 'POST', '/auth/unlock/platform', { body: {} })).body).toMatchObject({ code: 'touch_not_here' });
    expect((await call(gw.port, 'POST', '/auth/device/recover/start', { body: { code: 'x' } })).status).toBe(401);
    expect(prompts()).toBe(0);
  });

  it('an opener made in the data folder lets this browser touch once: the page opens and the browser is known from then on', async () => {
    const { gw, dir, prompts } = await afterUpdate();
    const opener = writeOpener(dir, OPENER_TTL_MS, Date.now(), TOUCH_OPENER_DIR);
    const r = await call(gw.port, 'POST', '/auth/unlock/platform', { body: { opener } });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ ok: true, unlocked: true, sessionOpened: true });
    expect(prompts()).toBe(1);
    const session = sessionOf(r);
    expect((await call(gw.port, 'GET', '/auth/platform/capabilities', { headers: sessionHeaders(session) })).status).toBe(200);
    // The browser got its two secrets: the next touch needs no opener.
    const b = session.touch!;
    expect(b).toBeTruthy();
    expect((await call(gw.port, 'GET', '/auth/platform/status', { headers: browserHeaders(b, gw.port) })).body).toMatchObject({ touchHere: true });
    const again = await call(gw.port, 'POST', '/auth/unlock/platform', { body: {}, headers: browserHeaders(b, gw.port) });
    expect(again.body).toMatchObject({ ok: true, sessionOpened: true });
  });

  it('the opener is single-use, checked before any prompt, and a made-up or expired one gets no prompt', async () => {
    const { gw, dir, prompts } = await afterUpdate();
    const opener = writeOpener(dir, OPENER_TTL_MS, Date.now(), TOUCH_OPENER_DIR);
    expect((await call(gw.port, 'POST', '/auth/unlock/platform', { body: { opener } })).status).toBe(200);
    const used = prompts();
    // Used up: a second caller with the same opener (one that read the address) gets nothing.
    const replay = await call(gw.port, 'POST', '/auth/unlock/platform', { body: { opener } });
    expect(replay.body).toMatchObject({ code: 'touch_not_here' });
    expect(replay.body.sessionToken).toBeUndefined();
    // Made up (any program can send a string), or expired.
    expect((await call(gw.port, 'POST', '/auth/unlock/platform', { body: { opener: 'A'.repeat(32) } })).body).toMatchObject({ code: 'touch_not_here' });
    const old = writeOpener(dir, 1_000, Date.now() - 60_000, TOUCH_OPENER_DIR);
    expect((await call(gw.port, 'POST', '/auth/unlock/platform', { body: { opener: old } })).body).toMatchObject({ code: 'touch_not_here' });
    // A first-start opener (another folder, another purpose) is not a touch opener.
    const start = writeOpener(dir);
    expect((await call(gw.port, 'POST', '/auth/unlock/platform', { body: { opener: start } })).body).toMatchObject({ code: 'touch_not_here' });
    expect(prompts()).toBe(used);
  });

  it("another user's made-up openers neither prompt nor use up the person's attempts", async () => {
    const { gw, dir, prompts } = await afterUpdate();
    for (let i = 0; i < 12; i++) {
      const r = await call(gw.port, 'POST', '/auth/unlock/platform', { body: { opener: `${'B'.repeat(30)}${String(i).padStart(2, '0')}` } });
      expect(r.status).toBe(403);
    }
    expect(prompts()).toBe(0);
    const opener = writeOpener(dir, OPENER_TTL_MS, Date.now(), TOUCH_OPENER_DIR);
    expect((await call(gw.port, 'POST', '/auth/unlock/platform', { body: { opener } })).body).toMatchObject({ ok: true, sessionOpened: true });
  });

  it('a known browser that sends an opener does not use it up; turning Touch ID off forgets every opener', async () => {
    const { gw, dir, browser } = await touchOn();
    const opener = writeOpener(dir, OPENER_TTL_MS, Date.now(), TOUCH_OPENER_DIR);
    const own = await call(gw.port, 'POST', '/auth/unlock/platform', { body: { opener }, headers: browserHeaders(browser, gw.port) });
    expect(own.body).toMatchObject({ ok: true, sessionOpened: true });
    expect(existsSync(join(dir, TOUCH_OPENER_DIR))).toBe(true);
    expect(readdirSync(join(dir, TOUCH_OPENER_DIR))).toHaveLength(1);
    const s = sessionOf(own);
    const off = await call(gw.port, 'POST', '/auth/platform/disable', { headers: withBrowser(sessionHeaders(s), browser, gw.port), body: { password: PW } });
    expect(off.status).toBeLessThan(300);
    expect(existsSync(join(dir, TOUCH_OPENER_DIR))).toBe(false);
  });

  it('a touch opener does not open a first start', async () => {
    const { gw, dir } = await afterUpdate();
    const opener = writeOpener(dir, OPENER_TTL_MS, Date.now(), TOUCH_OPENER_DIR);
    const r = await call(gw.port, 'POST', '/auth/start/open', { body: { opener } });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.body.startToken).toBeUndefined();
  });
});
