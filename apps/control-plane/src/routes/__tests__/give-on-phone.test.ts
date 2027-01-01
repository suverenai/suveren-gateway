/**
 * Give on the phone (device-keys plan 4.4 "Transport", DEC-86): a computer WITHOUT a check key prepares the give, seals it to the person's
 * devices, and requests the mandate only once the phone's grant is stored and carries exactly the members planned here.
 *
 * Real: the routers (`/api/mandate/*`), the ceremony, the vault, the chain store, hap-core's builder and verifier, the content sealing.
 * Stood in: the Authority Server's network (StubAs + StubMandates, which verify every chain entry and every grant with hap-core) and the
 * phone itself (this file opens the sealed request with the phone's own reading key and signs the grant with the phone's key and a
 * WebAuthn assertion the way the app does; the app's own code is tested in apps/approve).
 */
import { titleSealing } from '../../lib/mandate-grants';
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { webcrypto, randomBytes as nodeRandom } from 'node:crypto';
import * as dk from '@hap/core/device-keys';
import { buildMandateProjection, decryptProposalContent, computeBoundsHash, computeScopeHash, computeIntentHash, computeProfileHash, computeExecutionContextHash, decodeMandateBlob, type MandatePayload } from '@hap/core';
import { createGrantMembers } from '@hap/core/mandate-grant';
import { StubAs } from '../../__tests__/helpers/stub-as';
import { StubMandates } from '../../__tests__/helpers/stub-as-mandates';
import { bootGateway, call, sessionHeaders, type GatewayRig } from '../../__tests__/helpers/device-rig';
import { generateKeyPair } from '../../lib/e2e-crypto';
import { asAuthHeaders } from '../../lib/as-credential';
import { PlatformHelper } from '../../lib/platform-helper';
import { fileURLToPath } from 'node:url';

const profilesDir = process.env.SUVEREN_PROFILES_DIR ?? join(import.meta.dirname, '..', '..', '..', '..', '..', '..', 'hap-profiles');
const SALES = JSON.parse(readFileSync(join(profilesDir, 'sales', '0.4.profile.json'), 'utf8'));
const LIMITS = { read_access: 'unlimited', value_max: 1000, discount_max: 10, order_value_daily_max: 5000, quote_daily_max: 10, send_daily_max: 10, order_daily_max: 0, setup_daily_max: 0 };
const REQ = { profile: 'sales', limits: LIMITS, scope: { currency: 'EUR' }, intent: 'Why: quotes wait two days.', mode: 'review', ttlSeconds: 3600, title: 'Quotes', team: 'personal' };
const RP = 'approve.test';
const FAKE = fileURLToPath(new URL('../../../../../packages/unlock-helper/test/fake-helper.mjs', import.meta.url));
const { grantMembersOf } = createGrantMembers(buildMandateProjection);

const open: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => { titleSealing.on = false; for (const o of open.splice(0).reverse()) await o.close(); });

/** The phone: its device key, its reading key, its passkey (P-256), and a WebAuthn assertion over one object hash as a real one is made. */
async function makePhone() {
  const seed = new Uint8Array(nodeRandom(32));
  const signPub = await dk.ed25519PublicKey(seed);
  const read = await generateKeyPair();
  const pk = (await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as webcrypto.CryptoKeyPair;
  const raw = new Uint8Array(await webcrypto.subtle.exportKey('raw', pk.publicKey));
  const credId = dk.b64uEncode(new Uint8Array(nodeRandom(16)));
  const record = await dk.buildDeviceRecord({
    sign_pub: dk.b64uEncode(signPub), read_pub: dk.b64uEncode(read.publicKey), kind: 'approve-app', label: 'My iPhone', keystore: 'platform',
    check: { type: 'webauthn', rp_id: RP, cred_id: credId, pub: dk.b64uEncode(dk.encodeCoseEc2(raw.slice(1, 33), raw.slice(33, 65))) },
  } as never, signPub);
  const prove = async (objectHashText: string) => {
    const authData = dk.concat(await dk.sha256(dk.utf8(RP)), Uint8Array.of(0x05), Uint8Array.of(0, 0, 0, 1));
    const clientData = dk.utf8(JSON.stringify({ type: 'webauthn.get', challenge: dk.b64uEncode(dk.hashBytes(objectHashText)), origin: `https://${RP}` }));
    const sig = new Uint8Array(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pk.privateKey, dk.concat(authData, await dk.sha256(clientData))));
    return { authenticatorData: dk.b64uEncode(authData), clientDataJSON: dk.b64uEncode(clientData), signature: dk.b64uEncode(dk.ecdsaRawToDer(sig)) };
  };
  return { seed, record, read, prove };
}
type Phone = Awaited<ReturnType<typeof makePhone>>;

const fakeHelper = (): PlatformHelper => {
  const h = new PlatformHelper({ platform: 'darwin', locate: () => ({ spec: { command: process.execPath, args: [FAKE], env: { ...process.env }, files: [] } }), idleMs: 30, touchTimeoutMs: 20_000 });
  open.push({ close: async () => { h.close(); } });
  return h;
};
/** `touchHere`: this computer has a check key too (the repository's fake helper: software keys, no real touch), so both could give. */
async function world(o: { touchHere?: boolean } = {}) {
  const as = await new StubAs().listen();
  open.push(as);
  // One clock for this gateway and the stub Authority Server: a test moves it to let time pass.
  const clock = { t: Math.floor(Date.now() / 1000) };
  const mandates = new StubMandates(as, SALES, { now: () => clock.t });
  const delivered: unknown[] = [];
  /** This computer's copy of a held mandate (the MCP server's, in production): what a change shows as the previous version. */
  const held = new Map<string, Record<string, unknown>>();
  const reads = { heldBack: async () => [] as never, signedMandate: async (id: string) => (held.has(id) ? { old: held.get(id), team: { approverDids: [], approvals: null, caps: {} } } : { refusal: 'none', code: 'MANDATE_NOT_ACTIVE' }) as never };
  // No native helper: this computer has no check key, so it cannot give a mandate itself.
  const gw: GatewayRig = await bootGateway({ as, clock, ...(o.touchHere ? { platform: fakeHelper() } : {}), mandate: { deliver: async a => { delivered.push(a); }, reads } });
  open.push(gw);
  const h = sessionHeaders(await gw.unlock());
  const post = (path: string, body: unknown = {}) => call(gw.port, 'POST', path, { headers: h, body });
  const get = (path: string) => call(gw.port, 'GET', path, { headers: h });
  const start = await post('/auth/device/setup/start', o.touchHere ? { checkKey: true } : {});
  expect(start.status, start.text).toBe(200);
  const fin = await post('/auth/device/setup/finish', { setupId: start.body.setupId, enrolmentCode: as.issueEnrolmentCode() });
  expect(fin.status, fin.text).toBe(200);
  const rootDid = String(start.body.rootDid);
  mandates.users.set('u1', { did: rootDid });
  const root = await dk.rootKeyFromRecoveryCode(String(start.body.recoveryCode));
  /** Admit the phone (no granting device yet: the root key admits it, plan 3.2 rule 3). */
  const addPhone = async (phone: Phone) => {
    const entries = as.chainEntries() as dk.ChainEntry[];
    const state = await dk.verifyChain({ expectedRootDid: rootDid, entries });
    const e = dk.buildEntry({ root_did: rootDid, seq: state.head.seq + 1, prev: state.head.hash, op: 'add', created_at: Math.floor(Date.now() / 1000), signer: 'root', device: phone.record });
    const hash = await dk.entryHash(e);
    e.sigs = [await dk.signEntry(e, 'root', root.privateSeed), await dk.signEntry(e, phone.record.key_id, phone.seed)];
    e.checks = [{ by: phone.record.key_id, check: await phone.prove(hash) }];
    await as.appendEntry(e);
  };
  const asPost = async (path: string, body: unknown) => {
    const r = await fetch(`${as.url}${path}`, { method: 'POST', headers: { ...asAuthHeaders(gw.vault.getSpCookie()!), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})) as Record<string, unknown> };
  };
  /** Stop this gateway and start it again on the same folder (a restart), signed in again; `post`/`get` then go to the new one. */
  const restart = async () => {
    await gw.close();
    const again = await bootGateway({ as, clock, dir: gw.dir, fresh: false, mandate: { deliver: async a => { delivered.push(a); }, reads: { heldBack: async () => [] as never, signedMandate: async () => ({ refusal: 'none', code: 'MANDATE_NOT_ACTIVE' }) as never } } });
    open.push(again);
    const h2 = sessionHeaders(await again.unlock());
    // after unlock the gateway signs in again by its device key, in the background (as in device-signin.test.ts)
    for (let i = 0; i < 200 && again.vault.getSpCookie() === null; i++) await new Promise(res => setTimeout(res, 20));
    expect(again.vault.getSpCookie(), 'signed in again after the restart').not.toBeNull();
    return {
      gw: again,
      post: (path: string, body: unknown = {}) => call(again.port, 'POST', path, { headers: h2, body }),
      get: (path: string) => call(again.port, 'GET', path, { headers: h2 }),
    };
  };
  const del = (path: string) => call(gw.port, 'DELETE', path, { headers: h });
  return { as, mandates, clock, gw, post, get, del, rootDid, addPhone, asPost, delivered, restart, held };
}
type W = Awaited<ReturnType<typeof world>>;

/** What the phone does with the sealed request: open it with its own key, recompute every hash from the plaintext, rebuild the members, sign. */
async function phoneOpens(w: W, phone: Phone) {
  const body = w.mandates.bodies.at(-1)!;
  const wrap = body.deviceKeys[phone.record.key_id];
  expect(wrap, 'the request is sealed to the phone too').toBeDefined();
  const opened = await decryptProposalContent({ ciphertext: body.ciphertext, encrypted_keys: { [phone.record.key_id]: wrap }, readers: [phone.record.key_id], unreadable: [] }, phone.record.key_id, phone.read.privateKey);
  const c = opened.arguments as Record<string, any>;
  return { body, c };
}

async function phoneSigns(w: W, phone: Phone, c: Record<string, any>, tamper?: (members: Record<string, unknown>) => void) {
  const g = c.give;
  const payload = g.payload as MandatePayload;
  const members = grantMembersOf(payload, { authorizationId: g.place.authorization_id, groupId: g.place.group_id, replaces: g.place.replaces, chainDids: g.place.chain_dids });
  tamper?.(members);
  const state = await dk.verifyChain({ expectedRootDid: w.rootDid, entries: w.as.chainEntries() });
  const grant = dk.buildGrant({
    op: g.op, owner_did: w.rootDid, key_id: phone.record.key_id, chain_seq: state.head.seq, chain_head: state.head.hash,
    mandate_id: c.mandate_id, mandate_version: c.mandate_version, granted_at: w.clock.t, nonce: dk.b64uEncode(new Uint8Array(nodeRandom(16))),
  }, members);
  const sig = await dk.signObject(grant, phone.seed);
  const check = await phone.prove(await dk.objectHash(grant));
  return w.asPost(`/api/mandates/${encodeURIComponent(c.mandate_id)}/grants`, { grant, sig, check });
}

async function prepareAndSend(w: W, req: typeof REQ = REQ) {
  const p = await w.post('/api/mandate/prepare', req);
  expect(p.status, p.text).toBe(200);
  return { prepared: p, sent: await w.post('/api/mandate/give-on-phone', { planHash: p.body.planHash, ...req }) };
}

/** The Authority Server as the long wait sees it: proposals by status, calls counted, and answers that can be made to fail. */
function asTrouble(w: W) {
  const proposals = new Map<string, string>();
  const calls = { grants: 0 };
  const fail = { grants: 0, mandatePosts: 0, mandatePostStatus: 503 };
  const prev = w.as.extraRoutes;
  w.as.extraRoutes = async c => {
    let m: RegExpExecArray | null;
    if (c.method === 'GET' && (m = /^\/api\/proposals\/([^/]+)$/.exec(c.path))) {
      const st = proposals.get(decodeURIComponent(m[1]));
      if (!st) { c.refuse(404, 'NOT_FOUND', 'no such proposal'); return true; }
      c.json(200, { proposal: { id: decodeURIComponent(m[1]), status: st } });
      return true;
    }
    if (c.method === 'GET' && /^\/api\/mandates\/[^/]+\/grants$/.test(c.path)) {
      calls.grants++;
      if (fail.grants) { c.json(fail.grants, { error: 'busy' }); return true; }
    }
    if (c.method === 'POST' && c.path === '/api/as/mandate' && fail.mandatePosts > 0) { fail.mandatePosts--; c.json(fail.mandatePostStatus, { error: 'busy' }); return true; }
    return prev ? prev(c) : false;
  };
  return { proposals, calls, fail };
}
const tick = async (w: W, deps?: Partial<Record<string, unknown>>) => {
  const { completeWaitingGives } = await import('../../lib/mandate-ceremony');
  const out = { done: [] as string[], refused: [] as string[] };
  await completeWaitingGives({ ...w.gw.ceremony!(), newAuthorizationId: () => 'authz_tick', ...(deps ?? {}) } as never, x => out.done.push(x.mandateId), x => out.refused.push(x.mandateId));
  return out;
};

describe('give on the phone', () => {
  it('a computer without a check key and no phone cannot give, and is not offered the phone', async () => {
    const w = await world();
    const p = await w.post('/api/mandate/prepare', REQ);
    expect(p.status, p.text).toBe(200);
    expect(p.body.blocked).toMatchObject({ code: 'no_check_key' });
    expect(p.body.onPhone).toBe(false);
    const r = await w.post('/api/mandate/give-on-phone', { planHash: p.body.planHash, ...REQ });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'grant_refused' });
    expect(w.mandates.bodies).toHaveLength(0);
  });

  it('/internal/give-way says what the give page offers: no Touch ID and no phone, then a phone (the AI names the button by it)', async () => {
    const w = await world();
    const ask = () => call(w.gw.port, 'GET', '/internal/give-way', { headers: { 'X-Internal-Secret': 'sekret' } });
    const none = await ask();
    expect(none.status, none.text).toBe(200);
    expect(none.body).toEqual({ chain: true, touch: false, phone: false, password: false });
    await w.addPhone(await makePhone());
    // Kept briefly (60 s): a phone added elsewhere is not asked for again on every AI text...
    expect((await ask()).body).toEqual({ chain: true, touch: false, phone: false, password: false });
    // ...but as soon as this computer learns the new chain head (its next sign-in), the answer is fresh.
    expect((await w.gw.signin!.signIn()).ok).toBe(true);
    expect((await ask()).body).toEqual({ chain: true, touch: false, phone: true, password: false });
  });

  it('/internal/give-way: the kept answer runs out after 60 seconds', async () => {
    const w = await world();
    const ask = () => call(w.gw.port, 'GET', '/internal/give-way', { headers: { 'X-Internal-Secret': 'sekret' } });
    expect((await ask()).body).toMatchObject({ phone: false });
    const before = w.as.requests.length;
    await ask();
    expect(w.as.requests.length, 'the second ask within 60 s costs no Authority Server call').toBe(before);
    w.gw.clock.t += 61;
    await ask();
    expect(w.as.requests.length).toBeGreaterThan(before);
  });

  it('with a phone: the request is sealed to every device, nothing is requested until the phone gives it, then the mandate is issued', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const { prepared, sent } = await prepareAndSend(w);
    expect(prepared.body.onPhone).toBe(true);
    expect(sent.status, sent.text).toBe(200);
    const mandateId = String(sent.body.mandateId);
    // nothing granted, nothing requested yet
    expect(w.mandates.rows).toHaveLength(0);
    expect(w.mandates.issued).toHaveLength(0);
    expect((await w.get(`/api/mandate/give-on-phone/${mandateId}`)).body).toEqual({ state: 'waiting' });

    // the phone opens it: every hash it signs comes from the plaintext it shows
    const { c } = await phoneOpens(w, phone);
    expect(c.v).toBe(2);
    expect(c.scope).toEqual(REQ.scope);
    expect(c.intent).toBe(REQ.intent);
    expect('title' in c).toBe(false);   // not written in this release (SEAL_MANDATE_TITLE is off); the give's own copy stays
    expect(c.give.title).toBe('Quotes');
    const pl = c.give.payload;
    expect(computeProfileHash(c.give.profile)).toBe(pl.profile_hash);
    expect(computeBoundsHash(c.give.bounds, c.give.profile)).toBe(pl.bounds_hash);
    expect(computeScopeHash(c.scope, c.give.profile)).toBe(pl.scope_hash);
    expect(computeIntentHash(c.intent)).toBe(pl.gate_content_hashes.intent);
    expect(computeExecutionContextHash(c.give.profile)).toBe(pl.execution_context_hash);

    const g = await phoneSigns(w, phone, c);
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    const done = await w.get(`/api/mandate/give-on-phone/${mandateId}`);
    expect(done.status, done.text).toBe(200);
    expect(done.body).toMatchObject({ state: 'done', authorizationId: expect.stringMatching(/^authz_/) });
    expect(w.mandates.issued).toHaveLength(1);
    expect(decodeMandateBlob(w.mandates.issued[0].blob).payload.mandate_id).toBe(mandateId);
    expect(w.delivered).toHaveLength(1);
    // asked again (the page after the background completion, or the reverse): the same answer, and nothing is requested a second time
    expect((await w.get(`/api/mandate/give-on-phone/${mandateId}`)).body).toEqual({ state: 'done', authorizationId: done.body.authorizationId });
    expect(w.mandates.issued).toHaveLength(1);
  });

  it('Give again on the phone of a mandate from before device keys: a new mandate (version 1) naming the old one, then the old one is revoked', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    // a 0.8 mandate the Authority Server signed for this account before its device chain: another identity, no grant
    const { signMandate, encodeMandateBlob } = await import('@hap/core');
    const OLD = 'authz_0b6d64df-0000-4000-8000-000000000002';
    const old = {
      mandate_id: 'old_premove_0002', version: '0.8', profile_id: SALES.id, bounds_hash: 'sha256:old', scope_hash: 'sha256:old', execution_context_hash: 'sha256:old',
      profile_hash: computeProfileHash(SALES), issuer: w.as.issuerDid, mandate_owners: [{ did: 'did:key:z6MkOldIdentityBeforeTheMove000000000000000' }], gate_content_hashes: { intent: 'sha256:old' },
      commitment_mode: 'review', issued_at: w.clock.t - 600, expires_at: w.clock.t + 3600,
    } as unknown as MandatePayload;
    w.mandates.issued.push({ authorizationId: OLD, mandateId: 'old_premove_0002', version: 1, blob: encodeMandateBlob(await signMandate(old, w.as.signingSeed)), payload: old, groupId: 'g_personal', revoked: false } as never);
    const { sent } = await prepareAndSend(w, { ...REQ, replaces: OLD } as typeof REQ);
    expect(sent.status, sent.text).toBe(200);
    const mandateId = String(sent.body.mandateId);
    const { c } = await phoneOpens(w, phone);
    expect([c.give.op, c.mandate_version, c.give.place.replaces]).toEqual(['grant', 1, OLD]);
    const g = await phoneSigns(w, phone, c);
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    const done = await w.get(`/api/mandate/give-on-phone/${mandateId}`);
    expect(done.body, done.text).toMatchObject({ state: 'done', authorizationId: expect.stringMatching(/^authz_/) });
    expect(w.mandates.issued.find(i => i.authorizationId === done.body.authorizationId)!.revoked).toBe(false);
    expect(w.mandates.issued.find(i => i.authorizationId === OLD)!.revoked).toBe(true);
    expect(w.mandates.posts.some(x => x.path === `/api/authorizations/${OLD}/revoke`)).toBe(true);
  });

  it('a phone grant over other members (a longer expiry) is refused here and the mandate is never requested', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const { sent } = await prepareAndSend(w);
    const { c } = await phoneOpens(w, phone);
    const g = await phoneSigns(w, phone, c, m => { m.expires_at = (m.expires_at as number) + 60; });
    expect(g.status, JSON.stringify(g.body)).toBe(201); // the Authority Server only checks the signature and the check
    const r = await w.get(`/api/mandate/give-on-phone/${String(sent.body.mandateId)}`);
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'grant_refused', grantCode: 'grant_invalid' });
    expect(w.mandates.issued).toHaveLength(0);
  });

  it('a refusal found first by the background completion is the answer the page hears too, never "nothing waits" (e2e: the card said Stopped)', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const { sent } = await prepareAndSend(w);
    const { c } = await phoneOpens(w, phone);
    const g = await phoneSigns(w, phone, c, m => { m.expires_at = (m.expires_at as number) + 60; });
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    // the background completion (index.ts timer) gets there first and ends the give
    const { completeWaitingGives } = await import('../../lib/mandate-ceremony');
    const refusedSeen: string[] = [];
    await completeWaitingGives({ ...w.gw.ceremony!(), newAuthorizationId: () => 'authz_test' }, () => {}, r => refusedSeen.push(r.mandateId));
    expect(refusedSeen).toEqual([String(sent.body.mandateId)]);
    // the page asks afterwards: the same refusal with its code, not state 'unknown'
    const r = await w.get(`/api/mandate/give-on-phone/${String(sent.body.mandateId)}`);
    expect(r.status, JSON.stringify(r.body)).toBe(422);
    expect(r.body).toMatchObject({ code: 'grant_refused', grantCode: 'grant_invalid' });
    expect(w.mandates.issued).toHaveLength(0);
  });

  it('a give that changed since it was prepared is not sent', async () => {
    const w = await world();
    await w.addPhone(await makePhone());
    const p = await w.post('/api/mandate/prepare', REQ);
    const r = await w.post('/api/mandate/give-on-phone', { planHash: p.body.planHash, ...REQ, intent: 'Something else.' });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'changed_since_prepare' });
    expect(w.mandates.bodies).toHaveLength(0);
  });

  it('a give waiting on the phone survives a restart of the gateway, sealed in its vault (no plain file holds it)', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const { sent } = await prepareAndSend(w);
    const mandateId = String(sent.body.mandateId);
    const r = await w.restart();
    expect((await r.get(`/api/mandate/give-on-phone/${mandateId}`)).body).toEqual({ state: 'waiting' });
    const { c } = await phoneOpens(w, phone);
    expect((await phoneSigns(w, phone, c)).status).toBe(201);
    const done = await r.get(`/api/mandate/give-on-phone/${mandateId}`);
    expect(done.status, done.text).toBe(200);
    expect(done.body).toMatchObject({ state: 'done' });
    expect(w.mandates.issued).toHaveLength(1);
    // nothing of the request lies in the clear in the gateway's folder
    const { readdirSync, readFileSync: rf, statSync } = await import('node:fs');
    const walk = (d: string): string[] => readdirSync(d).flatMap(n => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
    for (const f of walk(r.gw.dir)) expect(rf(f, 'utf8').includes(REQ.intent), f).toBe(false);
  });

  it('a person who gives on the phone more than 30 minutes after the AI proposed it still gets the mandate (the Authority Server keeps the prepared give 7 days), also after the gateway was locked meanwhile', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const { sent } = await prepareAndSend(w, { ...REQ, ttlSeconds: 30 * 24 * 3600 }); // the mandate itself runs 30 days
    const mandateId = String(sent.body.mandateId);
    const { c } = await phoneOpens(w, phone);
    // the gateway keeps the wait as long as the Authority Server keeps the prepared give: the end it named, sealed with the wait
    const kept = w.mandates.bodies.at(-1)!.expiresAt;
    expect(kept).toBe(w.clock.t + 7 * 24 * 3600);
    // The gateway is locked and unlocked again (a restart: the wait lives only in the sealed vault; the timer skips a locked vault),
    // then 40 minutes and 3 days pass before the person gives on the phone.
    const r = await w.restart();
    w.clock.t += 40 * 60 + 3 * 24 * 3600;
    expect((await r.get(`/api/mandate/give-on-phone/${mandateId}`)).body).toEqual({ state: 'waiting' });
    expect(w.mandates.issued).toHaveLength(0);
    const sg = await phoneSigns(w, phone, c);
    expect(sg.status, JSON.stringify(sg.body)).toBe(201);
    // the next unlocked tick (index.ts timer: completeWaitingGives) requests the mandate
    const { completeWaitingGives } = await import('../../lib/mandate-ceremony');
    const done: string[] = [];
    await completeWaitingGives({ ...r.gw.ceremony!(), newAuthorizationId: () => 'authz_late' }, x => done.push(x.mandateId), x => { throw new Error(x.message); });
    expect(done).toEqual([mandateId]);
    expect(w.mandates.issued).toHaveLength(1);
    expect(decodeMandateBlob(w.mandates.issued[0].blob).payload.mandate_id).toBe(mandateId);
    expect(w.delivered).toHaveLength(1);
  });

  it('a give the Authority Server no longer keeps is dropped: nothing waits, nothing is requested', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const { sent } = await prepareAndSend(w);
    const mandateId = String(sent.body.mandateId);
    const kept = w.mandates.bodies.at(-1)!.expiresAt;
    w.clock.t = kept - 1;
    expect((await w.get(`/api/mandate/give-on-phone/${mandateId}`)).body).toEqual({ state: 'waiting' });
    w.clock.t = kept;
    const { completeWaitingGives } = await import('../../lib/mandate-ceremony');
    const seen: string[] = [];
    await completeWaitingGives({ ...w.gw.ceremony!(), newAuthorizationId: () => 'authz_x' }, x => seen.push(x.mandateId), x => seen.push(x.mandateId));
    expect(seen).toEqual([]);
    expect(w.gw.ceremony!().grants!.phoneGives.list()).toEqual([]);
    expect((await w.get(`/api/mandate/give-on-phone/${mandateId}`)).body).toEqual({ state: 'unknown' });
    expect(w.mandates.issued).toHaveLength(0);
  });

  it('an end the Authority Server names far in the future is clamped to 7 days; when too many wait, a give whose request ended goes first', async () => {
    const { PhoneGiveStore, PHONE_GIVE_TTL_S, MAX_WAITING } = await import('../../lib/phone-give-store');
    const w = await world();
    let t = 1_000_000;
    const store = new PhoneGiveStore(w.gw.vault, () => t);
    store.hold('mandate_far_01', { give: { preparedUntil: t + 10 * 365 * 24 * 3600 }, ctx: {} });
    t += PHONE_GIVE_TTL_S;
    expect(store.get('mandate_far_01')).toBeNull();
    const ids = Array.from({ length: MAX_WAITING }, (_, i) => `mandate_n_${String(i).padStart(2, '0')}`);
    for (const id of ids) { store.hold(id, { give: {}, ctx: {} }); t += 1; }
    store.markProposalEnded(ids[5]);
    store.hold('mandate_new_01', { give: {}, ctx: {} });
    const left = store.list().map(x => x.mandateId);
    expect(left).toHaveLength(MAX_WAITING);
    expect(left).not.toContain(ids[5]);
    expect(left).toContain(ids[0]);
    expect(left).toContain('mandate_new_01');
  });

  it('a wait kept before the Authority Server\'s end was stored (no end in the record) runs 7 days from its start', async () => {
    const { PhoneGiveStore, PHONE_GIVE_TTL_S } = await import('../../lib/phone-give-store');
    const w = await world();
    let t = 1_000_000;
    const store = new PhoneGiveStore(w.gw.vault, () => t);
    store.hold('mandate_old_1', { give: { x: 1 }, ctx: {} });
    t += PHONE_GIVE_TTL_S - 1;
    expect(store.get('mandate_old_1')).not.toBeNull();
    t += 1;
    expect(store.get('mandate_old_1')).toBeNull();
  });

  it('the Authority Server not answering, a 5xx or a 429 never ends a waiting give: it is asked again and completes once the phone has given', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const t = asTrouble(w);
    const { sent } = await prepareAndSend(w);
    const id = String(sent.body.mandateId);
    const { c } = await phoneOpens(w, phone);
    expect((await phoneSigns(w, phone, c)).status).toBe(201);
    for (const status of [503, 500, 429]) {
      t.fail.grants = status;
      const r = await tick(w);
      expect(r, `status ${status}`).toEqual({ done: [], refused: [] });
      expect(w.gw.ceremony!().grants!.phoneGives.get(id), `kept after ${status}`).not.toBeNull();
      w.clock.t += 2;
    }
    t.fail.grants = 0;
    expect((await tick(w)).done).toEqual([id]);
    expect(w.mandates.issued).toHaveLength(1);
  });

  it('the Authority Server taking no mandate request now (5xx) keeps the give: the request is repeated, never lost after the grant was found', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const t = asTrouble(w);
    const { sent } = await prepareAndSend(w);
    const id = String(sent.body.mandateId);
    const { c } = await phoneOpens(w, phone);
    expect((await phoneSigns(w, phone, c)).status).toBe(201);
    t.fail.mandatePosts = 1;
    expect(await tick(w)).toEqual({ done: [], refused: [] });
    expect(w.mandates.issued).toHaveLength(0);
    expect(w.gw.ceremony!().grants!.phoneGives.get(id), 'still waiting').not.toBeNull();
    w.clock.t += 2;
    expect((await tick(w)).done).toEqual([id]);
    expect(w.mandates.issued).toHaveLength(1);
  });

  it('a grant that does not match still ends the give for good (a final refusal), and the page hears why', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const { sent } = await prepareAndSend(w);
    const id = String(sent.body.mandateId);
    const { c } = await phoneOpens(w, phone);
    expect((await phoneSigns(w, phone, c, m => { m.expires_at = (m.expires_at as number) + 60; })).status).toBe(201);
    expect((await tick(w)).refused).toEqual([id]);
    expect(w.gw.ceremony!().grants!.phoneGives.get(id)).toBeNull();
  });

  it('a waiting give is asked about every second for 5 minutes, every 30 seconds up to an hour, then every 5 minutes (one at a time when many wait)', async () => {
    const { notePageDone } = await import('../../lib/mandate-ceremony');
    const w = await world();
    await w.addPhone(await makePhone());
    const t = asTrouble(w);
    const { sent } = await prepareAndSend(w);
    notePageDone(String(sent.body.mandateId));
    const asked = async (secondsLater: number) => { w.clock.t += secondsLater; const before = t.calls.grants; await tick(w); return t.calls.grants - before; };
    expect(await asked(0)).toBe(1); // first check
    expect(await asked(0)).toBe(0); // the same second
    expect(await asked(1)).toBe(1); // young: every second
    expect(await asked(299)).toBe(1);
    expect(await asked(1)).toBe(0); // 5 minutes old: now every 30 seconds
    expect(await asked(28)).toBe(0);
    expect(await asked(1)).toBe(1);
    w.clock.t += 3600;
    expect(await asked(0)).toBe(1); // an hour old: every 5 minutes
    expect(await asked(299)).toBe(0);
    expect(await asked(1)).toBe(1);
  });

  it('many old gives are asked about one per tick, not all in one burst', async () => {
    const { notePageDone } = await import('../../lib/mandate-ceremony');
    const w = await world();
    await w.addPhone(await makePhone());
    const t = asTrouble(w);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { sent } = await prepareAndSend(w, { ...REQ, intent: `Why: quotes wait ${i} days.` });
      ids.push(String(sent.body.mandateId));
      notePageDone(ids[i]);
    }
    w.clock.t += 2 * 3600;
    const before = t.calls.grants;
    await tick(w);
    expect(t.calls.grants - before).toBe(1);
    await tick(w);
    expect(t.calls.grants - before).toBe(2);
    await tick(w);
    expect(t.calls.grants - before).toBe(3);
  });

  it('a give whose AI request ended (rejected, sent back, expired, gone) stops waiting; one whose phone grant is already stored is finished instead', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const t = asTrouble(w);
    t.proposals.set('prop_ended_0001', 'pending');
    const p = await w.post('/api/mandate/prepare', REQ);
    const sent = await w.post('/api/mandate/give-on-phone', { planHash: p.body.planHash, ...REQ, fromProposal: 'prop_ended_0001' });
    expect(sent.status, sent.text).toBe(200);
    const id = String(sent.body.mandateId);
    const store = () => w.gw.ceremony!().grants!.phoneGives;
    w.clock.t += 61;
    expect(await tick(w)).toEqual({ done: [], refused: [] });
    expect(store().get(id), 'the request is still open').not.toBeNull();
    t.proposals.set('prop_ended_0001', 'rejected');
    w.clock.t += 61;
    expect((await tick(w)).refused).toEqual([id]);
    expect(store().get(id), 'dropped: nobody can give a closed request').toBeNull();
    // the request is gone at the Authority Server
    t.proposals.set('prop_gone_0001', 'pending');
    const p2 = await w.post('/api/mandate/prepare', { ...REQ, intent: 'Why: another.' });
    const s2 = await w.post('/api/mandate/give-on-phone', { planHash: p2.body.planHash, ...REQ, intent: 'Why: another.', fromProposal: 'prop_gone_0001' });
    t.proposals.delete('prop_gone_0001');
    w.clock.t += 61;
    expect((await tick(w)).refused).toEqual([String(s2.body.mandateId)]);
    // the phone gave, the request was closed by it, and the mandate is not requested yet: the give is NOT dropped, it completes
    t.proposals.set('prop_given_0001', 'pending');
    const p3 = await w.post('/api/mandate/prepare', { ...REQ, intent: 'Why: third.' });
    const s3 = await w.post('/api/mandate/give-on-phone', { planHash: p3.body.planHash, ...REQ, intent: 'Why: third.', fromProposal: 'prop_given_0001' });
    const { c } = await phoneOpens(w, phone);
    expect((await phoneSigns(w, phone, c)).status).toBe(201);
    t.fail.grants = 503; // the Mac cannot reach the Authority Server for the first checks
    t.proposals.set('prop_given_0001', 'rejected');
    w.clock.t += 61;
    expect((await tick(w)).refused).toEqual([]);
    expect(store().get(String(s3.body.mandateId))).not.toBeNull();
    t.fail.grants = 0;
    w.clock.t += 61;
    expect((await tick(w)).done).toEqual([String(s3.body.mandateId)]);
  });

  it('what the AI is told: a closed request with a waiting give but no grant stored is not "arriving" (the give is dropped); with the grant stored it is', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const t = asTrouble(w);
    t.proposals.set('prop_ai_0000001', 'pending');
    const p = await w.post('/api/mandate/prepare', REQ);
    const sent = await w.post('/api/mandate/give-on-phone', { planHash: p.body.planHash, ...REQ, fromProposal: 'prop_ai_0000001' });
    t.proposals.set('prop_ai_0000001', 'rejected');
    const ask = () => call(w.gw.port, 'GET', '/internal/mandate/given/prop_ai_0000001', { headers: { 'X-Internal-Secret': 'sekret' } });
    expect((await ask()).body).toEqual({});
    expect(w.gw.ceremony!().grants!.phoneGives.get(String(sent.body.mandateId))).toBeNull();
    t.proposals.set('prop_ai_0000001', 'pending');
    const p2 = await w.post('/api/mandate/prepare', { ...REQ, intent: 'Why: second.' });
    await w.post('/api/mandate/give-on-phone', { planHash: p2.body.planHash, ...REQ, intent: 'Why: second.', fromProposal: 'prop_ai_0000001' });
    const { c } = await phoneOpens(w, phone);
    expect((await phoneSigns(w, phone, c)).status).toBe(201);
    t.proposals.set('prop_ai_0000001', 'rejected');
    expect((await ask()).body).toEqual({ waiting: true });
  });

  // ─── one proposal, one version: never an edit that is dropped without a word ───
  // A proposal id is never used twice: each test has its own.
  let P = '';
  let n = 0;
  beforeEach(() => { n += 1; P = `prop_edit_${String(n).padStart(5, '0')}`; });
  const sendFor = async (w: W, req: Record<string, unknown>) => {
    const p = await w.post('/api/mandate/prepare', { ...req, fromProposal: P });
    expect(p.status, p.text).toBe(200);
    return { p, sent: await w.post('/api/mandate/give-on-phone', { planHash: p.body.planHash, ...req, fromProposal: P }) };
  };
  const waitingFor = (w: W) => w.gw.ceremony!().grants!.phoneGives.byProposal(P)?.mandateId;

  const EDITS: Array<[string, Record<string, unknown>]> = [
    ['a limit', { limits: { ...LIMITS, value_max: 500 } }], ['the scope', { scope: { currency: 'CHF' } }], ['the mode', { mode: 'automatic' }],
    ['the duration', { ttlSeconds: 1800 }], ['the intent', { intent: 'Why: only small quotes.' }], ['the title', { title: 'Small quotes' }],
  ];
  for (const [what, edit] of EDITS) {
    it(`the phone holds another version than the one now confirmed (${what}): refused with its own code, nothing sent, the earlier give stays as it is`, async () => {
      const w = await world();
      await w.addPhone(await makePhone());
      asTrouble(w).proposals.set(P, 'pending');
      const { sent: first } = await sendFor(w, REQ);
      expect(first.status, first.text).toBe(200);
      const { p, sent } = await sendFor(w, { ...REQ, ...edit });
      expect(p.body.phoneHoldsOther, 'known before the button is pressed').toBe('mandate');
      expect(sent.status, sent.text).toBe(422);
      expect(sent.body.code).toBe('phone_holds_other');
      expect(w.mandates.bodies, 'no second card on the phone').toHaveLength(1);
      expect(waitingFor(w)).toBe(first.body.mandateId);
    });
  }

  it('the verified name shown or not is part of what is given: another choice is another version', async () => {
    const w = await world();
    await w.addPhone(await makePhone());
    asTrouble(w).proposals.set(P, 'pending');
    w.mandates.identity = { verified: true, always: false };
    expect((await sendFor(w, { ...REQ, discloseIdentity: true })).sent.status).toBe(200);
    const { sent } = await sendFor(w, { ...REQ, discloseIdentity: false });
    expect(sent.body.code, sent.text).toBe('phone_holds_other');
  });

  it('the same content is the give that already waits, also later and written differently (order, blanks); another person\'s form without a proposal is not compared', async () => {
    const w = await world();
    await w.addPhone(await makePhone());
    asTrouble(w).proposals.set(P, 'pending');
    const { sent: first } = await sendFor(w, REQ);
    w.clock.t += 600;
    const { p, sent } = await sendFor(w, { ...REQ, intent: ` ${REQ.intent}\n`, limits: Object.fromEntries(Object.entries(LIMITS).reverse()) });
    expect(p.body.phoneHoldsOther).toBeUndefined();
    expect(sent.status, sent.text).toBe(200);
    expect(sent.body.mandateId).toBe(first.body.mandateId);
    expect(w.mandates.bodies).toHaveLength(1);
  });

  it('the earlier version rejected on the phone: the edited one goes there as the person\'s own give, and only it can become a mandate', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const t = asTrouble(w);
    t.proposals.set(P, 'pending');
    await sendFor(w, REQ);
    const { c: old } = await phoneOpens(w, phone);
    const edited = { ...REQ, limits: { ...LIMITS, value_max: 500 } };
    expect((await sendFor(w, edited)).sent.body.code).toBe('phone_holds_other');
    t.proposals.set(P, 'rejected');
    const { p, sent } = await sendFor(w, edited);
    expect(p.body.phoneHoldsOther, 'the button is on again').toBeUndefined();
    expect(sent.status, sent.text).toBe(200);
    const { c } = await phoneOpens(w, phone);
    expect(c.give.bounds.value_max).toBe(500);
    expect(c.give.proposal_id, 'a closed request would hide the give on the phone').toBeUndefined();
    const words = (x: unknown) => (x as { shown?: { persons_words?: string[] } }).shown?.persons_words;
    expect(words(old.give), 'an offered proposal: all words are the AI\'s').toEqual([]);
    expect(words(c.give), 'only a limit was edited: title and intent stay the AI\'s, also without the request').toEqual([]);
    // A phone that still signs the old version (an old screen): its grant is stored at the server and no mandate ever comes of it.
    expect((await phoneSigns(w, phone, old)).status).toBe(201);
    await tick(w);
    expect(w.mandates.issued).toHaveLength(0);
    expect((await phoneSigns(w, phone, c)).status).toBe(201);
    w.clock.t += 2;
    await tick(w);
    expect(w.mandates.issued).toHaveLength(1);
    expect(w.mandates.issued[0].payload.bounds_hash).toBe(computeBoundsHash({ ...edited.limits, profile: SALES.id } as never, SALES));
  });

  it('the same version sent again after it was rejected on the phone goes out anew, never waiting for the one the phone shows no more', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const t = asTrouble(w);
    t.proposals.set(P, 'pending');
    await sendFor(w, REQ);
    const first = waitingFor(w);
    expect(first).toBeTruthy();
    t.proposals.set(P, 'rejected');
    const { sent } = await sendFor(w, REQ);
    expect(sent.status, sent.text).toBe(200);
    expect(sent.body.mandateId, 'a new give, not the rejected one').not.toBe(first);
    const { c } = await phoneOpens(w, phone);
    expect(c.give.proposal_id).toBeUndefined();
    expect((await phoneSigns(w, phone, c)).status).toBe(201);
    w.clock.t += 2;
    await tick(w);
    expect(w.mandates.issued).toHaveLength(1);
  });

  it('given on the phone already, not yet in force: an edited send is told so, never that the phone can reject it', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    asTrouble(w).proposals.set(P, 'pending');
    await sendFor(w, REQ);
    const { c } = await phoneOpens(w, phone);
    expect((await phoneSigns(w, phone, c)).status).toBe(201);
    const { sent } = await sendFor(w, { ...REQ, title: 'Small quotes' });
    expect(sent.body.code, sent.text).toBe('given_already');
    await tick(w);
    expect(w.mandates.issued).toHaveLength(1);
    expect((await sendFor(w, { ...REQ, title: 'Small quotes' })).sent.body.code, 'and after it is in force').toBe('given_already');
    expect(w.mandates.bodies).toHaveLength(1);
  });

  it('"Stop waiting" for an AI proposal ends the page\'s wait only: the phone still holds it, so an edit is still refused and the phone can still give', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    asTrouble(w).proposals.set(P, 'pending');
    const { sent: first } = await sendFor(w, REQ);
    await w.del(`/api/mandate/give-on-phone/${String(first.body.mandateId)}`);
    expect((await sendFor(w, { ...REQ, title: 'Small quotes' })).sent.body.code).toBe('phone_holds_other');
    expect((await sendFor(w, REQ)).sent.body.mandateId).toBe(first.body.mandateId);
    const { c } = await phoneOpens(w, phone);
    expect((await phoneSigns(w, phone, c)).status).toBe(201);
    await tick(w);
    expect(w.mandates.issued).toHaveLength(1);
  });

  describe('the same proposal on both devices: one mandate, never two', () => {
    const EDITED = { ...REQ, limits: { ...LIMITS, value_max: 500 } };
    const signHere = async (w: W, req: Record<string, unknown>) => {
      const p = await w.post('/api/mandate/prepare', { ...req, fromProposal: P });
      expect(p.body.blocked, p.text).toBeNull();
      return w.post('/api/mandate/sign', { ...req, planHash: p.body.planHash, fromProposal: P });
    };
    /** The AI's version waits on the phone, as the offer puts it there. */
    const offered = async () => {
      const w = await world({ touchHere: true });
      const phone = await makePhone();
      await w.addPhone(phone);
      asTrouble(w).proposals.set(P, 'pending');
      expect((await sendFor(w, REQ)).sent.status).toBe(200);
      const { c } = await phoneOpens(w, phone);
      return { w, phone, old: c };
    };
    const limitsIssued = (w: W) => w.mandates.issued.map(i => i.payload.bounds_hash);
    const hashOf = (limits: Record<string, unknown>) => computeBoundsHash({ ...limits, profile: SALES.id } as never, SALES);

    it('edited and given on the computer: a phone that signs the AI\'s version afterwards gives nothing', async () => {
      const { w, phone, old } = await offered();
      const r = await signHere(w, EDITED);
      expect(r.status, r.text).toBe(200);
      expect((await phoneSigns(w, phone, old)).status).toBe(201);
      w.clock.t += 2;
      await tick(w);
      expect(limitsIssued(w)).toEqual([hashOf(EDITED.limits)]);
    });

    it('given on the phone first, not yet in force: the computer refuses before the touch, and the phone\'s version comes into force', async () => {
      const { w, phone, old } = await offered();
      expect((await phoneSigns(w, phone, old)).status).toBe(201);
      const r = await signHere(w, EDITED);
      expect(r.status, r.text).toBe(422);
      expect(r.body.code).toBe('given_already');
      await tick(w);
      expect(limitsIssued(w)).toEqual([hashOf(REQ.limits)]);
      expect((await signHere(w, EDITED)).body.code, 'also once it is in force').toBe('given_already');
      expect(w.mandates.issued).toHaveLength(1);
    });

    it('the phone signs while the person is confirming on the computer: only the computer\'s becomes a mandate', async () => {
      const { w, phone, old } = await offered();
      const prev = w.as.extraRoutes!;
      let raced = false;
      w.as.extraRoutes = async c => {
        if (!raced && c.method === 'POST' && /\/grants$/.test(c.path)) {
          raced = true;   // the computer's grant arrives: the touch is given, the mandate is not requested yet
          expect((await phoneSigns(w, phone, old)).status).toBe(201);
          await tick(w);
        }
        return prev(c);
      };
      const r = await signHere(w, EDITED);
      expect(raced).toBe(true);
      expect(r.status, r.text).toBe(200);
      w.clock.t += 2;
      await tick(w);
      expect(limitsIssued(w)).toEqual([hashOf(EDITED.limits)]);
    });

    it('the Authority Server does not say whether the phone gave it: nothing is given here, and the page can try again', async () => {
      const { w } = await offered();
      const t = asTrouble(w);
      t.proposals.set(P, 'pending');
      t.fail.grants = 503;
      expect((await signHere(w, EDITED)).body.code).toBe('phone_unchecked');
      expect(w.mandates.issued).toHaveLength(0);
      t.fail.grants = 0;
      expect((await signHere(w, EDITED)).status).toBe(200);
    });
  });

  it('"Stop waiting" says whether the phone can still give: yes for an AI proposal, no for the person\'s own give', async () => {
    const w = await world();
    await w.addPhone(await makePhone());
    const t = asTrouble(w);
    t.proposals.set(P, 'pending');
    const { sent } = await sendFor(w, REQ);
    const stop = async (id: unknown) => (await w.del(`/api/mandate/give-on-phone/${String(id)}`)).body;
    expect(await stop(sent.body.mandateId)).toEqual({ ok: true, kept: true });
    // Rejected there, then sent again: now it is the person's own give, and the same button ends it.
    t.proposals.set(P, 'rejected');
    const { sent: own } = await sendFor(w, { ...REQ, title: 'Small quotes' });
    expect(own.status, own.text).toBe(200);
    expect(await stop(own.body.mandateId)).toEqual({ ok: true, kept: false });
  });

  it('a waiting give past its own end is replaced: the phone no longer offers it, and it could never be given', async () => {
    const w = await world();
    await w.addPhone(await makePhone());
    asTrouble(w).proposals.set(P, 'pending');
    const { sent: first } = await sendFor(w, REQ);
    w.clock.t += 3601;
    const { p, sent } = await sendFor(w, { ...REQ, title: 'Small quotes' });
    expect(p.body.phoneHoldsOther).toBeUndefined();
    expect(sent.status, sent.text).toBe(200);
    expect(sent.body.mandateId).not.toBe(first.body.mandateId);
    expect(Number(sent.body.expiresAt)).toBeGreaterThan(w.clock.t);
  });

  describe('a change the AI proposed, which keeps its mandate\'s id', () => {
    const offerChange = async (w: W, authz1: string, old: Record<string, unknown>, value: number) => {
      const changes = { limits: { value_max: value } };
      const prev = await w.get(`/api/mandate/change-preview?authorizationId=${authz1}&changes=${encodeURIComponent(JSON.stringify(changes))}`);
      expect(prev.status, prev.text).toBe(200);
      const offer = await call(w.gw.port, 'POST', '/internal/mandate/offer', { headers: { 'X-Internal-Secret': 'sekret' }, body: { proposalId: P, tool: 'change', args: { mandate_id: authz1, limits: changes.limits, mode: 'review', change: prev.body.diff }, old } });
      return { offer, body: { authorizationId: authz1, changes, sealedDiff: prev.body.diff, fromProposal: P } };
    };
    const heldOld = (w: W, authz1: string) => {
      const grant = (w.mandates.rows.at(-1)! as unknown as { grant: Record<string, unknown> }).grant;
      const old = { authorizationId: authz1, profileId: SALES.id, groupId: String(grant.group_id), ownerDid: w.rootDid, bounds: { profile: SALES.id, ...LIMITS }, context: REQ.scope, intent: REQ.intent, mode: 'review', expiresAt: grant.expires_at, title: 'Quotes' };
      w.held.set(authz1, old);
      return old;
    };

    it('offered to the phone, then given on the computer: it comes into force (it was refused after the touch)', async () => {
      const w = await world({ touchHere: true });
      await w.addPhone(await makePhone());
      asTrouble(w).proposals.set(P, 'pending');
      const p = await w.post('/api/mandate/prepare', REQ);
      const s1 = await w.post('/api/mandate/sign', { ...REQ, planHash: p.body.planHash });
      expect(s1.status, s1.text).toBe(200);
      const authz1 = String(s1.body.authorizationId);
      const { offer, body } = await offerChange(w, authz1, heldOld(w, authz1), 3000);
      expect(offer.body.ok, offer.text).toBe(true);
      const r = await w.post('/api/mandate/change', body);
      expect(r.status, r.text).toBe(200);
      expect(w.mandates.issued).toHaveLength(2);
      expect(w.mandates.issued[1].payload.bounds_hash).toBe(computeBoundsHash({ ...LIMITS, value_max: 3000, profile: SALES.id } as never, SALES));
    });

    it('from the Change screen, stopped and sent again: the same change is the one that waits, and the phone can still give it', async () => {
      const w = await world();
      const phone = await makePhone();
      await w.addPhone(phone);
      const { sent } = await prepareAndSend(w);
      const { c } = await phoneOpens(w, phone);
      expect((await phoneSigns(w, phone, c)).status).toBe(201);
      const authz1 = String((await w.get(`/api/mandate/give-on-phone/${String(sent.body.mandateId)}`)).body.authorizationId);
      heldOld(w, authz1);
      const changes = { limits: { value_max: 3000 } };
      const prev = await w.get(`/api/mandate/change-preview?authorizationId=${authz1}&changes=${encodeURIComponent(JSON.stringify(changes))}`);
      const send = () => w.post('/api/mandate/change-on-phone', { authorizationId: authz1, changes, sealedDiff: prev.body.diff });
      const first = await send();
      expect(first.status, first.text).toBe(200);
      expect((await w.del(`/api/mandate/give-on-phone/${String(first.body.mandateId)}`)).body).toEqual({ ok: true, kept: true });
      const again = await send();
      expect(again.status, again.text).toBe(200);
      expect(again.body).toMatchObject({ mandateId: first.body.mandateId, mandateVersion: 2 });
      const { c: change } = await phoneOpens(w, phone);
      expect((await phoneSigns(w, phone, change)).status).toBe(201);
      await tick(w);
      expect(w.mandates.issued).toHaveLength(2);
    });

    it('another change while the phone keeps the first one, also after that was rejected: refused in its own words', async () => {
      const w = await world();
      const phone = await makePhone();
      await w.addPhone(phone);
      const t = asTrouble(w);
      const { sent } = await prepareAndSend(w);
      const { c } = await phoneOpens(w, phone);
      expect((await phoneSigns(w, phone, c)).status).toBe(201);
      const authz1 = String((await w.get(`/api/mandate/give-on-phone/${String(sent.body.mandateId)}`)).body.authorizationId);
      const old = heldOld(w, authz1);
      t.proposals.set(P, 'pending');
      expect((await offerChange(w, authz1, old, 3000)).offer.body.ok).toBe(true);
      const second = await offerChange(w, authz1, old, 2000);
      expect((await w.post('/api/mandate/change-on-phone', second.body)).body.code).toBe('phone_keeps_change');
      t.proposals.set(P, 'rejected');
      expect((await w.post('/api/mandate/change-on-phone', second.body)).body.code).toBe('phone_keeps_change');
    });
  });

  it('two sends at the same moment prepare one give', async () => {
    const w = await world();
    await w.addPhone(await makePhone());
    asTrouble(w).proposals.set(P, 'pending');
    const p = await w.post('/api/mandate/prepare', REQ);
    const go = () => w.post('/api/mandate/give-on-phone', { planHash: p.body.planHash, ...REQ, fromProposal: P });
    const [a, b] = await Promise.all([go(), go()]);
    expect(a.body.mandateId, a.text + b.text).toBe(b.body.mandateId);
    expect(w.mandates.bodies).toHaveLength(1);
  });

  it('what the AI path offers is what the card sends for the same proposal (defaults of the area, name shown, no title): the card waits for that give', async () => {
    const w = await world();
    await w.addPhone(await makePhone());
    asTrouble(w).proposals.set(P, 'pending');
    w.mandates.identity = { verified: true, always: false };
    // The AI leaves out what the area has a default for.
    const fields = SALES.boundsSchema.fields as Record<string, { default?: unknown }>;
    const named = Object.fromEntries(Object.entries(LIMITS).filter(([k]) => fields[k]?.default === undefined));
    expect(Object.keys(named).length, 'the area has defaults to fill').toBeLessThan(Object.keys(LIMITS).length);
    const args = { profile: 'sales', limits: named, scope: { currency: 'EUR' }, intent: REQ.intent, mode: 'review', duration_hours: 1 };
    const offer = await call(w.gw.port, 'POST', '/internal/mandate/offer', { headers: { 'X-Internal-Secret': 'sekret' }, body: { proposalId: P, tool: 'create', args } });
    expect(offer.body.ok, offer.text).toBe(true);
    // As the page builds it (apps/ui lib/card-give.tsx): every field of the area, its default where the AI named none.
    const withDefaults = (v: Record<string, unknown>, s: { keyOrder: string[]; fields: Record<string, { default?: unknown }> }) => Object.fromEntries(s.keyOrder.filter(k => k !== 'profile' && k !== 'path').map(k => [k, v[k] ?? s.fields[k]?.default]).filter(([, x]) => typeof x === 'string' || typeof x === 'number'));
    const card = { team: 'personal', profile: SALES.id, limits: withDefaults(args.limits, SALES.boundsSchema), scope: withDefaults(args.scope, SALES.scopeSchema), intent: REQ.intent, mode: 'review', ttlSeconds: 3600, title: '', discloseIdentity: true };
    const { sent } = await sendFor(w, card);
    expect(sent.status, sent.text).toBe(200);
    expect(sent.body.mandateId).toBe(offer.body.mandateId);
  });

  it('a sign-in that ran out (401) on the mandate request keeps the give; a non-final trouble is written to the log once per give and reason', async () => {
    const { vi } = await import('vitest');
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const t = asTrouble(w);
    const { sent } = await prepareAndSend(w);
    const id = String(sent.body.mandateId);
    const { c } = await phoneOpens(w, phone);
    expect((await phoneSigns(w, phone, c)).status).toBe(201);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      t.fail.mandatePostStatus = 401; t.fail.mandatePosts = 3;
      for (let i = 0; i < 3; i++) { expect(await tick(w)).toEqual({ done: [], refused: [] }); w.clock.t += 2; }
      expect(w.gw.ceremony!().grants!.phoneGives.get(id)).not.toBeNull();
      const lines = warn.mock.calls.map(x => String(x[0])).filter(x => x.includes(id));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('as_not_now');
    } finally { warn.mockRestore(); }
    expect((await tick(w)).done).toEqual([id]);
  });

  it('a cancelled wait is gone: asked again, nothing waits', async () => {
    const w = await world();
    await w.addPhone(await makePhone());
    const { sent } = await prepareAndSend(w);
    const id = String(sent.body.mandateId);
    expect((await w.get(`/api/mandate/give-on-phone/${id}`)).body).toEqual({ state: 'waiting' });
    const d = await w.del(`/api/mandate/give-on-phone/${id}`);
    expect(d.status, d.text).toBe(200);
    expect(d.body).toEqual({ ok: true, kept: false });
    expect((await w.get(`/api/mandate/give-on-phone/${id}`)).body).toEqual({ state: 'unknown' });
  });

  it('with the switch on the phone give carries the title in the body itself, beside the give\'s own copy', async () => {
    titleSealing.on = true;
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    await prepareAndSend(w);
    const { c } = await phoneOpens(w, phone);
    expect([c.title, c.give.title]).toEqual(['Quotes', 'Quotes']);
  });

  it('the sealed request stays the body: the computer opens scope and intent from it after the grant', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const { sent } = await prepareAndSend(w);
    const { c } = await phoneOpens(w, phone);
    await phoneSigns(w, phone, c);
    const row = w.mandates.rows.at(-1)!;
    const body = await w.gw.grants!.openBody({ mandateId: String(sent.body.mandateId), version: 1, grantHash: row.grantHash });
    expect(body).toEqual({ scope: REQ.scope, intent: REQ.intent });
  });

  it('a change sent to the phone carries the version it continues (plaintext from this computer), which the phone checks against that grant', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    // version 1, given on the phone
    const { sent } = await prepareAndSend(w);
    const first = await phoneOpens(w, phone);
    expect((await phoneSigns(w, phone, first.c)).status).toBe(201);
    const done = await w.get(`/api/mandate/give-on-phone/${String(sent.body.mandateId)}`);
    expect(done.body).toMatchObject({ state: 'done' });
    const authz1 = String(done.body.authorizationId);
    const v1 = w.mandates.rows.at(-1)!;
    const v1Grant = (v1 as unknown as { grant: Record<string, unknown> }).grant;
    w.held.set(authz1, { authorizationId: authz1, profileId: SALES.id, groupId: 'personal', ownerDid: w.rootDid, bounds: { profile: SALES.id, ...LIMITS }, context: REQ.scope, intent: REQ.intent, mode: 'review', expiresAt: v1Grant.expires_at });

    // version 2: a higher limit, sent to the phone
    const CHANGE = { ...REQ, limits: { ...LIMITS, value_max: 3000 }, replaces: authz1 };
    const p = await w.post('/api/mandate/prepare', CHANGE);
    expect(p.status, p.text).toBe(200);
    const r = await w.post('/api/mandate/give-on-phone', { planHash: p.body.planHash, ...CHANGE });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ mandateVersion: 2 });
    const { c } = await phoneOpens(w, phone);
    expect(c.give.op).toBe('change');
    expect(c.give.previous).toMatchObject({ mandate_version: 1, intent: REQ.intent, scope: REQ.scope, expires_at: v1Grant.expires_at });
    expect(c.give.previous.bounds.value_max).toBe(1000);
    // what the phone recomputes from those values is what version 1's grant carries
    expect(computeBoundsHash(c.give.previous.bounds, c.give.previous.profile)).toBe(v1Grant.bounds_hash);
    expect(computeScopeHash(c.give.previous.scope, c.give.previous.profile)).toBe(v1Grant.scope_hash);
    expect(computeIntentHash(c.give.previous.intent)).toBe((v1Grant.gate_content_hashes as Record<string, string>).intent);
  });

  it('a change whose previous version this computer cannot read is not sent to the phone', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const { sent } = await prepareAndSend(w);
    const first = await phoneOpens(w, phone);
    await phoneSigns(w, phone, first.c);
    const done = await w.get(`/api/mandate/give-on-phone/${String(sent.body.mandateId)}`);
    const authz1 = String(done.body.authorizationId);
    const before = w.mandates.bodies.length;
    const CHANGE = { ...REQ, limits: { ...LIMITS, value_max: 3000 }, replaces: authz1 };
    const p = await w.post('/api/mandate/prepare', CHANGE);
    const r = await w.post('/api/mandate/give-on-phone', { planHash: p.body.planHash, ...CHANGE });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'grant_refused', grantCode: 'previous_unknown' });
    expect(w.mandates.bodies).toHaveLength(before);
  });

  it('an extension on the phone (DEC-90): only the end moves, under the same authorization; requested as a renewal once the phone gives it', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const { sent } = await prepareAndSend(w);
    const first = await phoneOpens(w, phone);
    expect((await phoneSigns(w, phone, first.c)).status).toBe(201);
    const done = await w.get(`/api/mandate/give-on-phone/${String(sent.body.mandateId)}`);
    const authz1 = String(done.body.authorizationId);
    const v1Grant = (w.mandates.rows.at(-1)! as unknown as { grant: Record<string, unknown> }).grant;
    const groupId = String(first.c.give.place.group_id);
    w.held.set(authz1, { authorizationId: authz1, profileId: SALES.id, groupId, ownerDid: w.rootDid, bounds: { profile: SALES.id, ...LIMITS }, context: REQ.scope, intent: REQ.intent, mode: 'review', expiresAt: v1Grant.expires_at });

    const RENEW = { authorizationId: authz1, profileId: SALES.id, groupId, bounds: { profile: SALES.id, ...LIMITS }, context: REQ.scope, intent: REQ.intent, mode: 'review', domain: 'sales', ttlSeconds: 7 * 86400 };
    const r = await w.post('/api/mandate/renew-on-phone', RENEW);
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ mandateVersion: 2 });
    const issuedBefore = w.mandates.issued.length;
    const { c } = await phoneOpens(w, phone);
    expect(c.give).toMatchObject({ op: 'change', renewal: true });
    expect(c.give.place.authorization_id).toBe(authz1);
    expect(c.give.previous).toMatchObject({ mandate_version: 1, expires_at: v1Grant.expires_at });
    expect(c.give.payload.bounds_hash).toBe(v1Grant.bounds_hash);
    expect(c.give.payload.expires_at).toBeGreaterThan(v1Grant.expires_at as number);
    expect(w.mandates.issued.length).toBe(issuedBefore);
    expect((await phoneSigns(w, phone, c)).status).toBe(201);
    const fin = await w.get(`/api/mandate/give-on-phone/${String(r.body.mandateId)}`);
    expect(fin.body).toMatchObject({ state: 'done', authorizationId: authz1 });
    expect(w.mandates.posts.at(-1)!.body).toMatchObject({ authorization_id: authz1, renew: true });
  });

  it('an extension whose previous version this computer cannot read is not sent to the phone', async () => {
    const w = await world();
    await w.addPhone(await makePhone());
    const r = await w.post('/api/mandate/renew-on-phone', { authorizationId: 'authz_00000000-0000-4000-8000-0000000000aa', profileId: SALES.id, groupId: 'personal', bounds: { profile: SALES.id, ...LIMITS }, context: REQ.scope, intent: REQ.intent, mode: 'review', domain: 'sales', ttlSeconds: 3600 });
    expect(r.status).toBe(422);
    expect(w.mandates.bodies).toHaveLength(0);
  });

  it('the Change screen (and Extend) on a computer without Touch ID: the change it showed goes to the phone, a different one is refused', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const { sent } = await prepareAndSend(w);
    const first = await phoneOpens(w, phone);
    expect((await phoneSigns(w, phone, first.c)).status).toBe(201);
    const authz1 = String((await w.get(`/api/mandate/give-on-phone/${String(sent.body.mandateId)}`)).body.authorizationId);
    const v1Grant = (w.mandates.rows.at(-1)! as unknown as { grant: Record<string, unknown> }).grant;
    w.held.set(authz1, { authorizationId: authz1, profileId: SALES.id, groupId: String(first.c.give.place.group_id), ownerDid: w.rootDid, bounds: { profile: SALES.id, ...LIMITS }, context: REQ.scope, intent: REQ.intent, mode: 'review', expiresAt: v1Grant.expires_at, title: 'Quotes' });
    const changes = { durationHours: 5 };
    const prev = await w.get(`/api/mandate/change-preview?authorizationId=${authz1}&changes=${encodeURIComponent(JSON.stringify(changes))}`);
    expect(prev.status, prev.text).toBe(200);
    // this computer cannot sign it itself
    const here = await w.post('/api/mandate/change', { authorizationId: authz1, changes, sealedDiff: prev.body.diff });
    expect(here.body).toMatchObject({ grantCode: 'no_check_key' });
    // a different change than the one shown is not sent
    const other = await w.post('/api/mandate/change-on-phone', { authorizationId: authz1, changes: { limits: { value_max: 5 } }, sealedDiff: prev.body.diff });
    expect([other.status, other.body.code]).toEqual([422, 'changed_since_proposal']);
    const bodies = w.mandates.bodies.length;
    const r = await w.post('/api/mandate/change-on-phone', { authorizationId: authz1, changes, sealedDiff: prev.body.diff });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ mandateVersion: 2 });
    expect(w.mandates.bodies.length).toBe(bodies + 1);
    const { c } = await phoneOpens(w, phone);
    expect(c.give.op).toBe('change');
    expect(c.give.previous).toMatchObject({ mandate_version: 1, expires_at: v1Grant.expires_at });
    expect((await phoneSigns(w, phone, c)).status).toBe(201);
    expect((await w.get(`/api/mandate/give-on-phone/${String(r.body.mandateId)}`)).body).toMatchObject({ state: 'done' });
  });

  it('a give for an AI proposal carries its id to the phone, and asked again for that proposal the waiting give is the answer (one give per proposal)', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    const p = await w.post('/api/mandate/prepare', REQ);
    expect(p.status, p.text).toBe(200);
    const first = await w.post('/api/mandate/give-on-phone', { planHash: p.body.planHash, ...REQ, fromProposal: 'prop_offer_0001' });
    expect(first.status, first.text).toBe(200);
    const { c } = await phoneOpens(w, phone);
    expect(c.give.proposal_id).toBe('prop_offer_0001');
    const again = await w.post('/api/mandate/give-on-phone', { planHash: p.body.planHash, ...REQ, fromProposal: 'prop_offer_0001' });
    expect(again.status, again.text).toBe(200);
    expect(again.body.mandateId).toBe(first.body.mandateId);
    expect(w.mandates.bodies, 'nothing prepared a second time').toHaveLength(1);
    // a give without a proposal (the person's own, from the give page) carries no id
    const own = await w.post('/api/mandate/give-on-phone', { planHash: p.body.planHash, ...REQ, personsWords: ['title', 'intent'] });
    expect(own.status, own.text).toBe(200);
    expect(own.body.mandateId).not.toBe(first.body.mandateId);
    const { c: c2 } = await phoneOpens(w, phone);
    expect(c2.give.proposal_id).toBeUndefined();
    expect((c2.give as unknown as { shown?: { persons_words?: string[] } }).shown?.persons_words, 'the phone is told whose words they are').toEqual(['title', 'intent']);
  });

  it('the AI path offers its proposal to the phone (POST /internal/mandate/offer): only with the internal secret, never without a proposal id', async () => {
    const w = await world();
    await w.addPhone(await makePhone());
    const no = await call(w.gw.port, 'POST', '/internal/mandate/offer', { body: { proposalId: 'prop_offer_0002', tool: 'create', args: {} } });
    expect(no.status).toBe(401);
    const bad = await call(w.gw.port, 'POST', '/internal/mandate/offer', { headers: { 'X-Internal-Secret': 'sekret' }, body: { tool: 'create', args: {} } });
    expect(bad.status).toBe(400);
    expect(w.mandates.bodies).toHaveLength(0);
  });

  it('an AI-proposed CHANGE is offered to the phone when it arrives: op change, naming the proposal, with the version it continues', async () => {
    const w = await world();
    const phone = await makePhone();
    await w.addPhone(phone);
    asTrouble(w).proposals.set('prop_change_0001', 'pending'); // the AI's request is still open at the Authority Server
    const { sent } = await prepareAndSend(w);
    const first = await phoneOpens(w, phone);
    expect((await phoneSigns(w, phone, first.c)).status).toBe(201);
    const authz1 = String((await w.get(`/api/mandate/give-on-phone/${String(sent.body.mandateId)}`)).body.authorizationId);
    const v1Grant = (w.mandates.rows.at(-1)! as unknown as { grant: Record<string, unknown> }).grant;
    const old = { authorizationId: authz1, profileId: SALES.id, groupId: String(first.c.give.place.group_id), ownerDid: w.rootDid, bounds: { profile: SALES.id, ...LIMITS }, context: REQ.scope, intent: REQ.intent, mode: 'review', expiresAt: v1Grant.expires_at, title: 'Quotes' };
    w.held.set(authz1, old);
    // what the Setup tool seals into the proposal: the old mandate's id, the changes, the resulting mode, the diff it computed
    const prev = await w.get(`/api/mandate/change-preview?authorizationId=${authz1}&changes=${encodeURIComponent(JSON.stringify({ limits: { value_max: 3000 } }))}`);
    expect(prev.status, prev.text).toBe(200);
    const args = { mandate_id: authz1, limits: { value_max: 3000 }, mode: 'review', change: prev.body.diff };
    const r = await call(w.gw.port, 'POST', '/internal/mandate/offer', { headers: { 'X-Internal-Secret': 'sekret' }, body: { proposalId: 'prop_change_0001', tool: 'change', args, old } });
    expect(r.status, r.text).toBe(200);
    expect(r.body, r.text).toMatchObject({ ok: true, mandateVersion: 2 });
    const { c } = await phoneOpens(w, phone);
    expect(c.give.op).toBe('change');
    expect(c.give.proposal_id).toBe('prop_change_0001');
    expect(c.give.bounds.value_max).toBe(3000);
    expect(c.give.previous).toMatchObject({ mandate_version: 1 });
    const given = (q: string) => call(w.gw.port, 'GET', `/internal/mandate/given/${q}`, { headers: { 'X-Internal-Secret': 'sekret' } });
    // before the phone gives: the give waits; the AI path says so, never "the person signed their own version"
    expect((await given('prop_change_0001')).body).toEqual({ waiting: true });
    expect((await phoneSigns(w, phone, c)).status).toBe(201);
    const done = await w.get(`/api/mandate/give-on-phone/${String(r.body.mandateId)}`);
    expect(done.body).toMatchObject({ state: 'done' });
    // after: the mandate the proposal put in force, named for the AI
    expect((await given('prop_change_0001')).body).toEqual({ given: { authorizationId: done.body.authorizationId, op: 'change', via: 'phone' } });
    expect((await given('prop_unknown_01')).body).toEqual({});
    expect((await call(w.gw.port, 'GET', '/internal/mandate/given/prop_change_0001', {})).status).toBe(401);
  });

  it('a page that asks after a give is waiting for it: the background completion leaves the request to that page (it shows Signed first)', async () => {
    const { pageIsWaiting } = await import('../../lib/mandate-ceremony');
    const w = await world();
    // the page that sent it waits for it from that moment (its first poll comes 2 s later; the phone can be quicker)
    const phone = await makePhone();
    await w.addPhone(phone);
    const { sent } = await prepareAndSend(w);
    const id = String(sent.body.mandateId);
    expect(pageIsWaiting(id)).toBe(true);
    // once the page has heard the end of its give it no longer waits — a later version of the same mandate (a change keeps the
    // id) is then the background completion's to close
    const { c } = await phoneOpens(w, phone);
    expect((await phoneSigns(w, phone, c)).status).toBe(201);
    expect((await w.get(`/api/mandate/give-on-phone/${id}`)).body).toMatchObject({ state: 'done' });
    expect(pageIsWaiting(id)).toBe(false);
  });
});

