/**
 * One-time start access (DEC-93) through the REAL routers, vault and sessions; only the Authority Server is the
 * stand-in (StubAs: the real routes' shapes, the enrolment code bound to the gateway key it was redeemed with).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { StubAs } from '../../__tests__/helpers/stub-as';
import { bootGateway, call, sessionHeaders, sessionOf, tmpDir, type Reply } from '../../__tests__/helpers/device-rig';
import { CLAIMED_MARKER, NO_ACCOUNT_YET, START_COOKIE, START_HEADER, RESUME_WINDOW_MS } from '../../lib/first-start';
import { DeviceChainStore } from '../../lib/device-chain-store';
import { writeOpener } from '../../../../../bundle/lib/first-start-opener.mjs';

const CLAIM = 'TEST1-CLAIM';
process.env.SUVEREN_FIRST_START_CLAIM = CLAIM;

const open: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => { for (const o of open.splice(0).reverse()) await o.close(); });

const NEW_PW = 'a fresh unlock password';

async function pristine(opts: { enabled?: boolean; dir?: string; asNow?: () => number } = {}) {
  const as = await new StubAs(opts.asNow ? { now: opts.asNow } : {}).listen();
  as.connectAuthorizeRefuses = false; // the browser step of Connect works (the real AS's, signed in)
  open.push(as);
  const dir = opts.dir ?? tmpDir();
  const gw = await bootGateway({ as, dir, fresh: false, ...(opts.enabled === false ? { enabled: false } : {}) });
  open.push(gw);
  return { as, gw, dir };
}

function startSessionOf(r: Reply): { cookie: string; token: string } {
  const set = String(r.headers['set-cookie']?.[0] ?? '');
  const m = new RegExp(`${START_COOKIE}=([^;]+)`).exec(set);
  return { cookie: m?.[1] ?? '', token: String(r.body.startToken ?? '') };
}
const startHeaders = (s: { cookie: string; token: string }): Record<string, string> => ({ cookie: `${START_COOKIE}=${s.cookie}`, [START_HEADER]: s.token });

/** Open a start session and run Connect through the stub's browser step. */
async function connected(w: Awaited<ReturnType<typeof pristine>>) {
  const opened = await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: CLAIM } });
  expect(opened.status).toBe(200);
  const s = startSessionOf(opened);
  const h = startHeaders(s);
  const c = await call(w.gw.port, 'POST', '/auth/start/connect', { headers: h, body: {} });
  expect(c.status).toBe(200);
  const q = Object.fromEntries(new URL(String(c.body.authorizeUrl)).searchParams) as { port: string; state: string; code_challenge: string };
  const back = new URL(w.as.authorize(q)!);
  const cb = await call(w.gw.port, 'GET', `${back.pathname}${back.search}`, {});
  expect(cb.status).toBe(200);
  return { s, h };
}

describe('B6: a start session needs the claim code printed on the terminal', () => {
  it('refuses an open with no code or a wrong one, and accepts the right one', async () => {
    const w = await pristine();
    expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: {} })).status).toBe(403);
    expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: 'WRONG-CODE0' } })).status).toBe(403);
    expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: CLAIM } })).status).toBe(200);
  });
});

describe('DEC-93: a gateway nobody has used starts at Connect, without an account key', () => {
  it('Connect → password → set-up finishes with the enrolment code Connect got, bound to the key now in the vault', async () => {
    const w = await pristine();
    expect((await call(w.gw.port, 'GET', '/auth/start/status')).body).toEqual({ available: true, claimRequired: true, platform: process.platform });
    const { h } = await connected(w);
    const st = await call(w.gw.port, 'GET', '/auth/start/connect/status', { headers: h });
    expect(st.body).toMatchObject({ state: 'ready', account: { email: expect.any(String) } });
    // Claimed: the marker is on disk. Until the password only the claim code may carry this Connect on (a page closed here resumes).
    expect(existsSync(join(w.dir, CLAIMED_MARKER))).toBe(true);
    expect((await call(w.gw.port, 'GET', '/auth/start/status')).body).toEqual({ available: true, claimRequired: true, resume: true, platform: process.platform });

    const pw = await call(w.gw.port, 'POST', '/auth/start/password', { headers: h, body: { password: NEW_PW } });
    expect(pw.status).toBe(200);
    expect(String(pw.headers['set-cookie'])).toContain(`${START_COOKIE}=;`);
    // The vault is bound to the account Connect named (the stub's user u1).
    expect(w.gw.vault.getPasswordAccountId()).toBe('u1');
    const page = sessionHeaders(sessionOf(pw));
    const status = await call(w.gw.port, 'GET', '/auth/device/status', { headers: page });
    expect(status.body).toMatchObject({ setUp: false, preConnected: { email: expect.any(String) } });

    const start = await call(w.gw.port, 'POST', '/auth/device/setup/start', { headers: page, body: {} });
    expect(start.status).toBe(200);
    const fin = await call(w.gw.port, 'POST', '/auth/device/setup/finish', { headers: page, body: { setupId: start.body.setupId } });
    // The stub refuses a genesis whose device key is not the one the enrolment code is bound to: this passing proves
    // the key made before the vault existed is the one the vault signs with.
    expect(fin.status).toBe(200);
    expect(fin.body).toMatchObject({ ok: true, signedIn: true, account: { email: expect.any(String) } });
    expect(w.as.chainEntries()).toHaveLength(1);
    // After the password the start access is gone for good.
    expect((await call(w.gw.port, 'GET', '/auth/start/status')).body).toEqual({ available: false, claimRequired: false, platform: process.platform });
    // The password opens the vault after a restart.
    expect(readFileSync(join(w.dir, 'vault.enc.json'), 'utf-8')).toContain('"password"');
  });

  it('an account that already has a device: the password without a Connect, then the master code or a phone; same setup code, nothing bound, the start access gone', async () => {
    const w = await pristine();
    // No session, or one that is not this gateway's start session: refused, nothing created.
    expect((await call(w.gw.port, 'POST', '/auth/start/password', { body: { password: NEW_PW, withoutConnect: true } })).status).toBe(401);
    expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: 'WRONG-CODE' } })).status).toBe(403);
    expect(w.gw.vault.hasPassword()).toBe(false);
    const h = startHeaders(startSessionOf(await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: CLAIM } })));
    // A Connect open in another tab: it must not claim this gateway after the person went the other way.
    const c = await call(w.gw.port, 'POST', '/auth/start/connect', { headers: h, body: {} });
    const state = new URL(String(c.body.authorizeUrl)).searchParams.get('state')!;
    expect((await call(w.gw.port, 'POST', '/auth/start/password', { headers: h, body: { password: 'short', withoutConnect: true } })).body.code).toBe('password_invalid');
    // Without the flag the password still needs the Connect.
    expect((await call(w.gw.port, 'POST', '/auth/start/password', { headers: h, body: { password: NEW_PW } })).body.code).toBe('connect_not_ready');
    const pw = await call(w.gw.port, 'POST', '/auth/start/password', { headers: h, body: { password: NEW_PW, withoutConnect: true } });
    expect(pw.status, JSON.stringify(pw.body)).toBe(200);
    expect(pw.body).not.toHaveProperty('account');
    expect(w.gw.vault.getPasswordAccountId()).toBe(NO_ACCOUNT_YET);
    const page = sessionHeaders(sessionOf(pw));
    const status = await call(w.gw.port, 'GET', '/auth/device/status', { headers: page });
    expect(status.body).toMatchObject({ setUp: false });
    expect(status.body).not.toHaveProperty('preConnected');
    // Both ways are open now: the computer's own QR for a phone, and the master code (a wrong one is refused as such, not as "locked").
    expect((await call(w.gw.port, 'POST', '/auth/device/recover/start', { headers: page, body: { code: 'not a code' } })).body.code).toBe('recovery_code_invalid');
    // The start access is gone: no second password, no late Connect, no new start session.
    expect((await call(w.gw.port, 'POST', '/auth/start/password', { headers: h, body: { password: NEW_PW, withoutConnect: true } })).status).toBe(401);
    await call(w.gw.port, 'GET', `/connect/callback?state=${state}&code=abc`, { origin: null });
    expect(existsSync(join(w.dir, CLAIMED_MARKER))).toBe(false);
    expect((await call(w.gw.port, 'GET', '/auth/start/status')).body).toMatchObject({ available: false });
    expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: CLAIM } })).status).toBe(409);
  });

  it('a Connect that comes back while the password is set without it claims nothing', async () => {
    const w = await pristine();
    const h = startHeaders(startSessionOf(await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: CLAIM } })));
    const c = await call(w.gw.port, 'POST', '/auth/start/connect', { headers: h, body: {} });
    const q = Object.fromEntries(new URL(String(c.body.authorizeUrl)).searchParams) as { port: string; state: string; code_challenge: string };
    const back = new URL(w.as.authorize(q)!);
    const [pw] = await Promise.all([
      call(w.gw.port, 'POST', '/auth/start/password', { headers: h, body: { password: NEW_PW, withoutConnect: true } }),
      call(w.gw.port, 'GET', `${back.pathname}${back.search}`, {}),
    ]);
    // Either way round there is one outcome: the password without a Connect and no claim, or (the Connect was first) a refusal and a claim.
    expect(existsSync(join(w.dir, CLAIMED_MARKER))).toBe(pw.status !== 200);
    expect(w.gw.vault.hasPassword()).toBe(pw.status === 200);
  });

  it('the password without a Connect is refused on a gateway a Connect already claimed', async () => {
    const w = await pristine();
    const { h } = await connected(w);
    const r = await call(w.gw.port, 'POST', '/auth/start/password', { headers: h, body: { password: NEW_PW, withoutConnect: true } });
    expect(r.status).toBe(409);
    expect(w.gw.vault.hasPassword()).toBe(false);
    expect((await call(w.gw.port, 'POST', '/auth/start/password', { headers: h, body: { password: NEW_PW } })).status).toBe(200);
    expect(w.gw.vault.getPasswordAccountId()).toBe('u1');
  });

  it('the start session reaches nothing but the start routes', async () => {
    const w = await pristine();
    const opened = await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: CLAIM } });
    const h = startHeaders(startSessionOf(opened));
    for (const [m, p] of [
      ['GET', '/auth/device/status'], ['POST', '/auth/device/setup/start'], ['POST', '/auth/password/set'],
      ['POST', '/auth/password/change'], ['GET', '/api/x'], ['GET', '/vault/credentials'], ['POST', '/device-decision/p1/approve'],
    ] as const) {
      const r = await call(w.gw.port, m, p, { headers: h, body: m === 'POST' ? {} : undefined });
      expect([401, 403, 404, 409], `${m} ${p} -> ${r.status}`).toContain(r.status);
      expect(r.status, `${m} ${p}`).not.toBe(200);
    }
    // The start cookie alone (no header token) is not enough, and the header alone neither.
    const s = startSessionOf(opened);
    expect((await call(w.gw.port, 'POST', '/auth/start/connect', { headers: { cookie: `${START_COOKIE}=${s.cookie}` }, body: {} })).status).toBe(401);
    expect((await call(w.gw.port, 'POST', '/auth/start/connect', { headers: { [START_HEADER]: s.token }, body: {} })).status).toBe(401);
  });

  it('a foreign Origin or Host is refused', async () => {
    const w = await pristine();
    expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: CLAIM }, origin: 'http://evil.example' })).status).toBe(403);
    expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: CLAIM }, host: 'evil.example' })).status).toBe(403);
    expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: CLAIM }, origin: null })).status).toBe(403);
  });

  it('once claimed it is refused, also after a restart; another start session cannot go on', async () => {
    const w = await pristine();
    const other = startHeaders(startSessionOf(await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: CLAIM } })));
    await connected(w);
    // Without the claim code nothing opens: not with no code, not with a wrong one.
    expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: {} })).status).toBe(403);
    expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: 'WRONG-CODE0' } })).status).toBe(403);
    // The session opened before the claim is out: it holds no Connect of its own.
    expect((await call(w.gw.port, 'POST', '/auth/start/connect', { headers: other, body: {} })).status).toBe(401);
    expect((await call(w.gw.port, 'POST', '/auth/start/password', { headers: other, body: { password: NEW_PW } })).status).toBe(401);
    expect(w.gw.vault.hasPassword()).toBe(false);
    // Restart before the password: memory is gone, the marker is not; no start access ever again.
    await w.gw.close();
    open.splice(open.indexOf(w.gw), 1);
    const gw2 = await bootGateway({ as: w.as, dir: w.dir, fresh: false });
    open.push(gw2);
    expect((await call(gw2.port, 'GET', '/auth/start/status')).body).toEqual({ available: false, claimRequired: false, platform: process.platform });
    expect((await call(gw2.port, 'POST', '/auth/start/open', { body: { claim: CLAIM } })).status).toBe(409);
  });

  it('a gateway with a vault (a password, or an account key) never offers it', async () => {
    const as = await new StubAs().listen();
    open.push(as);
    const withPw = await bootGateway({ as }); // fresh: a password vault
    open.push(withPw);
    expect((await call(withPw.port, 'GET', '/auth/start/status')).body).toEqual({ available: false, claimRequired: false, platform: process.platform });
    expect((await call(withPw.port, 'POST', '/auth/start/open', { body: { claim: CLAIM } })).status).toBe(409);
    const legacy = await bootGateway({ as, dir: tmpDir(), fresh: false });
    open.push(legacy);
    await legacy.vault.deriveAndSetKey('hap_account_key');
    expect((await call(legacy.port, 'GET', '/auth/start/status')).body).toEqual({ available: false, claimRequired: false, platform: process.platform });
  });

  it('the password step needs the Connect of this session, and a long enough password', async () => {
    const w = await pristine();
    const h = startHeaders(startSessionOf(await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: CLAIM } })));
    expect((await call(w.gw.port, 'POST', '/auth/start/password', { headers: h, body: { password: NEW_PW } })).body).toMatchObject({ code: 'connect_not_ready' });
    const c = await connected(w);
    expect((await call(w.gw.port, 'POST', '/auth/start/password', { headers: c.h, body: { password: 'short' } })).status).toBe(400);
    expect(w.gw.vault.hasPassword()).toBe(false);
  });

  it('with the switch off none of it exists', async () => {
    const w = await pristine({ enabled: false });
    for (const [m, p] of [['GET', '/auth/start/status'], ['POST', '/auth/start/open'], ['POST', '/auth/start/connect']] as const) {
      expect((await call(w.gw.port, m, p, { body: m === 'POST' ? {} : undefined })).status, `${m} ${p}`).toBe(404);
    }
    expect(existsSync(join(w.dir, CLAIMED_MARKER))).toBe(false);
  });
});

describe('A page closed between Connect and the password resumes with the claim code, and only with it', () => {
  it('the claim code opens ONE new start session that takes the Connect over; the earlier one is ended; the password then works', async () => {
    const w = await pristine();
    const first = await connected(w); // the page that connected: its token is gone with the tab
    // Without the code: refused, and nothing changes for the first session's Connect.
    expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: 'WRONG-CODE0' } })).status).toBe(403);
    const reopened = await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: CLAIM } });
    expect(reopened.status).toBe(200);
    expect(reopened.body).toMatchObject({ ok: true, resumed: true });
    const h = startHeaders(startSessionOf(reopened));
    // The new session reads the Connect it took over; the earlier session is out.
    expect((await call(w.gw.port, 'GET', '/auth/start/connect/status', { headers: h })).body).toMatchObject({ state: 'ready', account: { email: expect.any(String) } });
    expect((await call(w.gw.port, 'GET', '/auth/start/connect/status', { headers: first.h })).status).toBe(401);
    expect((await call(w.gw.port, 'POST', '/auth/start/password', { headers: first.h, body: { password: NEW_PW } })).status).toBe(401);
    // A resumed session cannot start a second Connect: the account is bound.
    expect((await call(w.gw.port, 'POST', '/auth/start/connect', { headers: h, body: {} })).status).toBe(409);
    // A third open takes it over again (the same code is the same person); the second session is then out too.
    const third = startHeaders(startSessionOf(await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: CLAIM } })));
    expect((await call(w.gw.port, 'POST', '/auth/start/password', { headers: h, body: { password: NEW_PW } })).status).toBe(401);
    const pw = await call(w.gw.port, 'POST', '/auth/start/password', { headers: third, body: { password: NEW_PW } });
    expect(pw.status).toBe(200);
    expect(w.gw.vault.getPasswordAccountId()).toBe('u1');
    // Done: no start session opens again, with or without the code.
    expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: CLAIM } })).status).toBe(409);
    const page = sessionHeaders(sessionOf(pw));
    const start = await call(w.gw.port, 'POST', '/auth/device/setup/start', { headers: page, body: {} });
    const fin = await call(w.gw.port, 'POST', '/auth/device/setup/finish', { headers: page, body: { setupId: start.body.setupId } });
    expect(fin.status).toBe(200);
    expect(w.as.chainEntries()).toHaveLength(1);
  });
});

describe('A page closed at the master code (or a restart there) carries on with the Connect the start access made', () => {
  async function passwordSet() {
    const w = await pristine();
    const { h } = await connected(w);
    const pw = await call(w.gw.port, 'POST', '/auth/start/password', { headers: h, body: { password: NEW_PW } });
    expect(pw.status).toBe(200);
    return { w, page: sessionHeaders(sessionOf(pw)) };
  }

  it('after a restart and an unlock, set-up still knows the account and finishes with the enrolment code, which was sealed in the vault', async () => {
    const { w, page } = await passwordSet();
    // The master code was shown (set-up started), then the page and the gateway went away.
    expect((await call(w.gw.port, 'POST', '/auth/device/setup/start', { headers: page, body: {} })).status).toBe(200);
    await w.gw.close();
    open.splice(open.indexOf(w.gw), 1);
    const gw2 = await bootGateway({ as: w.as, dir: w.dir, fresh: false });
    open.push(gw2);
    const un = await call(gw2.port, 'POST', '/auth/unlock', { body: { password: NEW_PW } });
    expect(un.status).toBe(200);
    const page2 = sessionHeaders(sessionOf(un));
    const st = await call(gw2.port, 'GET', '/auth/device/status', { headers: page2 });
    expect(st.body).toMatchObject({ setUp: false, setupPending: true, preConnected: { email: expect.any(String) } });
    // The earlier code is gone: cancel, a new one, finish with the kept enrolment code (no second Connect).
    expect((await call(gw2.port, 'POST', '/auth/device/setup/cancel', { headers: page2, body: {} })).status).toBe(200);
    const start = await call(gw2.port, 'POST', '/auth/device/setup/start', { headers: page2, body: {} });
    expect(start.status).toBe(200);
    const fin = await call(gw2.port, 'POST', '/auth/device/setup/finish', { headers: page2, body: { setupId: start.body.setupId } });
    expect(fin.status).toBe(200);
    expect(w.as.chainEntries()).toHaveLength(1);
    // Used: nothing of it is offered again.
    const after = await call(gw2.port, 'GET', '/auth/device/status', { headers: page2 });
    expect(after.body.preConnected).toBeUndefined();
  });

  it('an enrolment code past its end is not offered: set-up begins at its own Connect', async () => {
    const { w, page } = await passwordSet();
    w.gw.clock.t += 16 * 60; // the stub names an end 15 minutes after Connect
    const st = await call(w.gw.port, 'GET', '/auth/device/status', { headers: page });
    expect(st.body.preConnected).toBeUndefined();
  });
});

describe('B6: the code waits in an owner-only file for `suveren-gateway open`, and goes away once no start session can open', () => {
  it('writes first-start-claim, builds the #open= opener for the notification while it waits, keeps it while the Connect can resume, and removes it after the password', async () => {
    const { firstStartFragment } = await import('../../lib/first-start-claim');
    const w = await pristine();
    expect(readFileSync(join(w.dir, 'first-start-claim'), 'utf8')).toBe(CLAIM);
    // The notification's address carries a single-use opener, never the code.
    expect(firstStartFragment(w.dir)).toMatch(/^#open=[A-Za-z0-9_-]{32}$/);
    const { h } = await connected(w);
    expect((await call(w.gw.port, 'GET', '/auth/start/status')).body).toMatchObject({ available: true, resume: true });
    // The notification's address carries a single-use opener, never the code.
    expect(firstStartFragment(w.dir)).toMatch(/^#open=[A-Za-z0-9_-]{32}$/);
    expect((await call(w.gw.port, 'POST', '/auth/start/password', { headers: h, body: { password: NEW_PW } })).status).toBe(200);
    expect(existsSync(join(w.dir, 'first-start-claim'))).toBe(false);
    expect(firstStartFragment(w.dir)).toBe('');
  });

  it('a restart that finds the gateway claimed (nothing left to resume) removes the code', async () => {
    const { firstStartFragment } = await import('../../lib/first-start-claim');
    const w = await pristine();
    await connected(w);
    await w.gw.close();
    open.splice(open.indexOf(w.gw), 1);
    const gw2 = await bootGateway({ as: w.as, dir: w.dir, fresh: false });
    open.push(gw2);
    expect(existsSync(join(w.dir, 'first-start-claim'))).toBe(false);
    expect(firstStartFragment(w.dir)).toBe('');
  });
});

describe('Review fixes: the resume has a firm end, needs an empty vault, and what Connect left is cleared when it cannot be used', () => {
  it('after the resume window the code stops working, its file goes, the earlier session is out, and the start begins anew with a new code', async () => {
    const w = await pristine();
    const first = await connected(w);
    // A real gateway makes a random code; the fixed test code would come back as the new one.
    delete process.env.SUVEREN_FIRST_START_CLAIM;
    w.gw.clock.t += RESUME_WINDOW_MS / 1000 + 1;
    // The old code: refused. The page that connected: out (no password on a dropped Connect).
    expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: CLAIM } })).status).toBe(403);
    expect((await call(w.gw.port, 'POST', '/auth/start/password', { headers: first.h, body: { password: NEW_PW } })).status).toBe(401);
    expect(w.gw.vault.hasPassword()).toBe(false);
    // Nothing was stored here: the gateway is unclaimed again, with a NEW code in the file (never the old one).
    expect(existsSync(join(w.dir, CLAIMED_MARKER))).toBe(false);
    const st = await call(w.gw.port, 'GET', '/auth/start/status');
    expect(st.body).toEqual({ available: true, claimRequired: true, platform: process.platform });
    const fresh = readFileSync(join(w.dir, 'first-start-claim'), 'utf8');
    expect(fresh).toMatch(/^[0-9A-F]{5}-[0-9A-F]{5}$/);
    expect(fresh).not.toBe(CLAIM);
    process.env.SUVEREN_FIRST_START_CLAIM = CLAIM;
  });

  it('a vault that is not empty any more (an account key) is never offered as a resume', async () => {
    const w = await pristine();
    await connected(w);
    await w.gw.vault.deriveAndSetKey('hap_account_key');
    expect((await call(w.gw.port, 'GET', '/auth/start/status')).body).toEqual({ available: false, claimRequired: false, platform: process.platform });
    expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: CLAIM } })).status).toBe(409);
  });

  it('an enrolment code the Authority Server refuses as expired is cleared: set-up then begins at its own Connect', async () => {
    let asT = Math.floor(Date.now() / 1000);
    const w = await pristine({ asNow: () => asT });
    const { h } = await connected(w);
    const pw = await call(w.gw.port, 'POST', '/auth/start/password', { headers: h, body: { password: NEW_PW } });
    const page = sessionHeaders(sessionOf(pw));
    const start = await call(w.gw.port, 'POST', '/auth/device/setup/start', { headers: page, body: {} });
    asT += 16 * 60; // the Authority Server's clock passes the code's end; the gateway's does not
    const fin = await call(w.gw.port, 'POST', '/auth/device/setup/finish', { headers: page, body: { setupId: start.body.setupId } });
    expect(fin.status).toBe(409);
    expect(fin.body).toMatchObject({ code: 'setup_refused', asCode: 'ENROLMENT_CODE_EXPIRED' });
    expect((await call(w.gw.port, 'GET', '/auth/device/status', { headers: page })).body.preConnected).toBeUndefined();
  });

  it('a computer set up another way (pairing, recovery: a stored chain) clears what Connect left', async () => {
    const w = await pristine();
    const { h } = await connected(w);
    const pw = await call(w.gw.port, 'POST', '/auth/start/password', { headers: h, body: { password: NEW_PW } });
    const page = sessionHeaders(sessionOf(pw));
    expect((await call(w.gw.port, 'GET', '/auth/device/status', { headers: page })).body.preConnected).toBeDefined();
    new DeviceChainStore(w.gw.vault).create({ v: 1, rootDid: 'did:key:z6MkTest', keyId: 'k'.repeat(43), head: { seq: 0, hash: `sha256:${'a'.repeat(64)}` }, asUrl: w.as.url, label: 'Mac', setUpAt: 1 } as never);
    await call(w.gw.port, 'GET', '/auth/device/status', { headers: page });
    expect(w.gw.vault.getSecretSlot('firstStartHandover')).toBeNull();
  });
});

describe('Second review: openers instead of the code in addresses, the window follows the enrolment code, a password is never cut', () => {
  it('a single-use opener opens (and resumes) like the code: once, while a code waits, until its end; gone after the password', async () => {
    const w = await pristine();
    const t1 = writeOpener(w.dir, 120_000);
    expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: { opener: t1 } })).status).toBe(200);
    expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: { opener: t1 } })).status).toBe(403);
    expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: { opener: 'x'.repeat(32) } })).status).toBe(403);
    await connected(w);
    const t2 = writeOpener(w.dir, 120_000);
    const resumed = await call(w.gw.port, 'POST', '/auth/start/open', { body: { opener: t2 } });
    expect(resumed.body).toMatchObject({ ok: true, resumed: true });
    const h = startHeaders(startSessionOf(resumed));
    const t3 = writeOpener(w.dir, 120_000);
    expect((await call(w.gw.port, 'POST', '/auth/start/password', { headers: h, body: { password: NEW_PW } })).status).toBe(200);
    expect(existsSync(join(w.dir, 'first-start-openers'))).toBe(false);
    expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: { opener: t3 } })).status).toBe(409);
  });

  it('the window is the enrolment code\'s life less the margin (9.5 minutes with a 15-minute code), not longer', async () => {
    const w = await pristine();
    await connected(w);
    w.gw.clock.t += 9 * 60;
    expect((await call(w.gw.port, 'GET', '/auth/start/status')).body).toMatchObject({ resume: true });
    w.gw.clock.t += 31;
    expect((await call(w.gw.port, 'GET', '/auth/start/status')).body.resume).toBeUndefined();
  });

  it('the window ending while the password is being set does not cut it: the password is set and set-up goes on', async () => {
    const w = await pristine();
    const { h } = await connected(w);
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const orig = w.gw.vault.createWithPassword.bind(w.gw.vault);
    w.gw.vault.createWithPassword = async (...a: Parameters<typeof orig>) => { await gate; return orig(...a); };
    const pending = call(w.gw.port, 'POST', '/auth/start/password', { headers: h, body: { password: NEW_PW } });
    await new Promise(r => setTimeout(r, 50));
    w.gw.clock.t += RESUME_WINDOW_MS / 1000 + 60;
    // A status call in the middle (what a second tab or the page would do) must not end the window under the password.
    await call(w.gw.port, 'GET', '/auth/start/status');
    release();
    const pw = await pending;
    expect(pw.status).toBe(200);
    expect(w.gw.vault.hasPassword()).toBe(true);
    const page = sessionHeaders(sessionOf(pw));
    expect((await call(w.gw.port, 'GET', '/auth/device/status', { headers: page })).body).toMatchObject({ preConnected: { email: expect.any(String) } });
  });
});

describe('Third review: openers die with their code; the window is read from the enrolment code; a failed password keeps the window', () => {
  it('A7-7: wrong codes from any local program slow the code down; they never replace it or throw the openers away', async () => {
    delete process.env.SUVEREN_FIRST_START_CLAIM;
    try {
      const w = await pristine();
      const before = readFileSync(join(w.dir, 'first-start-claim'), 'utf8');
      const t = writeOpener(w.dir, 120_000);
      for (let i = 0; i < 7; i++) await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: 'WRONG-CODE0' } });
      expect(readFileSync(join(w.dir, 'first-start-claim'), 'utf8')).toBe(before);
      // during the wait even the right code is not compared
      const locked = await call(w.gw.port, 'POST', '/auth/start/open', { body: { claim: before.trim() } });
      expect(locked.status).toBe(429);
      expect(locked.body).toMatchObject({ code: 'too_many_attempts', retryAfterSeconds: expect.any(Number) });
      // the person's opener still opens the start
      expect((await call(w.gw.port, 'POST', '/auth/start/open', { body: { opener: t } })).status).toBe(200);
    } finally { process.env.SUVEREN_FIRST_START_CLAIM = CLAIM; }
  });

  it('a restart while still unclaimed: the openers made before it do not open the new start', async () => {
    const w = await pristine();
    const t = writeOpener(w.dir, 120_000);
    await w.gw.close();
    open.splice(open.indexOf(w.gw), 1);
    const gw2 = await bootGateway({ as: w.as, dir: w.dir, fresh: false });
    open.push(gw2);
    expect((await call(gw2.port, 'POST', '/auth/start/open', { body: { opener: t } })).status).toBe(403);
  });

  it('the timer ends the window at the enrolment code\'s end less the margin, with nobody asking (a 32-second code: 2 s)', async () => {
    try {
      const w = await pristine();
      w.as.connectEnrolmentTtlS = 32;
      await connected(w);
      delete process.env.SUVEREN_FIRST_START_CLAIM; // the next code is a random one
      const before = readFileSync(join(w.dir, 'first-start-claim'), 'utf8');
      await new Promise(r => setTimeout(r, 3000));
      // No request in between: only the timer can have ended it.
      expect(existsSync(join(w.dir, CLAIMED_MARKER))).toBe(false);
      expect(readFileSync(join(w.dir, 'first-start-claim'), 'utf8')).not.toBe(before);
    } finally { process.env.SUVEREN_FIRST_START_CLAIM = CLAIM; }
  });

  it('a password that fails to be set leaves the window running: its timer still ends it', async () => {
    try {
      const w = await pristine();
      w.as.connectEnrolmentTtlS = 32;
      const { h } = await connected(w);
      delete process.env.SUVEREN_FIRST_START_CLAIM; // the next code is a random one
      const before = readFileSync(join(w.dir, 'first-start-claim'), 'utf8');
      const orig = w.gw.vault.createWithPassword.bind(w.gw.vault);
      w.gw.vault.createWithPassword = async () => { throw new Error('disk full'); };
      expect((await call(w.gw.port, 'POST', '/auth/start/password', { headers: h, body: { password: NEW_PW } })).status).toBe(409);
      w.gw.vault.createWithPassword = orig;
      await new Promise(r => setTimeout(r, 3000));
      expect(existsSync(join(w.dir, CLAIMED_MARKER))).toBe(false);
      expect(readFileSync(join(w.dir, 'first-start-claim'), 'utf8')).not.toBe(before);
    } finally { process.env.SUVEREN_FIRST_START_CLAIM = CLAIM; }
  });
});

