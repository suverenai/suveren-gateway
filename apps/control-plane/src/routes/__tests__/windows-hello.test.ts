/**
 * Windows Hello for convenience (owner decision 2026-11-30, "Option 1"): on Windows the check key stays the password check key; the
 * helper holds only the unlock wrap (unlock by Windows Hello), and a FRESH Windows Hello unwrap of the vault key, compared with the
 * vault key in memory, may stand in for typing the unlock password at a grant. Only a page request that says `withPlatform: true`
 * asks for it; MCP and /internal never can.
 *
 * Through the REAL routers, vault, page sessions, chain store and hap-core. The computer is "Windows" by the PlatformHelper's own
 * platform switch; the helper is the FAKE one playing the Windows helper (FAKE_PLATFORM=windows, no biometry, software keys, no
 * prompt; FAKE_TOUCH=cancel makes every prompt a cancel). Windows Hello itself is not run here (no Windows, no PIN): see DESIGN.md 8.2.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as dk from '@hap/core/device-keys';
import { platformCheckKey, platformCheckProof, sha256Hash } from '@suveren/unlock-helper';
import { StubAs } from '../../__tests__/helpers/stub-as';
import { StubMandates } from '../../__tests__/helpers/stub-as-mandates';
import { StubProposals } from '../../__tests__/helpers/stub-as-proposals';
import { bootGateway, call, browserHeaders, sessionHeaders, tmpDir, FAST, PW, type GatewayRig, type TouchBrowser } from '../../__tests__/helpers/device-rig';

/**
 * The person's browser: it signed in with the password in world(), so a touch may open the page there (finding 1b,
 * lib/touch-browsers.ts). A touch asked for by any other caller is refused before a prompt (touch-browser.test.ts).
 */
let browser: TouchBrowser | undefined;
const personBrowser = (port: number): Record<string, string> => browserHeaders(browser, port);
import { PlatformHelper, platformKeysAllowed, unlockKeyService } from '../../lib/platform-helper';
import { PlatformChecks, CheckKeyStore, CheckError, checkAuthFrom, platformGate, platformPresence, type StoredCheckKey } from '../../lib/platform-checks';
import { PASSWORD_CHECK_BACKEND } from '../../lib/password-check';
import { UnlockLimiter, FREE_ATTEMPTS } from '../../lib/unlock-limiter';
import { Vault, PlatformUnlockError } from '../../lib/vault';
import { CONFIRMATION_HEADER } from '../../lib/change-confirmation';

const FAKE = fileURLToPath(new URL('../../../../../packages/unlock-helper/test/fake-helper.mjs', import.meta.url));
const profilesDir = process.env.SUVEREN_PROFILES_DIR ?? join(import.meta.dirname, '..', '..', '..', '..', '..', '..', 'hap-profiles');
const SALES = JSON.parse(readFileSync(join(profilesDir, 'sales', '0.4.profile.json'), 'utf8'));
const LIMITS = { read_access: 'unlimited', value_max: 1000, discount_max: 10, order_value_daily_max: 5000, quote_daily_max: 10, send_daily_max: 10, order_daily_max: 0, setup_daily_max: 0 };
const REQ = { profile: 'sales', limits: LIMITS, scope: { currency: 'EUR' }, intent: 'Why: quotes wait two days.', mode: 'review', ttlSeconds: 3600, title: 'Quotes', team: 'personal' };
const PASSKEY_OBJ = { typ: 'suveren-passkey-register', v: 1, root_did: 'did:key:zX', key_id: 'k1', chain_seq: 0, chain_head: 'sha256:' + '0'.repeat(64), request_id: 'r1', cred_id: 'c1', rp_id: 'suveren.ai', issued_at: 1 };
const enc = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));

const open: Array<{ close: () => Promise<void> }> = [];
const hosts: PlatformHelper[] = [];
afterEach(async () => {
  for (const o of open.splice(0).reverse()) await o.close();
  for (const h of hosts.splice(0)) h.close();
  vi.restoreAllMocks();
});

/** A Windows computer with Windows Hello: the fake helper as the Windows helper. `mode.touch` is read at each helper start. */
function windowsHost(mode: { touch: string } = { touch: 'ok' }, platform: NodeJS.Platform = 'win32'): PlatformHelper {
  const h = new PlatformHelper({
    platform, arch: 'x64', idleMs: 30, touchTimeoutMs: 20_000,
    locate: () => ({ spec: { command: process.execPath, args: [FAKE], env: { ...process.env, FAKE_PLATFORM: 'windows', FAKE_BIOMETRY: '0', FAKE_TOUCH: mode.touch }, files: [] } }),
  });
  hosts.push(h);
  return h;
}

const refusal = async (p: Promise<unknown>): Promise<string> => {
  try { await p; return 'no refusal'; } catch (e) { return e instanceof CheckError ? `${e.code}${e.helperCode ? `/${e.helperCode}` : ''}` : `other: ${String(e)}`; }
};

/** The library as the mount wires it: a vault with a password, Windows Hello unlock on, the password check key. */
async function lib(o: { platform?: NodeJS.Platform; enable?: boolean; now?: () => number } = {}) {
  const mode = { touch: 'ok' };
  const host = windowsHost(mode, o.platform ?? 'win32');
  const vault = new Vault(tmpDir(), FAST);
  await vault.createWithPassword(PW, 'u1');
  const pwLimiter = new UnlockLimiter({ now: o.now });
  const platformLimiter = new UnlockLimiter({ now: o.now });
  const presence = platformPresence({ vault, osPlatform: () => host.osPlatform, limiter: platformLimiter });
  const checks = new PlatformChecks(host, { verifyPassword: (pw) => vault.verifyPassword(pw), limiter: pwLimiter }, presence);
  const store = new CheckKeyStore(vault);
  vault.setPlatformService(unlockKeyService(host), platformGate(checks, store));
  if (o.enable !== false) await vault.enablePlatformUnlock(PW);
  const verifyHello = vi.spyOn(vault, 'verifyWithPlatform');
  const verifyPw = vi.spyOn(vault, 'verifyPassword');
  const setTouch = (t: string) => { mode.touch = t; host.close(); };
  return { host, vault, checks, presence, platformLimiter, verifyHello, verifyPw, setTouch };
}

describe('Windows: the gateway uses the helper for unlock only', () => {
  it('platformKeysAllowed: macOS and Windows, never Linux', () => {
    expect(platformKeysAllowed('darwin')).toBe(true);
    expect(platformKeysAllowed('win32')).toBe(true);
    for (const p of ['linux', 'freebsd'] as NodeJS.Platform[]) expect(platformKeysAllowed(p)).toBe(false);
  });

  it('no Touch ID check key on Windows, whatever the helper says: the new check key is the password check key', async () => {
    const { checks } = await lib({ enable: false });
    expect(await checks.possible()).toEqual({ ok: false, code: 'unsupported_platform' });
    expect(await checks.kindForNew()).toBe('password');
    expect(await checks.passwordChoice()).toBe(false);
    const key = await checks.createKey();
    expect(key.backend).toBe(PASSWORD_CHECK_BACKEND);
  });
});

describe('the presence gate: Windows Hello in place of the typed password', () => {
  it('signs the password check key after ONE fresh Windows Hello unwrap, without the password; hap-core verifies the signature', async () => {
    const { checks, verifyHello, verifyPw } = await lib();
    expect(checks.presenceForPassword()).toBe(true);
    const key = await checks.createKey();
    const object = enc(PASSKEY_OBJ);
    const signed = await checks.sign(key, object, undefined, undefined, { withPlatform: true });
    expect(verifyHello).toHaveBeenCalledTimes(1);
    expect(verifyPw).not.toHaveBeenCalled();
    expect(await dk.verifyCheck(platformCheckKey(key.publicKey), sha256Hash(object), platformCheckProof(signed.signature))).toBe(true);
  });

  it('a typed password wins over withPlatform, and no auth at all (the MCP and /internal case) asks neither', async () => {
    const { checks, verifyHello, verifyPw } = await lib();
    const key = await checks.createKey();
    const object = enc(PASSKEY_OBJ);
    await checks.sign(key, object, undefined, undefined, { password: PW, withPlatform: true });
    expect(verifyHello).not.toHaveBeenCalled();
    expect(verifyPw).toHaveBeenCalledTimes(1);
    expect(await refusal(checks.sign(key, object))).toBe('check_password_required');
    expect(await refusal(checks.sign(key, object, undefined, undefined, {}))).toBe('check_password_required');
    expect(verifyHello).not.toHaveBeenCalled();
  });

  it('checkAuthFrom takes withPlatform only as the boolean true; a password in the same body wins', () => {
    expect(checkAuthFrom({ withPlatform: true })).toEqual({ withPlatform: true });
    for (const v of ['true', 1, {}, null, false]) expect(checkAuthFrom({ withPlatform: v })).toBeUndefined();
    expect(checkAuthFrom({ withPlatform: true, password: PW })).toEqual({ password: PW });
    expect(checkAuthFrom(undefined)).toBeUndefined();
  });

  it('a cancelled Windows Hello prompt signs nothing (user_cancelled); the typed password still works', async () => {
    const { checks, setTouch } = await lib();
    const key = await checks.createKey();
    setTouch('cancel');
    expect(await refusal(checks.sign(key, enc(PASSKEY_OBJ), undefined, undefined, { withPlatform: true }))).toBe('helper_failed/user_cancelled');
    await expect(checks.sign(key, enc(PASSKEY_OBJ), undefined, undefined, { password: PW })).resolves.toMatchObject({ signature: expect.any(String) });
  });

  it('not offered where unlock by Windows Hello is off, on a Mac, or on Linux', async () => {
    const off = await lib({ enable: false });
    expect(off.checks.presenceForPassword()).toBe(false);
    const k1 = await off.checks.createKey();
    expect(await refusal(off.checks.sign(k1, enc(PASSKEY_OBJ), undefined, undefined, { withPlatform: true }))).toBe('platform_presence_unavailable');
    expect(off.verifyHello).not.toHaveBeenCalled();
    for (const platform of ['darwin', 'linux'] as NodeJS.Platform[]) {
      const vault = new Vault(tmpDir(), FAST);
      await vault.createWithPassword(PW, 'u1');
      vi.spyOn(vault, 'hasPlatformUnlock').mockReturnValue(true);
      const verify = vi.spyOn(vault, 'verifyWithPlatform');
      const gate = platformPresence({ vault, osPlatform: () => platform, limiter: new UnlockLimiter() });
      expect(gate.available()).toBe(false);
      expect(await refusal(gate.confirm())).toBe('platform_presence_unavailable');
      expect(verify).not.toHaveBeenCalled();
    }
  });

  it('one prompt at a time (busy), and the platform limiter: cancels count, then even a working prompt waits', async () => {
    let t = 1_000_000;
    const { presence, vault, setTouch, verifyHello } = await lib({ now: () => t });
    let release!: () => void;
    verifyHello.mockImplementationOnce(() => new Promise<void>(r => { release = r; }));
    const first = presence.confirm();
    expect(await refusal(presence.confirm())).toBe('busy');
    release();
    await first;
    setTouch('cancel');
    for (let i = 0; i < FREE_ATTEMPTS; i++) expect(await refusal(presence.confirm())).toBe('helper_failed/user_cancelled');
    setTouch('ok');
    const calls = verifyHello.mock.calls.length;
    let err: unknown;
    try { await presence.confirm(); } catch (e) { err = e; }
    expect((err as CheckError).code).toBe('too_many_attempts');
    expect((err as CheckError).retryAfterSeconds).toBeGreaterThan(0);
    expect(verifyHello.mock.calls.length).toBe(calls);     // refused before any prompt
    t += 31 * 60_000;
    await expect(presence.confirm()).resolves.toBeUndefined();
    expect(vault.isUnlocked()).toBe(true);
  });

  it('one prompt on screen at a time across unlock and the check: a check while another Hello prompt is open is busy', async () => {
    const { presence, vault } = await lib();
    const other = vault.verifyWithPlatform();            // e.g. /auth/unlock/platform asking for a session
    for (let i = 0; i <= FREE_ATTEMPTS; i++) expect(await refusal(presence.confirm())).toBe('busy');
    await other;                                         // busy clicks showed no prompt, so they cost no attempt
    await expect(presence.confirm()).resolves.toBeUndefined();
  });

  it('a wrap that no longer opens this vault is a refusal, never a pass', async () => {
    const { presence, vault } = await lib();
    vi.spyOn(vault, 'verifyWithPlatform').mockRejectedValueOnce(new PlatformUnlockError('wrap_mismatch'));
    expect(await refusal(presence.confirm())).toBe('helper_failed/unwrap_failed');
    vi.spyOn(vault, 'verifyWithPlatform').mockRejectedValueOnce(new PlatformUnlockError('helper_failed', 'biometry_locked'));
    expect(await refusal(presence.confirm())).toBe('helper_failed/biometry_locked');
  });
});

// ─── the gateway on "Windows", through the real routes ─────────────────────────────

async function world(mode = { touch: 'ok' }) {
  const as = await new StubAs().listen();
  open.push(as);
  const props = new StubProposals(as);
  const mandates = new StubMandates(as, SALES);
  props.issuedMandates = () => false;
  const host = windowsHost(mode);
  const gw: GatewayRig = await bootGateway({ as, platform: host, mandate: { deliver: async () => {}, reads: { heldBack: async () => [], signedMandate: async () => ({ refusal: 'none', code: 'MANDATE_NOT_ACTIVE' }) as never } }, decision: { facts: async () => ({ mandateId: props.mandateId, actionType: props.actionType }) } });
  open.push(gw);
  const session = await gw.unlock();
  browser = session.touch;
  const h = sessionHeaders(session);
  const post = (path: string, body: unknown = {}) => call(gw.port, 'POST', path, { headers: h, body });
  const get = (path: string) => call(gw.port, 'GET', path, { headers: h });
  const internal = (method: 'GET' | 'POST', path: string, body?: unknown) => call(gw.port, method, path, { headers: { 'x-internal-secret': 'sekret' }, body, origin: null });
  const setUp = async () => {
    const start = await post('/auth/device/setup/start', { checkKey: true, password: PW });
    expect(start.status, start.text).toBe(200);
    const fin = await post('/auth/device/setup/finish', { setupId: start.body.setupId, enrolmentCode: as.issueEnrolmentCode() });
    expect(fin.status, fin.text).toBe(200);
    mandates.users.set('u1', { did: String(start.body.rootDid) });
    return { rootDid: String(start.body.rootDid) };
  };
  const give = async (extra: Record<string, unknown>) => {
    const p = await post('/api/mandate/prepare', REQ);
    expect(p.status, p.text).toBe(200);
    return post('/api/mandate/sign', { planHash: p.body.planHash, ...REQ, ...extra });
  };
  return { as, mandates, gw, host, mode, h, post, get, internal, setUp, give };
}

describe('a Windows gateway with Windows Hello, through the routes', () => {
  it('status names the OS; capabilities say the check is the password and Windows Hello may stand in once unlock by Hello is on', async () => {
    const w = await world();
    expect((await w.get('/auth/platform/status')).body).toMatchObject({ ok: true, unlockEnabled: false, platform: 'windows' });
    // without a session too (the unlock screen asks it before anything is open)
    expect((await call(w.gw.port, 'GET', '/auth/platform/status')).body).toMatchObject({ platform: 'windows' });
    expect((await w.get('/auth/platform/capabilities')).body).toMatchObject({ available: true, platform: 'windows', biometry: false, checkKey: false, newCheckWith: 'password', presenceForPassword: false });
    await w.setUp();
    expect((w.gw.checkStore.read() as StoredCheckKey).backend).toBe(PASSWORD_CHECK_BACKEND);
    const en = await w.post('/auth/platform/enable', { password: PW });
    expect(en.status, en.text).toBe(200);
    expect((await w.get('/auth/platform/capabilities')).body).toMatchObject({ unlockEnabled: true, checkWith: 'password', presenceForPassword: true });
  });

  it('give a mandate with Windows Hello: no password typed, the grant verifies, and withPlatform reaches nothing the Authority Server stores', async () => {
    const w = await world();
    const { rootDid } = await w.setUp();
    // before unlock by Hello is on: refused, nothing granted
    const early = await w.give({ withPlatform: true });
    expect(early.status).toBe(422);
    expect(JSON.stringify(early.body)).toContain('platform_presence_unavailable');
    expect((await w.post('/auth/platform/enable', { password: PW })).status).toBe(200);
    const ok = await w.give({ withPlatform: true });
    expect(ok.status, ok.text).toBe(200);
    expect(w.mandates.rows).toHaveLength(1);
    for (const p of w.mandates.posts) expect(JSON.stringify(p.body)).not.toContain('withPlatform');
    await dk.verifyChain({ expectedRootDid: rootDid, entries: w.as.chainEntries() });
  });

  it('a cancelled Hello prompt grants nothing; the password path stays open', async () => {
    const w = await world();
    await w.setUp();
    expect((await w.post('/auth/platform/enable', { password: PW })).status).toBe(200);
    w.mode.touch = 'cancel';
    w.host.close();
    const r = await w.give({ withPlatform: true });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ grantCode: 'check_failed', reason: 'user_cancelled' });
    expect(w.mandates.rows).toHaveLength(0);
    const pw = await w.give({ password: PW });
    expect(pw.status, pw.text).toBe(200);
  });

  it('MCP and /internal cannot trigger it: withPlatform there signs nothing and never prompts', async () => {
    const w = await world();
    await w.setUp();
    expect((await w.post('/auth/platform/enable', { password: PW })).status).toBe(200);
    const sign = vi.spyOn(PlatformChecks.prototype, 'sign');
    const hello = vi.spyOn(w.gw.vault, 'verifyWithPlatform');
    const created = await w.internal('POST', '/internal/mandate', { request: { ...REQ, withPlatform: true } });
    expect(created.status).toBe(403);
    await w.internal('POST', '/internal/mandate/offer', { proposalId: 'prop_12345678', tool: 'create', args: { ...REQ, withPlatform: true } });
    const noSession = await call(w.gw.port, 'POST', '/api/mandate/sign', { body: { ...REQ, withPlatform: true } });
    expect(noSession.status).toBe(401);
    expect(sign).not.toHaveBeenCalled();
    expect(hello).not.toHaveBeenCalled();
    expect(w.mandates.rows).toHaveLength(0);
  });

  it('unlock with Windows Hello after a restart opens the vault and a page session; a cancel maps to `cancelled`', async () => {
    const w = await world();
    expect((await w.post('/auth/platform/enable', { password: PW })).status).toBe(200);
    const dir = w.gw.dir;
    const keyHex = w.gw.vault.getVaultKeyHex();
    await w.gw.close();
    open.splice(open.indexOf(w.gw), 1);
    const mode = { touch: 'cancel' };
    const gw2 = await bootGateway({ as: w.as, dir, fresh: false, platform: windowsHost(mode) });
    open.push(gw2);
    const no = await call(gw2.port, 'POST', '/auth/unlock/platform', { body: {}, headers: personBrowser(gw2.port) });
    expect(no.status).toBe(409);
    expect(no.body).toMatchObject({ code: 'cancelled' });
    expect(gw2.vault.isUnlocked()).toBe(false);
    const gw3host = windowsHost({ touch: 'ok' });
    await gw2.close();
    open.splice(open.indexOf(gw2), 1);
    const gw3 = await bootGateway({ as: w.as, dir, fresh: false, platform: gw3host });
    open.push(gw3);
    const un = await call(gw3.port, 'POST', '/auth/unlock/platform', { body: {}, headers: personBrowser(gw3.port) });
    expect(un.status, un.text).toBe(200);
    expect(un.body).toMatchObject({ ok: true, unlocked: true, sessionOpened: true });
    expect(gw3.vault.getVaultKeyHex()).toBe(keyHex);
  });

  it('a connector-login change is confirmed with Windows Hello on /auth/confirm/check (withPlatform), and the change goes through', async () => {
    const w = await world();
    await w.setUp();
    w.gw.vault.setCredential('gmail', { token: 'secret-token-1' });
    const ask = async () => {
      const req = await w.post('/auth/confirm/request', { kind: 'remove', name: 'gmail', change: { route: 'credentials', op: 'delete' } });
      return (req.body.request as { request_id: string }).request_id;
    };
    // without withPlatform the touch route still refuses a password check key; before unlock by Hello is on, withPlatform is refused
    const id0 = await ask();
    expect((await w.post('/auth/confirm/check', { request_id: id0 })).body).toMatchObject({ code: 'no_check_key' });
    expect((await w.post('/auth/confirm/check', { request_id: id0, withPlatform: true })).body).toMatchObject({ code: 'platform_presence_unavailable' });
    expect((await w.post('/auth/platform/enable', { password: PW })).status).toBe(200);
    // a cancelled prompt confirms nothing
    w.mode.touch = 'cancel';
    w.host.close();
    const id1 = await ask();
    expect((await w.post('/auth/confirm/check', { request_id: id1, withPlatform: true })).body).toMatchObject({ code: 'cancelled' });
    w.mode.touch = 'ok';
    w.host.close();
    const ok = await w.post('/auth/confirm/check', { request_id: id1, withPlatform: true });
    expect(ok.status, ok.text).toBe(200);
    const del = await call(w.gw.port, 'DELETE', '/vault/credentials/gmail', { headers: { ...w.h, [CONFIRMATION_HEADER]: id1 } });
    expect(del.status, del.text).toBe(200);
    expect(w.gw.vault.getCredential('gmail')).toBeFalsy();
  });

  it('turning unlock by Hello off takes the password, re-keys, and Hello no longer stands in', async () => {
    const w = await world();
    await w.setUp();
    expect((await w.post('/auth/platform/enable', { password: PW })).status).toBe(200);
    const off = await w.post('/auth/platform/disable', { password: PW });
    expect([200, 202]).toContain(off.status);
    expect((await w.get('/auth/platform/capabilities')).body).toMatchObject({ unlockEnabled: false, presenceForPassword: false });
    const r = await w.give({ withPlatform: true });
    expect(r.status).toBe(422);
    expect(w.mandates.rows).toHaveLength(0);
  });
});
