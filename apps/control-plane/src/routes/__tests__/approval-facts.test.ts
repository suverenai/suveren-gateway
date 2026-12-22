/**
 * What an AI is told about approval before it proposes a mandate in a team (lib/approval-facts.ts), through the REAL internal route
 * `/internal/mandate` and the real ceremony and grant code (the same rig as mandate-grants.test.ts: only the Authority Server's
 * network and the native helper are stand-ins).
 *
 *   - the facts: who has to approve above what, how many, and whether each colleague can now (device keys, on the verified list);
 *   - the dry run of a proposal refuses with `approval_not_ready` when the give would be refused for the colleagues, never later
 *     on the page; a limit above the cap with too few ready colleagues is refused, a limit within the cap is not;
 *   - nothing changes without device keys, in a personal workspace, or for a team without an approval cap.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as dk from '@hap/core/device-keys';
import { decodeMandateBlob } from '@hap/core';
import { StubAs } from '../../__tests__/helpers/stub-as';
import { StubMandates } from '../../__tests__/helpers/stub-as-mandates';
import { bootGateway, call, sessionHeaders, type GatewayRig } from '../../__tests__/helpers/device-rig';
import { PlatformHelper } from '../../lib/platform-helper';
import { PlatformChecks } from '../../lib/platform-checks';
import { TeamTrustStore } from '../../lib/team-trust-store';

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

/** `env` is read at every start of the helper process: a test changes it, then ends the process (`close`) to apply it. */
const fakeHost = (env: Record<string, string> = {}): PlatformHelper => {
  const h = new PlatformHelper({ platform: 'darwin',  locate: () => ({ spec: { command: process.execPath, args: [FAKE], env: { ...process.env, ...env }, files: [] } }), idleMs: 30, touchTimeoutMs: 20_000 });
  hosts.push(h);
  return h;
};

// ─── another person with a device chain (an approver) ───────────────────────

async function person() {
  const { seed } = await dk.generateRecoveryCode();
  const root = await dk.deriveRootKey(seed);
  const priv = new Uint8Array((await import('node:crypto')).randomBytes(32));
  const pub = await dk.ed25519PublicKey(priv);
  const rec = await dk.buildDeviceRecord({ sign_pub: dk.b64uEncode(pub), read_pub: dk.b64uEncode(new Uint8Array(32).fill(5)), kind: 'gateway', label: 'Their computer', keystore: 'software' }, pub);
  const e0 = dk.buildEntry({ root_did: root.did, seq: 0, prev: null, op: 'genesis', created_at: Math.floor(Date.now() / 1000), signer: 'root', device: rec });
  e0.sigs.push(await dk.signEntry(e0, 'root', root.privateSeed), await dk.signEntry(e0, rec.key_id, priv));
  await dk.verifyChain({ expectedRootDid: root.did, entries: [e0] });
  return { did: root.did, entries: [e0] };
}

async function world(o: { checkKey?: boolean } = {}) {
  const readsState: { held: Array<Record<string, unknown>>; signed: (id: string) => Promise<unknown> } = { held: [], signed: async () => ({ refusal: 'none', code: 'MANDATE_NOT_ACTIVE' }) };
  const as = await new StubAs().listen();
  open.push(as);
  const mandates = new StubMandates(as, SALES);
  const delivered: unknown[] = [];
  const flags = { failDelivery: false };
  const helperEnv: Record<string, string> = {};
  const helper = fakeHost(helperEnv);
  const gw: GatewayRig = await bootGateway({ as, platform: helper, mandate: { deliver: async a => { if (flags.failDelivery) throw new Error('mcp down'); delivered.push(a); }, reads: { heldBack: async () => readsState.held as never, signedMandate: id => readsState.signed(id) as never } }, });
  open.push(gw);
  const session = await gw.unlock();
  const h = sessionHeaders(session);
  const post = (path: string, body: unknown = {}) => call(gw.port, 'POST', path, { headers: h, body });
  const start = await post('/auth/device/setup/start', o.checkKey === false ? {} : { checkKey: true });
  expect(start.status).toBe(200);
  const fin = await post('/auth/device/setup/finish', { setupId: start.body.setupId, enrolmentCode: as.issueEnrolmentCode() });
  expect(fin.status).toBe(200);
  mandates.users.set('u1', { did: String(start.body.rootDid) });
  // The page prepares first and echoes the plan's hash with the give (the gateway refuses a give that differs from what was prepared).
  const sign = async (body: Record<string, unknown> = {}) => {
    const req = { ...REQ, ...body };
    const p = await post('/api/mandate/prepare', req);
    if (p.status !== 200) return p;
    return post('/api/mandate/sign', { planHash: p.body.planHash, ...req });
  };
  const internal = (path: string, body: unknown) => call(gw.port, 'POST', path, { headers: { 'x-internal-secret': 'sekret' }, body, origin: null });
  const spy = vi.spyOn(PlatformChecks.prototype, 'sign');
  /** From now on the helper behaves like this (set-up needed its own good touch first). */
  const helperNow = (env: Record<string, string>): void => { Object.assign(helperEnv, env); helper.close(); };
  return { as, flags, readsState, mandates, gw, h, post, sign, internal, delivered, helperNow, rootDid: String(start.body.rootDid), recoveryCode: String(start.body.recoveryCode), keyId: String(start.body.deviceKeyId), touches: spy };
}
type W = Awaited<ReturnType<typeof world>>;

/**
 * The team's member list as this gateway VERIFIED it (DEC-73): who counts as a colleague is no longer a per-computer confirmation. Here the
 * verified state is written into the sealed slot the way a successful verification does it (the verification itself, with real chains and
 * real signed lists, is in lib/__tests__/team-trust.test.ts); a fresh state means no fetch is made.
 */
function listTeam(w: W, others: Array<{ did: string }>, version = 1): void {
  new TeamTrustStore(w.gw.vault).accept('g_team', {
    adminDid: w.rootDid, version, hash: `sha256:${String(version).repeat(64).slice(0, 64)}`,
    members: [{ did: w.rootDid, name: 'The admin' }, ...others.map((o, i) => ({ did: o.did, name: `Colleague ${i + 1}` }))],
    verifiedAt: Math.floor(Date.now() / 1000),
  });
}

// ─── a team with approvers (two colleagues, two approvals), as the Authority Server's settings name them ──────────────────────────

const CAPS = { value_max: { value: 500, kind: 'approval' as const } };

async function team(w: W, o: { approvals?: number; approvers?: string[] } = {}) {
  const ap = await person();
  const ap2 = await person();
  w.as.otherChains.set(ap.did, ap.entries);
  w.as.otherChains.set(ap2.did, ap2.entries);
  w.mandates.users.set('u_ap', { did: ap.did });
  w.mandates.users.set('u_ap2', { did: ap2.did });
  w.mandates.members = [{ id: 'u1', name: 'Anna' }, { id: 'u_ap', name: 'Ben' }, { id: 'u_ap2', name: 'Clara' }];
  const approvers = o.approvers ?? ['u_ap', 'u_ap2'];
  w.mandates.team = { approvers, approvals: o.approvals ?? 2, caps: CAPS };
  return { ap, ap2 };
}

const dry = (w: W, limits: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  w.internal('/internal/mandate', { dryRun: true, request: { profile: 'sales', limits, scope: { currency: 'EUR' }, intent: 'Why: quotes wait two days.', mode: 'review', durationHours: 1, title: 'Quotes', team: 'g_team', ...extra } });
const facts = (w: W) => w.internal('/internal/mandate', { dryRun: true, request: { profile: 'sales', approvalFacts: true, team: 'g_team' } });

describe('the facts: who approves above what, and can they now', () => {
  it('names the limit, the count and each colleague with what is missing; the person is never one of them', async () => {
    const w = await world();
    const t = await team(w);
    const none = await facts(w);
    expect(none.status, none.text).toBe(200);
    expect(none.body.approval).toMatchObject({
      team: 'Sales Vienna', approvals: 2, ready: false,
      limits: [expect.objectContaining({ field: 'value_max', value: 500 })],
    });
    const byName = Object.fromEntries(((none.body as any).approval.colleagues as Array<{ name: string; ready: boolean; why?: string }>).map(c => [c.name, c]));
    expect(byName).toEqual({ Ben: { name: 'Ben', ready: false, why: 'not_listed' }, Clara: { name: 'Clara', ready: false, why: 'not_listed' } });
    // on the verified member list: ready
    listTeam(w, [t.ap, t.ap2]);
    const listed = await facts(w);
    expect(listed.body.approval).toMatchObject({ ready: true, colleagues: [{ name: expect.any(String), ready: true }, { name: expect.any(String), ready: true }] });
    // one without a device chain is named as that
    w.mandates.users.get('u_ap2')!.chain = false;
    const noDevice = await facts(w);
    expect((noDevice.body as any).approval.ready).toBe(false);
    expect(((noDevice.body as any).approval.colleagues as Array<{ name: string; why?: string }>).find(c => c.name === 'Clara')).toMatchObject({ ready: false, why: 'no_device' });
    // no touch, nothing written
    expect(w.touches).not.toHaveBeenCalled();
    expect(w.mandates.posts).toEqual([]);
  });

  it('fewer colleagues than approvals is not ready (one colleague, two approvals)', async () => {
    const w = await world();
    const t = await team(w, { approvers: ['u_ap'], approvals: 2 });
    listTeam(w, [t.ap]);
    const r = await facts(w);
    expect(r.body.approval).toMatchObject({ approvals: 2, ready: false, colleagues: [{ name: 'Ben', ready: true }] });
  });

  it('says nothing (null) for a team that has no approval cap and for a personal workspace', async () => {
    const w = await world();
    await team(w);
    w.mandates.team = { approvers: ['u_ap', 'u_ap2'], approvals: 2, caps: {} };
    expect((await facts(w)).body.approval).toBeNull();
    w.mandates.team = { approvers: [], approvals: 1, caps: CAPS };   // no approvers: the cap is hard, nobody approves anything
    expect((await facts(w)).body.approval).toBeNull();
    const personal = await w.internal('/internal/mandate', { dryRun: true, request: { profile: 'sales', approvalFacts: true, team: 'personal' } });
    expect(personal.body.approval).toBeNull();
  });
});

describe('the dry run of a proposal: refused now, with the facts, when the give could not be made', () => {
  it('a colleague not on the member list blocks the proposal, whatever the limits', async () => {
    const w = await world();
    const t = await team(w);
    listTeam(w, [t.ap]);   // Clara is missing
    const r = await dry(w, { ...LIMITS, value_max: 100 });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'approval_not_ready', approval: { ready: false } });
    expect(((r.body as any).approval.colleagues as Array<{ name: string; ready: boolean; why?: string }>).filter(c => !c.ready)).toEqual([{ name: 'Clara', ready: false, why: 'not_listed' }]);
    // the page's own prepare is unchanged (it says its own blocked code)
    const prep = await w.post('/api/mandate/prepare', { ...REQ, team: 'g_team' });
    expect(prep.body).toMatchObject({ blocked: { code: 'approver_not_in_team_list' } });
  });

  it('everyone ready: a limit above the cap is accepted (a colleague will approve above it)', async () => {
    const w = await world();
    const t = await team(w);
    listTeam(w, [t.ap, t.ap2]);
    const r = await dry(w, { ...LIMITS, value_max: 1000 });
    expect(r.status, r.text).toBe(200);
  });

  it('a colleague without a device blocks the proposal and is named as that', async () => {
    const w = await world();
    const t = await team(w);
    listTeam(w, [t.ap, t.ap2]);
    w.mandates.users.get('u_ap2')!.chain = false;
    const r = await dry(w, { ...LIMITS, value_max: 100 });
    expect(r.body).toMatchObject({ code: 'approval_not_ready' });
    expect(((r.body as any).approval.colleagues as Array<{ name: string; why?: string }>).find(c => c.name === 'Clara')?.why).toBe('no_device');
  });

  it('too few colleagues for the approvals: a limit above the cap is refused (with the limit named), one within it is not', async () => {
    const w = await world();
    const t = await team(w, { approvers: ['u_ap'], approvals: 2 });
    listTeam(w, [t.ap]);
    const above = await dry(w, { ...LIMITS, value_max: 1000 });
    expect(above.status).toBe(422);
    expect(above.body).toMatchObject({ code: 'approval_not_ready', approval: { approvals: 2, ready: false }, exceeds: expect.any(Array) });
    expect((above.body.exceeds as string[]).length).toBeGreaterThan(0);
    const within = await dry(w, { ...LIMITS, value_max: 400 });
    expect(within.status, within.text).toBe(200);
  });

  it('no team approval cap, or no device keys: nothing changes', async () => {
    const w = await world();
    await team(w);
    w.mandates.team = { approvers: ['u_ap', 'u_ap2'], approvals: 2, caps: {} };
    expect((await dry(w, LIMITS)).status).toBe(200);
    const personal = await w.internal('/internal/mandate', { dryRun: true, request: { profile: 'sales', limits: LIMITS, scope: { currency: 'EUR' }, intent: 'Why.', mode: 'review', durationHours: 1, team: 'personal' } });
    expect(personal.status, personal.text).toBe(200);
  });
});
