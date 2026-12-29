/**
 * The password check key (owner decision 2026-11-30): on a computer WITHOUT Touch ID the check key is a software P-256 key in the
 * vault that signs only inside a page request carrying the unlock password. Through the REAL routers, vault, page sessions, chain
 * store and hap-core; the computer is "Linux" by the PlatformHelper's own platform switch (no helper is ever started). The only
 * stand-in is the Authority Server's network (StubAs + StubMandates, which verify every chain entry and grant with hap-core).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type KeyObject, createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import * as dk from '@hap/core/device-keys';
import { platformCheckKey, platformCheckProof, sha256Hash } from '@suveren/unlock-helper';
import { StubAs } from '../../__tests__/helpers/stub-as';
import { StubMandates } from '../../__tests__/helpers/stub-as-mandates';
import { StubProposals } from '../../__tests__/helpers/stub-as-proposals';
import { bootGateway, call, sessionHeaders, tmpDir, FAST, PW, type GatewayRig } from '../../__tests__/helpers/device-rig';
import { PlatformHelper } from '../../lib/platform-helper';
import { PlatformChecks, CheckKeyStore, CheckError, checkAuthFrom, isPasswordCheckKey, type StoredCheckKey } from '../../lib/platform-checks';
import { createPasswordCheckKey, signWithPasswordCheckKey, PASSWORD_CHECK_BACKEND } from '../../lib/password-check';
import { UnlockLimiter, FREE_ATTEMPTS } from '../../lib/unlock-limiter';
import { Vault } from '../../lib/vault';
import { TeamJoin, JoinRefusal } from '../../lib/team-join';
import { loadOrGenerateDeviceSigningKey } from '../../lib/e2e-key-manager';
import { grantFieldKeys } from '../../lib/mandate-grants';

const FAKE = fileURLToPath(new URL('../../../../../packages/unlock-helper/test/fake-helper.mjs', import.meta.url));
const profilesDir = process.env.SUVEREN_PROFILES_DIR ?? join(import.meta.dirname, '..', '..', '..', '..', '..', '..', 'hap-profiles');
const SALES = JSON.parse(readFileSync(join(profilesDir, 'sales', '0.4.profile.json'), 'utf8'));
const LIMITS = { read_access: 'unlimited', value_max: 1000, discount_max: 10, order_value_daily_max: 5000, quote_daily_max: 10, send_daily_max: 10, order_daily_max: 0, setup_daily_max: 0 };
const REQ = { profile: 'sales', limits: LIMITS, scope: { currency: 'EUR' }, intent: 'Why: quotes wait two days.', mode: 'review', ttlSeconds: 3600, title: 'Quotes', team: 'personal' };

const open: Array<{ close: () => Promise<void> }> = [];
const hosts: PlatformHelper[] = [];
afterEach(async () => {
  for (const o of open.splice(0).reverse()) await o.close();
  for (const h of hosts.splice(0)) h.close();
  vi.restoreAllMocks();
});

/** A computer without Touch ID: the gateway's own platform says Linux (DEC-99), so no helper is ever located or started. */
const linuxHost = (): PlatformHelper => {
  const locate = vi.fn(() => ({ unavailable: 'unsupported_platform' as const }));
  const h = new PlatformHelper({ platform: 'linux', locate });
  hosts.push(h);
  return h;
};
/** A Mac WITH Touch ID: the fake helper (software keys, no prompt). */
const touchMac = (): PlatformHelper => {
  const h = new PlatformHelper({ platform: 'darwin', arch: 'arm64', locate: () => ({ spec: { command: process.execPath, args: [FAKE], env: { ...process.env }, files: [] } }), idleMs: 30, touchTimeoutMs: 20_000 });
  hosts.push(h);
  return h;
};

/** An object of a kind a check may be given for (the helper's rules, lib/check-object-rules.ts): a dashboard passkey request. */
const PASSKEY_OBJ = { typ: 'suveren-passkey-register', v: 1, root_did: 'did:key:zX', key_id: 'k1', chain_seq: 0, chain_head: 'sha256:' + '0'.repeat(64), request_id: 'r1', cred_id: 'c1', rp_id: 'suveren.ai', issued_at: 1 };
const enc = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));

async function lib(o: { now?: () => number } = {}) {
  const vault = new Vault(tmpDir(), FAST);
  await vault.createWithPassword(PW, 'u1');
  const limiter = new UnlockLimiter({ now: o.now });
  const verify = vi.spyOn(vault, 'verifyPassword');
  const begin = vi.spyOn(limiter, 'begin');
  const checks = new PlatformChecks(linuxHost(), { verifyPassword: (pw) => vault.verifyPassword(pw), limiter });
  return { vault, limiter, verify, begin, checks };
}

const refusal = async (p: Promise<unknown>): Promise<string> => {
  try { await p; return 'no refusal'; } catch (e) { return e instanceof CheckError ? e.code : `other: ${String(e)}`; }
};

describe('the provider: the password check key', () => {
  it('a computer without Touch ID gets a password check key: a P-256 key, nothing signed, the private half only in what is returned for the vault slot', async () => {
    const { checks, verify } = await lib();
    expect(await checks.kindForNew()).toBe('password');
    const key = await checks.createKey();
    expect(key).toMatchObject({ v: 1, backend: PASSWORD_CHECK_BACKEND, policy: 'unlock-password' });
    expect(isPasswordCheckKey(key)).toBe(true);
    const point = Buffer.from(key.publicKey, 'base64url');
    expect(point.length).toBe(65);
    expect(point[0]).toBe(0x04);
    // the blob IS the private key of that public key
    const priv = createPrivateKey({ key: Buffer.from(key.keyBlob, 'base64url'), format: 'der', type: 'pkcs8' });
    const spki = createPublicKey(priv).export({ format: 'der', type: 'spki' }) as Buffer;
    expect(spki.subarray(spki.length - 65).toString('base64url')).toBe(key.publicKey);
    // hap-core takes it as a `platform` check key
    expect(dk.validateCheckKey(platformCheckKey(key.publicKey))).toEqual({ type: 'platform', pub: key.publicKey });
    expect(verify).not.toHaveBeenCalled();
  });

  it('signs only with the right unlock password, and the signature verifies with hap-core verifyCheck (not mocked)', async () => {
    const { checks, verify, begin } = await lib();
    const key = await checks.createKey();
    const object = enc(PASSKEY_OBJ);

    expect(await refusal(checks.sign(key, object))).toBe('check_password_required');
    expect(await refusal(checks.sign(key, object, undefined, undefined, {}))).toBe('check_password_required');
    expect(await refusal(checks.sign(key, object, undefined, undefined, { password: '' }))).toBe('check_password_required');
    // a missing password never reaches the vault or the limiter
    expect(verify).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();

    expect(await refusal(checks.sign(key, object, undefined, undefined, { password: 'not the password' }))).toBe('wrong_password');
    const signed = await checks.sign(key, object, undefined, undefined, { password: PW });
    expect(signed.reason).toBe('add a passkey for your Suveren dashboard');
    expect(await dk.verifyCheck(platformCheckKey(key.publicKey), sha256Hash(object), platformCheckProof(signed.signature))).toBe(true);
    // over these bytes only
    expect(await dk.verifyCheck(platformCheckKey(key.publicKey), sha256Hash(new TextEncoder().encode('other')), platformCheckProof(signed.signature))).toBe(false);
  });

  it('a wrong password is counted by the unlock limiter: after the free attempts even the right one is refused until the wait is over', async () => {
    let t = 1_000_000;
    const { checks, verify } = await lib({ now: () => t });
    const key = await checks.createKey();
    const object = enc(PASSKEY_OBJ);
    for (let i = 0; i < FREE_ATTEMPTS; i++) expect(await refusal(checks.sign(key, object, undefined, undefined, { password: `wrong ${i}` }))).toBe('wrong_password');
    const calls = verify.mock.calls.length;
    let err: unknown;
    try { await checks.sign(key, object, undefined, undefined, { password: PW }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(CheckError);
    expect((err as CheckError).code).toBe('too_many_attempts');
    expect((err as CheckError).retryAfterSeconds).toBeGreaterThan(0);
    expect(verify.mock.calls.length).toBe(calls);   // refused without even checking it
    t += 31 * 60_000;
    await expect(checks.sign(key, object, undefined, undefined, { password: PW })).resolves.toMatchObject({ signature: expect.any(String) });
  });

  it('the decoded key bytes are zeroed after each use (signing and making the key)', async () => {
    const from = vi.spyOn(Buffer, 'from');
    // `export` lives on the private-key subclass's prototype (Node's PrivateKeyObject).
    const privProto = Object.getPrototypeOf(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey) as { export: KeyObject['export'] };
    const exp = vi.spyOn(privProto, 'export');
    const made = createPasswordCheckKey();
    const ders = exp.mock.results.map(r => r.value).filter((v): v is Buffer => Buffer.isBuffer(v) && v.length > 100 && v.length < 200);
    expect(ders.length).toBeGreaterThan(0);
    const pkcs8 = ders.find(b => b.every(x => x === 0));
    expect(pkcs8, 'the PKCS#8 export is zeroed').toBeDefined();
    from.mockClear();
    signWithPasswordCheckKey(made.keyBlob, new Uint8Array([9]));
    const decoded = from.mock.results.filter((_r, i) => (from.mock.calls[i] as unknown[])[0] === made.keyBlob && (from.mock.calls[i] as unknown[])[1] === 'base64url').map(r => r.value as Buffer);
    expect(decoded).toHaveLength(1);
    expect(decoded[0].every(x => x === 0)).toBe(true);
  });

  it('a Mac WITH Touch ID keeps the Touch ID key; a Touch ID Mac whose helper is broken is never quietly given the password key', async () => {
    const vault = new Vault(tmpDir(), FAST);
    await vault.createWithPassword(PW, 'u1');
    const deps = { verifyPassword: (pw: string) => vault.verifyPassword(pw), limiter: new UnlockLimiter() };
    const mac = new PlatformChecks(touchMac(), deps);
    expect(await mac.kindForNew()).toBe('touch');
    const k = await mac.createKey();
    expect(isPasswordCheckKey(k)).toBe(false);
    const broken = new PlatformHelper({ platform: 'darwin', arch: 'arm64', locate: () => ({ unavailable: 'helper_modified' }) });
    hosts.push(broken);
    const b = new PlatformChecks(broken, deps);
    expect(await b.kindForNew()).toBeNull();
    expect(await refusal(b.createKey())).toBe('helper_modified');
  });

  it('"no Touch ID here" is decided by the OS and CPU only: on Apple silicon every helper failure is a refusal with its own code; Linux, Windows and Intel Macs get the password key', async () => {
    const vault = new Vault(tmpDir(), FAST);
    await vault.createWithPassword(PW, 'u1');
    const deps = { verifyPassword: (pw: string) => vault.verifyPassword(pw), limiter: new UnlockLimiter() };
    const on = (platform: NodeJS.Platform, arch: string, locate: () => import('../../lib/platform-helper').Located): PlatformChecks => {
      const h = new PlatformHelper({ platform, arch, locate, idleMs: 30 });
      hosts.push(h);
      return new PlatformChecks(h, deps);
    };
    const fakeSpec = (env: Record<string, string>) => () => ({ spec: { command: process.execPath, args: [FAKE], env: { ...process.env, ...env }, files: [] } });
    // Apple silicon: Touch ID locked / lid closed / no reader answering (no_biometry), a missing helper, a mis-reported arch
    for (const [why, locate, code] of [
      ['no_biometry', fakeSpec({ FAKE_BIOMETRY: '0' }), 'no_biometry'],
      ['helper_not_installed', () => ({ unavailable: 'helper_not_installed' as const }), 'helper_not_installed'],
      ['unsupported_arch', () => ({ unavailable: 'unsupported_arch' as const }), 'unsupported_arch'],
      ['helper_modified', () => ({ unavailable: 'helper_modified' as const }), 'helper_modified'],
    ] as const) {
      const c = on('darwin', 'arm64', locate as never);
      expect(await c.kindForNew(), why).toBeNull();
      expect(await refusal(c.createKey()), why).toBe(code);
    }
    for (const [platform, arch] of [['linux', 'x64'], ['linux', 'arm64'], ['win32', 'x64'], ['win32', 'arm64'], ['darwin', 'x64']] as const) {
      const c = on(platform, arch, () => ({ unavailable: platform === 'darwin' ? 'unsupported_arch' : 'unsupported_platform' }));
      expect(await c.kindForNew(), `${platform}/${arch}`).toBe('password');
      expect((await c.createKey()).backend, `${platform}/${arch}`).toBe(PASSWORD_CHECK_BACKEND);
    }
  });

  it('an Apple silicon Mac whose helper says no_biometry: the password key only when the person chose it, and only while the helper says so', async () => {
    const vault = new Vault(tmpDir(), FAST);
    await vault.createWithPassword(PW, 'u1');
    const deps = { verifyPassword: (pw: string) => vault.verifyPassword(pw), limiter: new UnlockLimiter() };
    const env: Record<string, string> = { FAKE_BIOMETRY: '0' };
    const h = new PlatformHelper({ platform: 'darwin', arch: 'arm64', idleMs: 30, locate: () => ({ spec: { command: process.execPath, args: [FAKE], env: { ...process.env, ...env }, files: [] } }) });
    hosts.push(h);
    const c = new PlatformChecks(h, deps);
    expect(await c.passwordChoice()).toBe(true);
    expect(await c.kindForNew()).toBeNull();
    // never automatically
    expect(await refusal(c.createKey())).toBe('no_biometry');
    // chosen: the password key
    expect((await c.createKey({ passwordChosen: true })).backend).toBe(PASSWORD_CHECK_BACKEND);
    // Touch ID usable at that moment: the choice is refused (and a Touch ID key is made only without it)
    env.FAKE_BIOMETRY = '1';
    h.close();
    expect(await c.passwordChoice()).toBe(false);
    expect(await refusal(c.createKey({ passwordChosen: true }))).toBe('password_check_not_offered');
    // any other helper answer on Apple silicon: no choice, and the choice is refused
    for (const code of ['helper_not_installed', 'helper_modified', 'unsupported_arch', 'caller_refused'] as const) {
      const b = new PlatformHelper({ platform: 'darwin', arch: 'arm64', locate: () => ({ unavailable: code }) });
      hosts.push(b);
      const bc = new PlatformChecks(b, deps);
      expect(await bc.passwordChoice(), code).toBe(false);
      expect(await refusal(bc.createKey({ passwordChosen: true })), code).toBe('password_check_not_offered');
    }
    // off Apple silicon the password key needs no choice, and the choice changes nothing
    const lx = new PlatformChecks(linuxHost(), deps);
    expect(await lx.passwordChoice()).toBe(false);
    expect((await lx.createKey({ passwordChosen: true })).backend).toBe(PASSWORD_CHECK_BACKEND);
  });

  it('set-up on a Mac without the sensor: the page is offered the choice; without `checkWith: password` it is refused as before, with it the genesis carries the password key', async () => {
    const as = await new StubAs().listen();
    open.push(as);
    const host = new PlatformHelper({ platform: 'darwin', arch: 'arm64', idleMs: 30, locate: () => ({ spec: { command: process.execPath, args: [FAKE], env: { ...process.env, FAKE_BIOMETRY: '0' }, files: [] } }) });
    hosts.push(host);
    const gw = await bootGateway({ as, platform: host });
    open.push(gw);
    const h = sessionHeaders(await gw.unlock());
    const post = (path: string, body: unknown = {}) => call(gw.port, 'POST', path, { headers: h, body });
    const cap = await call(gw.port, 'GET', '/auth/platform/capabilities', { headers: h });
    expect(cap.body).toMatchObject({ checkWith: null, newCheckWith: null, passwordChoice: true });
    const plain = await post('/auth/device/setup/start', { checkKey: true, password: PW });
    expect(plain.status).toBe(409);
    expect(plain.body.code).toBe('no_biometry');
    const chosen = await post('/auth/device/setup/start', { checkKey: true, checkWith: 'password', password: PW });
    expect(chosen.status, chosen.text).toBe(200);
    const fin = await post('/auth/device/setup/finish', { setupId: chosen.body.setupId, enrolmentCode: as.issueEnrolmentCode() });
    expect(fin.status, fin.text).toBe(200);
    expect(gw.checkStore.kind()).toBe('password');
    const state = await dk.verifyChain({ expectedRootDid: String(chosen.body.rootDid), entries: as.chainEntries() });
    expect(state.devices[String(chosen.body.deviceKeyId)].check).toEqual({ type: 'platform', pub: gw.checkStore.read()!.publicKey });
  });

  it('the helper\'s object rules run before the password is even checked: an unknown kind, a member list without the list it follows, a wrong `prev`, a wrong focus or a mixed change is refused', async () => {
    const { checks, verify } = await lib();
    const key = await checks.createKey();
    const code = (n: number) => Array(6).fill(String(1000 + n)).join(' ');
    const m = (n: number) => ({ did: `did:key:z${n}`, name: `Person ${n}`, code: code(n) });
    const list = (version: number, prev: string | null, members: unknown[], extra: Record<string, unknown> = {}) => ({
      typ: 'suveren-team-members', v: 1, team_id: 'g1', version, prev, admin_did: 'did:key:z1', members, handover: null,
      key_id: 'k1', chain_seq: 0, chain_head: 'sha256:' + '0'.repeat(64), created_at: 1, nonce: 'n', ...extra,
    });
    const v1 = enc(list(1, null, [m(1), m(2), m(3)]));
    const hashOf = (b: Uint8Array) => 'sha256:' + createHash('sha256').update(b).digest('hex');
    const pw = { password: PW };
    const bad = async (object: Uint8Array, focus?: string, previous?: Uint8Array) => {
      try { await checks.sign(key, object, focus, previous, pw); return 'signed'; } catch (e) { return e instanceof CheckError ? `${e.code}/${e.helperCode}` : String(e); }
    };
    expect(await bad(enc({ typ: 'anything', v: 1 }))).toBe('helper_failed/bad_request');
    // version 1 needs a focus naming a member
    expect(await bad(v1)).toBe('helper_failed/bad_request');
    // version 2 without `previous`, with a previous that is not the one it follows, with a mixed change
    const removal = enc(list(2, hashOf(v1), [m(1), m(2)]));
    expect(await bad(removal)).toBe('helper_failed/bad_request');
    expect(await bad(enc(list(2, 'sha256:' + 'f'.repeat(64), [m(1), m(2)])), undefined, v1)).toBe('helper_failed/bad_request');
    expect(await bad(enc(list(2, hashOf(v1), [m(1), m(4)])), undefined, v1)).toBe('helper_failed/bad_request');   // removes 2 and 3, adds 4
    expect(await bad(enc(list(2, hashOf(v1), [m(1), m(2), m(3), m(4)])), 'did:key:z9', v1)).toBe('helper_failed/bad_request');   // focus is not the added one
    expect(verify).not.toHaveBeenCalled();
    // the plain ones sign, with the helper's words
    expect((await checks.sign(key, enc(list(1, null, [m(1)])), undefined, undefined, pw)).reason).toBe('start the member list of your team');   // approved 2026-12-23
    expect((await checks.sign(key, enc(list(2, hashOf(v1), [m(1), m(2), m(3), m(4)])), 'did:key:z4', v1, pw)).reason).toBe(`add "Person 4" to your team (code ${code(4)})`);
    expect((await checks.sign(key, removal, undefined, v1, pw)).reason).toBe(`remove "Person 3" from your team (code ${code(3).split(' ').slice(0, 4).join(' ')})`);
    expect((await checks.sign(key, enc(list(2, hashOf(v1), [m(1), m(2), m(3)])), undefined, v1, pw)).reason).toBe('sign the team list again');
  });

  it('a page request\'s `password` is taken only as a string of 1 to 256 characters', () => {
    expect(checkAuthFrom({ password: PW })).toEqual({ password: PW });
    for (const body of [undefined, null, {}, { password: '' }, { password: 7 }, { password: ['x'] }, { password: 'x'.repeat(257) }]) expect(checkAuthFrom(body)).toBeUndefined();
  });

  it('only a Touch ID key replaces the password as a connector-login confirmation; an unreadable slot still counts as Touch ID (fails closed)', async () => {
    const vault = new Vault(tmpDir(), FAST);
    await vault.createWithPassword(PW, 'u1');
    const store = new CheckKeyStore(vault);
    expect(store.hasTouch()).toBe(false);
    const pk = createPasswordCheckKey();
    store.write({ v: 1, backend: PASSWORD_CHECK_BACKEND, policy: 'unlock-password', ...pk });
    expect(store.has()).toBe(true);
    expect(store.hasTouch()).toBe(false);
    expect(store.kind()).toBe('password');
    vault.setSecretSlot('deviceCheckKey', { garbage: true });
    expect(store.hasTouch()).toBe(true);
  });
});

// ─── the gateway on "Linux", through the real routes ─────────────────────────────

async function world() {
  const as = await new StubAs().listen();
  open.push(as);
  const props = new StubProposals(as);
  const mandates = new StubMandates(as, SALES);
  props.issuedMandates = () => false;
  const gw: GatewayRig = await bootGateway({ as, platform: linuxHost(), mandate: { deliver: async () => {}, reads: { heldBack: async () => [], signedMandate: async () => ({ refusal: 'none', code: 'MANDATE_NOT_ACTIVE' }) as never } }, decision: { facts: async () => ({ mandateId: props.mandateId, actionType: props.actionType }) } });
  open.push(gw);
  const session = await gw.unlock();
  const h = sessionHeaders(session);
  const post = (path: string, body: unknown = {}) => call(gw.port, 'POST', path, { headers: h, body });
  const get = (path: string) => call(gw.port, 'GET', path, { headers: h });
  const internal = (method: 'GET' | 'POST', path: string, body?: unknown) => call(gw.port, method, path, { headers: { 'x-internal-secret': 'sekret' }, body, origin: null });
  return { as, mandates, gw, h, post, get, internal };
}
type W = Awaited<ReturnType<typeof world>>;

async function setUp(w: W): Promise<{ rootDid: string; keyId: string }> {
  const start = await w.post('/auth/device/setup/start', { checkKey: true, password: PW });
  expect(start.status, start.text).toBe(200);
  const fin = await w.post('/auth/device/setup/finish', { setupId: start.body.setupId, enrolmentCode: w.as.issueEnrolmentCode() });
  expect(fin.status, fin.text).toBe(200);
  w.mandates.users.set('u1', { did: String(start.body.rootDid) });
  return { rootDid: String(start.body.rootDid), keyId: String(start.body.deviceKeyId) };
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p)); else out.push(p);
  }
  return out;
}

describe('a gateway without Touch ID: set-up, give, and what can never sign', () => {
  it('the page is told how this computer gives its check: none yet, a password key when made', async () => {
    const w = await world();
    const cap = await w.get('/auth/platform/capabilities');
    expect(cap.status, cap.text).toBe(200);
    expect(cap.body).toMatchObject({ available: false, reason: 'unsupported_platform', checkKey: false, checkWith: null, newCheckWith: 'password' });
    await setUp(w);
    expect((await w.get('/auth/platform/capabilities')).body).toMatchObject({ checkKey: false, checkWith: 'password' });
  });

  it('set-up: no password or a wrong one starts nothing; with it the genesis carries the password check key, hap-core verifies the chain, and the private key is only in the sealed vault', async () => {
    const w = await world();
    const none = await w.post('/auth/device/setup/start', { checkKey: true });
    expect(none.status).toBe(400);
    expect(none.body).toMatchObject({ code: 'check_password_required' });
    const wrong = await w.post('/auth/device/setup/start', { checkKey: true, password: 'not the password' });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toMatchObject({ code: 'wrong_password' });
    expect((await w.get('/auth/device/status')).body).toMatchObject({ setupPending: false });
    expect(JSON.stringify(wrong.body)).not.toContain('not the password');

    const { rootDid, keyId } = await setUp(w);
    const entries = w.as.chainEntries() as dk.ChainEntry[];
    const state = await dk.verifyChain({ expectedRootDid: rootDid, entries });
    const key = w.gw.checkStore.read() as StoredCheckKey;
    expect(key.backend).toBe(PASSWORD_CHECK_BACKEND);
    expect(state.devices[keyId].check).toEqual({ type: 'platform', pub: key.publicKey });
    expect(entries[0].checks.map(c => c.by)).toEqual([keyId]);

    // the private key is in no file in the clear, in any encoding
    const der = Buffer.from(key.keyBlob, 'base64url');
    const forms = [key.keyBlob, der.toString('base64'), der.toString('hex')];
    for (const f of filesUnder(w.gw.dir)) {
      const text = readFileSync(f).toString('latin1');
      for (const form of forms) expect(text.includes(form), `${f} holds the private key`).toBe(false);
    }
  });

  it('give a mandate: no password or a wrong one grants nothing; with it the Authority Server stores a grant that hap-core verifyGrant accepts', async () => {
    const w = await world();
    const { rootDid } = await setUp(w);
    const sign = async (extra: Record<string, unknown>) => {
      const p = await w.post('/api/mandate/prepare', REQ);
      expect(p.status, p.text).toBe(200);
      return w.post('/api/mandate/sign', { planHash: p.body.planHash, ...REQ, ...extra });
    };
    const none = await sign({});
    expect(none.status).toBe(422);
    expect(none.body).toMatchObject({ code: 'grant_refused', grantCode: 'check_password_required' });
    const wrong = await sign({ password: 'nope nope nope' });
    expect(wrong.body).toMatchObject({ code: 'grant_refused', grantCode: 'wrong_password' });
    expect(w.mandates.rows).toHaveLength(0);
    expect(w.mandates.issued).toHaveLength(0);

    const ok = await sign({ password: PW });
    expect(ok.status, ok.text).toBe(200);
    expect(w.mandates.issued).toHaveLength(1);
    expect(w.mandates.rows).toHaveLength(1);
    // the password is part of nothing the Authority Server received
    for (const p of w.mandates.posts) expect(JSON.stringify(p.body)).not.toContain(PW);
    // hap-core verifyGrant, called here directly against the chain the Authority Server holds
    const row = w.mandates.rows[0];
    const chain = await dk.verifyChain({ expectedRootDid: rootDid, entries: w.as.chainEntries() });
    const fields = Object.fromEntries([...grantFieldKeys()].map(k => [k, (row.grant as unknown as Record<string, unknown>)[k]]));
    const g = await dk.verifyGrant({ grant: row.grant, sig: row.sig, check: row.check }, { chain, mandateFields: fields, expect: { ops: ['grant'], mandate_id: row.mandateId, mandate_version: row.version } });
    expect(g.owner_did).toBe(rootDid);
    // and the same grant with its check removed is refused (the check is what the password released)
    await expect(dk.verifyGrant({ grant: row.grant, sig: row.sig }, { chain, mandateFields: fields, expect: { ops: ['grant'], mandate_id: row.mandateId, mandate_version: row.version } })).rejects.toMatchObject({ code: 'CHECK_REQUIRED' });
  });

  it('no MCP or /internal route can make a signature: the give is refused there and the signer is never called', async () => {
    const w = await world();
    await setUp(w);
    const sign = vi.spyOn(PlatformChecks.prototype, 'sign');
    const created = await w.internal('POST', '/internal/mandate', { request: { ...REQ, password: PW } });
    expect(created.status).toBe(403);
    expect(created.body).toMatchObject({ code: 'give_on_page' });
    await w.internal('POST', '/internal/mandate', { dryRun: true, request: REQ });
    await w.internal('POST', '/internal/mandate/offer', { proposalId: 'prop_12345678', tool: 'create', args: { ...REQ, password: PW } });
    await w.internal('GET', '/internal/give-way');
    // without the page session the page routes are not reached at all, password or not
    const noSession = await call(w.gw.port, 'POST', '/api/mandate/sign', { body: { ...REQ, password: PW } });
    expect(noSession.status).toBe(401);
    expect(sign).not.toHaveBeenCalled();
    expect(w.mandates.rows).toHaveLength(0);
    // the AI is told this computer gives with the password (it names the give button by it)
    const way = await w.internal('GET', '/internal/give-way');
    expect(way.body).toEqual({ chain: true, touch: false, phone: false, password: true });
  });

  it('A2-2: the check has its own limiter: wrong unlock passwords from any local program do not block an approval in an open session', async () => {
    const w = await world();
    await setUp(w);
    for (let i = 0; i < FREE_ATTEMPTS; i++) {
      const r = await call(w.gw.port, 'POST', '/auth/unlock', { body: { password: `wrong ${i}` } });
      expect(r.status, `attempt ${i}`).toBe(401);
    }
    const sign = vi.spyOn(PlatformChecks.prototype, 'sign');
    const p = await w.post('/api/mandate/prepare', REQ);
    const r = await w.post('/api/mandate/sign', { planHash: p.body.planHash, ...REQ, password: PW });
    expect(r.body).not.toMatchObject({ grantCode: 'too_many_attempts' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(sign).toHaveBeenCalledTimes(1);
    // ... and the check's own budget still holds: wrong check passwords lock the check, not the unlock
    for (let i = 0; i < FREE_ATTEMPTS; i++) {
      const p2 = await w.post('/api/mandate/prepare', REQ);
      await w.post('/api/mandate/sign', { planHash: p2.body.planHash, ...REQ, password: `wrong ${i}` });
    }
    const p3 = await w.post('/api/mandate/prepare', REQ);
    const locked = await w.post('/api/mandate/sign', { planHash: p3.body.planHash, ...REQ, password: PW });
    expect(locked.body).toMatchObject({ grantCode: 'too_many_attempts' });
  });

  it('a connector-login change on this computer is confirmed with the unlock password (as before); the Touch ID route refuses', async () => {
    const w = await world();
    await setUp(w);
    w.gw.vault.setCredential('gmail', { token: 'secret-token-1' });
    const req = await w.post('/auth/confirm/request', { kind: 'remove', name: 'gmail', change: { route: 'credentials', op: 'delete' } });
    const id = (req.body.request as { request_id: string }).request_id;
    const touch = await w.post('/auth/confirm/check', { request_id: id });
    expect(touch.status).toBe(409);
    expect(touch.body).toMatchObject({ code: 'no_check_key' });
    expect((await w.post('/auth/confirm', { request_id: id, password: PW })).status).toBe(200);
  });
});

describe('team list signatures on a computer without Touch ID (TeamJoin.signWithCheck, real vault and hap-core)', () => {
  it('signs with the password and the check verifies; without it, or wrong, it is refused with the password codes', async () => {
    const vault = new Vault(tmpDir(), FAST);
    await vault.createWithPassword(PW, 'u1');
    const checks = new PlatformChecks(linuxHost(), { verifyPassword: (pw) => vault.verifyPassword(pw), limiter: new UnlockLimiter() });
    const checkStore = new CheckKeyStore(vault);
    const key = await checks.createKey();
    checkStore.write(key);
    const signing = await loadOrGenerateDeviceSigningKey(vault);
    const keyId = await dk.keyIdOf(signing.publicKey);
    const s = { credential: 'x', stored: { keyId, rootDid: 'did:key:z' }, own: { devices: { [keyId]: { check: platformCheckKey(key.publicKey) } }, head: { seq: 0, hash: 'sha256:' + '0'.repeat(64) } } };
    const join = new TeamJoin({ vault, store: {} as never, grants: {} as never, trust: {} as never, checks, checkStore });
    const obj = { typ: 'suveren-team-anchor', v: 1, member_did: 'did:key:zM', team_id: 'g1', admin_did: 'did:key:zA', version: 1, prev: null, key_id: keyId, chain_seq: 0, chain_head: 'sha256:' + '0'.repeat(64), created_at: 1, nonce: 'n' };
    const codeOf = async (p: Promise<unknown>) => { try { await p; return 'none'; } catch (e) { return e instanceof JoinRefusal ? `${e.code}/${e.status}` : String(e); } };
    expect(await codeOf(join.signWithCheck(s as never, obj))).toBe('check_password_required/400');
    expect(await codeOf(join.signWithCheck(s as never, obj, undefined, undefined, { password: 'wrong wrong' }))).toBe('wrong_password/401');
    const out = await join.signWithCheck(s as never, obj, undefined, undefined, { password: PW });
    expect(await dk.verifyCheck(platformCheckKey(key.publicKey), await dk.objectHash(obj as never), out.check)).toBe(true);
  });
});
