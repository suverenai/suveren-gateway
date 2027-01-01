/**
 * Who is a colleague: the team's signed member list, fetched and verified on the gateway (DEC-73, design 20.21.6; build step 3).
 *
 * Real hap-core objects: real device chains, real device keys, real platform checks (ECDSA P-256 over the object hash), real signed lists,
 * anchors and leaves, built HERE and verified by `refreshTeamTrust` with hap-core, and the real sealed vault slot. The only stand-in is the
 * Authority Server's network: a function that serves what a test puts in it, including what a hacked server would serve (an extra member, another
 * admin, an older list after a newer one, a second list at the same version). The two-gateways-and-a-real-Authority-Server case belongs to
 * suveren-e2e (test/team-trust-gateway.test.ts); this file pins the verification and the rules around it.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { webcrypto } from 'node:crypto';
import {
  b64uEncode, buildAnchor, buildEntry, buildLeave, buildMemberList, buildTeamMember, deriveRootKey, ecdsaRawToDer, ed25519PublicKey,
  entryHash, keyIdOf, memberListHash, objectHash, randomBytes, signEntry, signObject, verifyChain,
  type ChainState, type CheckKey, type DeviceRecord, type MemberList,
} from '@hap/core/device-keys';
import { Vault } from '../lib/vault';
import { TeamTrustStore, TeamTrustRefused, type VerifiedTeam } from '../lib/team-trust-store';
import { refreshTeamTrust, honouredTeam, teamTrustFresh, ensureTeamTrust, TEAM_TRUST_GRACE_SECONDS, TEAM_TRUST_REFRESH_SECONDS, type TeamTrustEnv } from '../lib/team-trust';

const FAST = { scrypt: { N: 1024, r: 8, p: 1 } };
const TEAM = 'team_one';
const now0 = 1_800_000_000;

async function vault() {
  const v = new Vault(mkdtempSync(join(tmpdir(), 'team-trust-')), { ...FAST, deviceKeys: true });
  await v.createWithPassword('correct horse battery', 'u1');
  return v;
}

// ─── people with real chains ────────────────────────────────────────────────

async function checkOver(priv: webcrypto.CryptoKey, hash: string): Promise<{ signature: string }> {
  const digest = Buffer.from(hash.slice('sha256:'.length), 'hex');
  const raw = new Uint8Array(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, digest));
  return { signature: b64uEncode(ecdsaRawToDer(raw)) };
}

async function person(name: string) {
  const root = await deriveRootKey(randomBytes(16));
  const seed = randomBytes(32);
  const signPub = await ed25519PublicKey(seed);
  const kp = (await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as webcrypto.CryptoKeyPair;
  const check: CheckKey = { type: 'platform', pub: b64uEncode(new Uint8Array(await webcrypto.subtle.exportKey('raw', kp.publicKey))) };
  const record: DeviceRecord = { key_id: await keyIdOf(signPub), sign_pub: b64uEncode(signPub), read_pub: b64uEncode(randomBytes(32)), kind: 'gateway', label: `${name}'s computer`, keystore: 'platform', check };
  const g = buildEntry({ root_did: root.did, seq: 0, prev: null, op: 'genesis', created_at: now0, signer: 'root', device: record });
  const h = await entryHash(g);
  g.sigs = [await signEntry(g, 'root', root.privateSeed), await signEntry(g, record.key_id, seed)];
  g.checks = [{ by: record.key_id, check: await checkOver(kp.privateKey, h) }];
  const state: ChainState = await verifyChain({ expectedRootDid: root.did, entries: [g] });
  return { name, did: root.did, seed, keyId: record.key_id, checkPriv: kp.privateKey, entries: [g], state };
}
type Person = Awaited<ReturnType<typeof person>>;

// ─── signed objects ─────────────────────────────────────────────────────────

let tick = 0;
const nonce = () => b64uEncode(randomBytes(16));

async function listOf(o: { version: number; prev: MemberList | null; members: Person[]; admin: Person; handover?: Person; names?: string; team?: string }) {
  const { admin } = o;
  const members = await Promise.all(o.members.map(m => buildTeamMember(m.did, `${o.names ?? 'Name'} of ${m.name}`)));
  members.sort((a, b) => (a.did < b.did ? -1 : 1));
  const old = o.handover;
  const list = buildMemberList({
    team_id: o.team ?? TEAM, version: o.version, prev: o.prev ? await memberListHash(o.prev) : null, admin_did: admin.did, members,
    handover: old ? { admin_did: old.did, key_id: old.keyId, chain_seq: old.state.head.seq, chain_head: old.state.head.hash } : null,
    key_id: admin.keyId, chain_seq: admin.state.head.seq, chain_head: admin.state.head.hash, created_at: now0 + (tick++), nonce: nonce(),
  });
  const hash = await objectHash(list);
  const sigs: unknown[] = [{ key_id: admin.keyId, sig: await signObject(list, admin.seed), check: await checkOver(admin.checkPriv, hash) }];
  if (old) sigs.push({ key_id: old.keyId, sig: await signObject(list, old.seed), check: await checkOver(old.checkPriv, hash) });
  return { list, sigs };
}

async function anchorOf(m: Person, admin: Person, team = TEAM) {
  const anchor = buildAnchor({ member_did: m.did, team_id: team, admin_did: admin.did, version: 1, prev: null, key_id: m.keyId, chain_seq: m.state.head.seq, chain_head: m.state.head.hash, created_at: now0, nonce: nonce() });
  return { anchor, sig: await signObject(anchor, m.seed), check: await checkOver(m.checkPriv, await objectHash(anchor)) };
}

async function leaveOf(m: Person, listVersion: number) {
  const leave = buildLeave({ member_did: m.did, team_id: TEAM, list_version: listVersion, key_id: m.keyId, chain_seq: m.state.head.seq, chain_head: m.state.head.hash, created_at: now0, nonce: nonce() });
  return { leave, sig: await signObject(leave, m.seed), member_did: m.did };
}

// ─── the Authority Server's network, as a hacked one could serve it ─────────

interface Served {
  lists: Array<{ list: MemberList; sigs: unknown[] }>;
  anchor: unknown | null;
  leaves: Array<{ leave: unknown; sig: unknown; member_did: string }>;
  /** Versions per window (the real server: at most 256) and leaves per page. */
  window: number;
  leafPage: number;
  unreachable: boolean;
  isRequester: boolean;
  /** A server that ignores `from` and serves what it likes (an older list than the caller asked for). */
  ignoreFrom: boolean;
  calls: string[];
  /** What `/api/groups` lists (the real server: every membership row, disabled ones too, in no set order). Default: Personal, then TEAM. */
  groups?: Array<{ id: string; isPersonal: boolean }>;
  /** Other teams this person has (had) a membership in: `requester` = the server's view for a non-member; else lists and an anchor. */
  others?: Record<string, { requester: true } | { lists: Array<{ list: MemberList; sigs: unknown[] }>; anchor: unknown }>;
}

function rig(opts: { me: Person; chains: Person[]; store: TeamTrustStore }) {
  const served: Served = { lists: [], anchor: null, leaves: [], window: 256, leafPage: 1000, unreachable: false, isRequester: false, ignoreFrom: false, calls: [] };
  const clock = { now: now0 };
  const chains = new Map(opts.chains.map(p => [p.did, p.state]));
  const env: TeamTrustEnv = {
    store: opts.store, ownDid: opts.me.did, own: opts.me.state, now: () => clock.now,
    chain: async (did) => {
      const c = chains.get(did);
      if (!c) throw Object.assign(new Error('chain_unknown'), { code: 'chain_unknown' });
      return c;
    },
    get: async (path) => {
      served.calls.push(path);
      if (served.unreachable) throw Object.assign(new Error('as_unreachable'), { code: 'as_unreachable' });
      const url = new URL(path, 'http://as.invalid');
      if (url.pathname === '/api/groups') return { status: 200, body: { groups: served.groups ?? [{ id: 'personal', isPersonal: true }, { id: TEAM, isPersonal: false }] } };
      const other = /^\/api\/teams\/([^/]+)\/(trust|anchor)$/.exec(url.pathname);
      const o = other && other[1] !== TEAM ? served.others?.[other[1]] : undefined;
      if (other && other[1] !== TEAM) {
        if (!o) return { status: 404, body: null };
        if ('requester' in o) return other[2] === 'anchor' ? { status: 200, body: { anchor: null } } : { status: 200, body: { team_id: other[1], admin_did: null, head: null } };
        if (other[2] === 'anchor') return { status: 200, body: { anchor: o.anchor } };
        const sorted = [...o.lists].sort((a, b) => a.list.version - b.list.version);
        const headList = sorted[sorted.length - 1];
        const from = Number(url.searchParams.get('from') ?? 1);
        return { status: 200, body: { team_id: other[1], admin_did: headList.list.admin_did, head: { version: headList.list.version }, lists: sorted.filter(l => l.list.version >= from), truncated: false, next_from: null, leaves: [], leaves_truncated: false, leaves_next_after: null } };
      }
      if (url.pathname === `/api/teams/${TEAM}/anchor`) return { status: 200, body: { anchor: served.anchor } };
      if (url.pathname === `/api/teams/${TEAM}/trust`) {
        const sorted = [...served.lists].sort((a, b) => a.list.version - b.list.version);
        const headList = sorted[sorted.length - 1];
        if (served.isRequester) return { status: 200, body: { team_id: TEAM, admin_did: headList?.list.admin_did ?? null, head: null } };
        const from = served.ignoreFrom ? 1 : Number(url.searchParams.get('from') ?? 1);
        const after = Number(url.searchParams.get('leaves_after') ?? 0);
        const win = sorted.filter(l => l.list.version >= from).slice(0, served.window);
        const truncated = win.length > 0 && win[win.length - 1].list.version < headList.list.version;
        // The real server (lib/device-keys/team-trust.ts leavesFrom): only the leaves that name a version at or above `from`.
        const mine = served.leaves.filter(l => (l.leave as { list_version: number }).list_version >= from);
        const page = mine.slice(after, after + served.leafPage);
        const more = after + served.leafPage < mine.length;
        return { status: 200, body: {
          team_id: TEAM, admin_did: headList?.list.admin_did ?? null, head: headList ? { version: headList.list.version } : null,
          lists: win, truncated, next_from: truncated ? win[win.length - 1].list.version + 1 : null,
          leaves: page, leaves_truncated: more, leaves_next_after: more ? after + served.leafPage : null,
        } };
      }
      return { status: 404, body: null };
    },
  };
  return { env, served, clock, chains };
}

/** admin A (v1: alone) and member M (v2: A + M); M's anchor names A. */
async function team() {
  const A = await person('Anna');
  const M = await person('Max');
  const v1 = await listOf({ version: 1, prev: null, members: [A], admin: A });
  const v2 = await listOf({ version: 2, prev: v1.list, members: [A, M], admin: A });
  return { A, M, v1, v2, anchor: await anchorOf(M, A) };
}

// ─── the member's gateway ───────────────────────────────────────────────────

describe('a member\'s gateway verifies the team\'s list with hap-core', () => {
  it('honours the colleagues of a list the admin signed: the pin and the member set are kept in the sealed slot', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });
    r.served.lists = [t.v1, t.v2];
    r.served.anchor = t.anchor;
    const out = await refreshTeamTrust(r.env);
    expect(out).toMatchObject({ ok: true });
    expect(honouredTeam(store, r.clock.now)?.members.map(m => m.did).sort()).toEqual([t.A.did, t.M.did].sort());
    expect(honouredTeam(store, r.clock.now)?.members.find(m => m.did === t.A.did)?.name).toBe('Name of Anna');
    expect(store.pin(TEAM)).toMatchObject({ version: 2 });
    expect(store.colleagues().sort()).toEqual([t.A.did, t.M.did].sort());
    expect(store.warning()).toBeNull();
    // a later run still reads from the FIRST version, not from the pin: the leaves of earlier versions are served only from there
    r.served.calls.length = 0;
    await refreshTeamTrust(r.env);
    expect(r.served.calls.some(c => /\/trust\?from=1$/.test(c))).toBe(true);
    expect(r.served.calls.some(c => /\/trust\?from=2$/.test(c))).toBe(false);
  });

  it('a verification stamped in the future (the clock was set back) is stale: nothing is honoured and it is never "fresh"', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });
    r.served.lists = [t.v1, t.v2];
    r.served.anchor = t.anchor;
    await refreshTeamTrust(r.env);
    const at = r.clock.now;
    expect(honouredTeam(store, at)).not.toBeNull();
    expect(teamTrustFresh(store, at)).toBe(true);
    expect(honouredTeam(store, at - 60)).toBeNull();
    expect(teamTrustFresh(store, at - 60)).toBe(false);
  });

  it('a gateway without a verified list honours no colleague, and without an anchor there is no list', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    expect(honouredTeam(store, now0)).toBeNull();
    expect(store.colleagues()).toEqual([]);
    const r = rig({ me: t.M, chains: [t.A, t.M], store });
    r.served.lists = [t.v1, t.v2];
    r.served.anchor = null;
    expect(await refreshTeamTrust(r.env)).toEqual({ ok: false, code: 'team_anchor_missing' });
    expect(honouredTeam(store, now0)).toBeNull();
    expect(store.warning()).toMatchObject({ code: 'team_anchor_missing' });
  });

  it('a member the admin never listed is no colleague, even with an anchor and a head: the list must name this person', async () => {
    const t = await team();
    const stranger = await person('Sam');
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: stranger, chains: [t.A, stranger], store });
    r.served.lists = [t.v1, t.v2];
    r.served.anchor = await anchorOf(stranger, t.A);
    expect(await refreshTeamTrust(r.env)).toEqual({ ok: false, code: 'team_not_a_member' });
    expect(honouredTeam(store, now0)).toBeNull();
  });

  it('an Authority Server that adds a member by hand to a list it carries: the signature breaks, the added person is no colleague', async () => {
    const t = await team();
    const evil = await person('Eve');
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });
    r.served.lists = [t.v1, t.v2];
    r.served.anchor = t.anchor;
    expect((await refreshTeamTrust(r.env)).ok).toBe(true);
    // the same version, a row added to its members
    const forged = JSON.parse(JSON.stringify(t.v2)) as typeof t.v2;
    forged.list.members.push(await buildTeamMember(evil.did, 'Eve'));
    forged.list.members.sort((a, b) => (a.did < b.did ? -1 : 1));
    r.served.lists = [t.v1, forged];
    const out = await refreshTeamTrust(r.env);
    expect(out.ok).toBe(false);
    expect(honouredTeam(store, r.clock.now)?.members.some(m => m.did === evil.did) ?? false).toBe(false);
    expect(store.colleagues()).not.toContain(evil.did);
  });

  it('a list signed by another admin (no hand-over) is refused and shown: nothing of the team is honoured', async () => {
    const t = await team();
    const B = await person('Bob');
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M, B], store });
    r.served.lists = [t.v1, t.v2];
    r.served.anchor = t.anchor;
    expect((await refreshTeamTrust(r.env)).ok).toBe(true);
    const v3 = await listOf({ version: 3, prev: t.v2.list, members: [B, t.M], admin: B });
    r.served.lists = [t.v1, t.v2, v3];
    expect(await refreshTeamTrust(r.env)).toEqual({ ok: false, code: 'team_list_rejected' });
    expect(store.warning()).toMatchObject({ code: 'team_list_rejected', version: 3 });
    expect(honouredTeam(store, r.clock.now)).toBeNull();
    expect(store.colleagues()).toEqual([]);
  });

  it('an older list after a newer one was seen is a rollback: refused, the pin stays, no colleague is honoured', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });
    r.served.lists = [t.v1, t.v2];
    r.served.anchor = t.anchor;
    expect((await refreshTeamTrust(r.env)).ok).toBe(true);
    r.served.lists = [t.v1];                       // the Authority Server serves the list from before M was added, whatever was asked
    r.served.ignoreFrom = true;
    expect(await refreshTeamTrust(r.env)).toEqual({ ok: false, code: 'team_list_rollback' });
    expect(store.pin(TEAM)).toMatchObject({ version: 2 });
    expect(honouredTeam(store, r.clock.now)).toBeNull();
  });

  it('a second list at the pinned version is a fork', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });
    r.served.lists = [t.v1, t.v2];
    r.served.anchor = t.anchor;
    expect((await refreshTeamTrust(r.env)).ok).toBe(true);
    const other = await listOf({ version: 2, prev: t.v1.list, members: [t.A, t.M], admin: t.A, names: 'Other' });
    r.served.lists = [t.v1, other];
    expect(await refreshTeamTrust(r.env)).toEqual({ ok: false, code: 'team_list_fork' });
    expect(honouredTeam(store, r.clock.now)).toBeNull();
  });

  it('an Authority Server that says "no list" after this gateway PINNED one is a rollback, blocking: nothing honoured, and the team is never "without a list"', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });
    r.served.anchor = t.anchor;
    r.served.lists = [t.v1, t.v2];
    expect((await refreshTeamTrust(r.env)).ok).toBe(true);
    expect(store.pin(TEAM)).not.toBeNull();
    r.served.lists = [];   // the server now answers: no list at all
    r.clock.now += TEAM_TRUST_REFRESH_SECONDS + 1;
    expect(await refreshTeamTrust(r.env)).toEqual({ ok: false, code: 'team_list_rollback' });
    expect(store.warning()?.code).toBe('team_list_rollback');
    expect(honouredTeam(store, r.clock.now)).toBeNull();
  });

  it('the same answer for a team never pinned stays "no list" (a team that has none yet)', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.A, chains: [t.A], store });
    r.served.lists = [];
    expect(await refreshTeamTrust(r.env)).toEqual({ ok: false, code: 'team_list_missing' });
  });

  it('a new computer of a member that has a pin but cannot see the versions between it and the served list: history gap, refused', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });
    r.served.anchor = t.anchor;
    // pin at version 2; the Authority Server serves only version 5 of a chain of versions it holds back
    let prev = t.v2.list;
    let v5 = t.v2;
    for (let v = 3; v <= 5; v++) { v5 = await listOf({ version: v, prev, members: [t.A, t.M], admin: t.A }); prev = v5.list; }
    r.served.lists = [t.v1, t.v2];
    expect((await refreshTeamTrust(r.env)).ok).toBe(true);
    r.served.lists = [v5];
    const out = await refreshTeamTrust(r.env);
    expect(out.ok).toBe(false);
    expect(['team_list_history_gap', 'team_list_missing']).toContain((out as { code: string }).code);
    expect(honouredTeam(store, r.clock.now)).toBeNull();
  });

  it('a member who left at version 2 stays gone when the admin copied them into version 3 and this gateway is already pinned at 3', async () => {
    const t = await team();
    const N = await person('Nora');
    const O = await person('Otto');
    const v2 = await listOf({ version: 2, prev: t.v1.list, members: [t.A, t.M, N], admin: t.A });
    const v3 = await listOf({ version: 3, prev: v2.list, members: [t.A, t.M, N, O], admin: t.A });   // adds Otto, still names Nora
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M, N, O], store });
    r.served.anchor = t.anchor;
    r.served.lists = [t.v1, v2, v3];
    expect((await refreshTeamTrust(r.env)).ok).toBe(true);                 // pinned at 3, Nora still honoured: nobody has left yet
    expect(store.colleagues()).toContain(N.did);
    r.served.leaves = [await leaveOf(N, 2)];                               // Nora's leave names version 2 (below the pin)
    r.clock.now += TEAM_TRUST_REFRESH_SECONDS + 1;
    expect((await refreshTeamTrust(r.env)).ok).toBe(true);
    expect(store.colleagues().sort(), 'the leave of version 2 is read although the pin is at 3').toEqual([t.A.did, t.M.did, O.did].sort());
    expect(r.served.calls.some(c => c.includes('from=1'))).toBe(true);
  });

  it('the same for the admin\'s own gateway (its pin is at 3, the leave names 2)', async () => {
    const t = await team();
    const N = await person('Nora');
    const v2 = await listOf({ version: 2, prev: t.v1.list, members: [t.A, N], admin: t.A });
    const v3 = await listOf({ version: 3, prev: v2.list, members: [t.A, N, t.M], admin: t.A });
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.A, chains: [t.A, t.M, N], store });
    r.served.lists = [t.v1, v2, v3];
    expect((await refreshTeamTrust(r.env)).ok).toBe(true);
    expect(store.colleagues()).toContain(N.did);
    r.served.leaves = [await leaveOf(N, 2)];
    r.clock.now += TEAM_TRUST_REFRESH_SECONDS + 1;
    expect((await refreshTeamTrust(r.env)).ok).toBe(true);
    expect(store.colleagues().sort()).toEqual([t.A.did, t.M.did].sort());
  });

  it('a history of 260 versions (two windows) is read whole: the pin at 260 is no rollback, and a leave of version 2 in the first window still applies', async () => {
    const t = await team();
    const N = await person('Nora');
    const v2 = await listOf({ version: 2, prev: t.v1.list, members: [t.A, t.M, N], admin: t.A });
    const lists = [t.v1, v2];
    for (let v = 3; v <= 260; v++) lists.push(await listOf({ version: v, prev: lists[lists.length - 1].list, members: [t.A, t.M, N], admin: t.A }));
    for (const me of ['member', 'admin'] as const) {
      const store = new TeamTrustStore(await vault());
      const r = rig({ me: me === 'member' ? t.M : t.A, chains: [t.A, t.M, N], store });
      r.served.anchor = me === 'member' ? t.anchor : null;   // the admin has no anchor of her own
      r.served.lists = lists;
      r.served.leaves = [await leaveOf(N, 2)];
      const first = await refreshTeamTrust(r.env);
      expect(first, `${me}: first read`).toMatchObject({ ok: true });
      expect(store.pin(TEAM)).toMatchObject({ version: 260 });
      expect(store.colleagues().sort(), `${me}: Nora left in window 1`).toEqual([t.A.did, t.M.did].sort());
      r.clock.now += TEAM_TRUST_REFRESH_SECONDS + 1;
      const again = await refreshTeamTrust(r.env);   // pinned at 260 now: windows end below the pin, which is not a rollback
      expect(again, `${me}: read again with the pin at 260`).toMatchObject({ ok: true });
      expect(store.colleagues().sort()).toEqual([t.A.did, t.M.did].sort());
    }
  }, 180_000);   // 260 signed lists, read four times: slow on a shared runner

  it('a leave of a version before a hand-over still applies on the member path (the member is anchored to the NEW admin)', async () => {
    const t = await team();
    const B = await person('Bea');
    const N = await person('Nora');
    const v2 = await listOf({ version: 2, prev: t.v1.list, members: [t.A, B, t.M, N], admin: t.A });
    const v3 = await listOf({ version: 3, prev: v2.list, members: [t.A, B, t.M, N], admin: B, handover: t.A });
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, B, t.M, N], store });
    r.served.anchor = await anchorOf(t.M, B);
    r.served.lists = [t.v1, v2, v3];
    r.served.leaves = [await leaveOf(N, 2)];
    const out = await refreshTeamTrust(r.env);
    expect(out, JSON.stringify(out)).toMatchObject({ ok: true });
    expect(store.colleagues().sort()).toEqual([t.A.did, B.did, t.M.did].sort());
  });

  it('an admin by hand-over whose own anchor no longer verifies is checked by their own signatures; anybody else with such an anchor is refused', async () => {
    const t = await team(); const B = await person('Berta');
    const v3 = await listOf({ version: 3, prev: t.v2.list, members: [t.A, t.M], admin: t.M, handover: t.A });
    const bad = { ...t.anchor, sig: (await anchorOf(B, t.A)).sig };
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });
    r.served.anchor = bad;
    r.served.lists = [t.v1, t.v2];
    expect(await refreshTeamTrust(r.env), 'a member').toEqual({ ok: false, code: 'team_anchor_invalid' });
    r.served.lists = [t.v1, t.v2, v3];
    expect(await refreshTeamTrust(r.env), 'the admin').toMatchObject({ ok: true, team: { version: 3, adminDid: t.M.did } });
  });

  it('after a hand-over the NEW admin\'s own gateway verifies too, first as the member it was, then as the admin it is', async () => {
    const t = await team();
    const B = await person('Bea');
    const N = await person('Nora');
    const v2 = await listOf({ version: 2, prev: t.v1.list, members: [t.A, B, N], admin: t.A });
    const v3 = await listOf({ version: 3, prev: v2.list, members: [t.A, B, N], admin: B, handover: t.A });
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: B, chains: [t.A, B, N], store });
    r.served.anchor = await anchorOf(B, t.A);                 // Bea trusted Anna when she joined
    r.served.lists = [t.v1, v2, v3];
    r.served.leaves = [await leaveOf(N, 2)];
    expect(await refreshTeamTrust(r.env), 'as the member she was').toMatchObject({ ok: true });
    expect(store.pinnedAdmin(TEAM)).toBe(B.did);
    r.clock.now += TEAM_TRUST_REFRESH_SECONDS + 1;
    const again = await refreshTeamTrust(r.env);               // now the admin path: lists of the old admin come before hers
    expect(again, JSON.stringify(again)).toMatchObject({ ok: true });
    expect(store.warning()).toBeNull();
    expect(store.colleagues().sort()).toEqual([t.A.did, B.did].sort());
  });

  it('a leave that cannot be confirmed (the leaver\'s chain is not available) is ignored: the list still verifies and the leaver is judged by the list alone', async () => {
    const t = await team();
    const N = await person('Nora');
    const v2 = await listOf({ version: 2, prev: t.v1.list, members: [t.A, t.M, N], admin: t.A });
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });      // no chain for Nora
    r.served.anchor = t.anchor;
    r.served.lists = [t.v1, v2];
    r.served.leaves = [await leaveOf(N, 2)];
    expect(await refreshTeamTrust(r.env)).toMatchObject({ ok: true });
    expect(store.colleagues()).toContain(N.did);
    expect(store.warning()).toBeNull();
  });

  it('66 leavers, then the OWNER\'s leave: nobody\'s leave is ignored behind the others\' (every named member is judged)', async () => {
    const t = await team();
    const O = await person('Olga');
    const gone: Person[] = [];
    for (let i = 0; i < 66; i++) gone.push(await person(`Gone ${i}`));
    const v2 = await listOf({ version: 2, prev: t.v1.list, members: [t.A, t.M, O, ...gone], admin: t.A });
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M, O, ...gone], store });
    r.served.anchor = t.anchor;
    r.served.lists = [t.v1, v2];
    r.served.leaves = [...(await Promise.all(gone.map(g => leaveOf(g, 2)))), await leaveOf(O, 2)];   // the owner's leave comes last
    expect(await refreshTeamTrust(r.env)).toMatchObject({ ok: true });
    expect(store.colleagues().sort()).toEqual([t.A.did, t.M.did].sort());
  }, 120_000);

  it('a colleague added a moment ago: the retry pause of an earlier refusal holds ensureTeamTrust back, a forced verification honours the list at once', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });
    r.served.anchor = t.anchor;
    r.served.lists = [t.v1];                                   // M is not on the list yet
    expect(await refreshTeamTrust(r.env)).toMatchObject({ ok: false, code: 'team_not_a_member' });
    r.served.lists = [t.v1, t.v2];                             // the admin adds M
    expect(await ensureTeamTrust(r.env), 'inside the retry pause nothing is fetched').toBeNull();
    expect(await refreshTeamTrust(r.env), 'the forced verification (what an approval now does)').toMatchObject({ ok: true });
    expect(store.colleagues().sort()).toEqual([t.A.did, t.M.did].sort());
  });

  it('leavers the head list no longer names cost nothing: more than 64 of them are no limit', async () => {
    const t = await team();
    const gone = [];
    for (let i = 0; i < 66; i++) gone.push(await person(`Gone ${i}`));
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });      // no chains for the leavers: none is needed
    r.served.anchor = t.anchor;
    r.served.lists = [t.v1, t.v2];
    r.served.leaves = await Promise.all(gone.map(g => leaveOf(g, 2)));
    expect(await refreshTeamTrust(r.env)).toMatchObject({ ok: true });
  });

  it('a member who left (their own signed leave) is no colleague; leaves are read page by page', async () => {
    const t = await team();
    const N = await person('Nora');
    const O = await person('Otto');
    const v3 = await listOf({ version: 3, prev: t.v2.list, members: [t.A, t.M, N, O], admin: t.A });
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M, N, O], store });
    r.served.lists = [t.v1, t.v2, v3];
    r.served.anchor = t.anchor;
    r.served.leaves = [await leaveOf(N, 3), await leaveOf(O, 3)];
    r.served.leafPage = 1;                          // one leave per page: both pages are needed
    const out = await refreshTeamTrust(r.env);
    expect(out.ok).toBe(true);
    expect(store.colleagues().sort()).toEqual([t.A.did, t.M.did].sort());
    expect(r.served.calls.some(c => c.includes('leaves_after=1'))).toBe(true);
  });

  it('a window of lists is paged: 120 versions in windows of 50 end at the newest', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });
    let prev = t.v2.list;
    const lists = [t.v1, t.v2];
    for (let v = 3; v <= 120; v++) { const l = await listOf({ version: v, prev, members: [t.A, t.M], admin: t.A }); lists.push(l); prev = l.list; }
    r.served.lists = lists;
    r.served.anchor = t.anchor;
    r.served.window = 50;
    const out = await refreshTeamTrust(r.env);
    expect(out.ok, JSON.stringify(out)).toBe(true);
    expect(store.pin(TEAM)).toMatchObject({ version: 120 });
  });

  it('a person who is in no team has nothing to verify', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });
    const get = r.env.get;
    r.env.get = async (p) => (p === '/api/groups' ? { status: 200, body: { groups: [{ id: 'personal', isPersonal: true }] } } : get(p));
    expect(await refreshTeamTrust(r.env)).toEqual({ ok: false, code: 'no_team' });
    expect(store.currentTeam()).toBeNull();
    expect(honouredTeam(store, now0)).toBeNull();
  });
});

describe('freshness: 5 minutes to the next fetch, 15 minutes of grace, then nothing', () => {
  it('a fresh verification is not fetched again; an older one is', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });
    r.served.lists = [t.v1, t.v2];
    r.served.anchor = t.anchor;
    await ensureTeamTrust(r.env);
    const n = r.served.calls.length;
    r.clock.now += TEAM_TRUST_REFRESH_SECONDS - 1;
    await ensureTeamTrust(r.env);
    expect(r.served.calls.length).toBe(n);
    r.clock.now += 2;
    await ensureTeamTrust(r.env);
    expect(r.served.calls.length).toBeGreaterThan(n);
  });

  it('an Authority Server that cannot be reached: the last verified state stays for 15 minutes, then no colleague is honoured', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });
    r.served.lists = [t.v1, t.v2];
    r.served.anchor = t.anchor;
    expect((await refreshTeamTrust(r.env)).ok).toBe(true);
    r.served.unreachable = true;
    r.clock.now += TEAM_TRUST_REFRESH_SECONDS + 1;
    expect((await ensureTeamTrust(r.env))?.version).toBe(2);
    expect(store.warning()).toMatchObject({ code: 'team_list_unreachable' });
    r.clock.now = now0 + TEAM_TRUST_GRACE_SECONDS - 1;
    expect(honouredTeam(store, r.clock.now)).not.toBeNull();
    r.clock.now = now0 + TEAM_TRUST_GRACE_SECONDS + 1;
    expect(honouredTeam(store, r.clock.now)).toBeNull();
    // it comes back when the Authority Server does
    r.served.unreachable = false;
    expect((await ensureTeamTrust(r.env))?.version).toBe(2);
    expect(store.warning()).toBeNull();
  });

  it('a requester view (this person is no active member) is no colleague list', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });
    r.served.lists = [t.v1, t.v2];
    r.served.anchor = t.anchor;
    r.served.isRequester = true;
    expect(await refreshTeamTrust(r.env)).toEqual({ ok: false, code: 'team_not_a_member' });
  });
});

// ─── the admin's gateway ────────────────────────────────────────────────────

describe('the admin\'s gateway: its own chain is the root, there is no anchor', () => {
  it('a member who left (own signed leave) is not honoured by the admin\'s gateway either, before the admin signs a new list', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.A, chains: [t.A, t.M], store });
    r.served.lists = [t.v1, t.v2];
    r.served.leaves = [await leaveOf(t.M, 2)];
    expect((await refreshTeamTrust(r.env)).ok).toBe(true);
    expect(store.colleagues()).toEqual([t.A.did]);
  });

  it('verifies the lists against its own chain and honours the listed members', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.A, chains: [t.A, t.M], store });
    r.served.lists = [t.v1, t.v2];
    const out = await refreshTeamTrust(r.env);
    expect(out.ok, JSON.stringify(out)).toBe(true);
    expect(store.colleagues().sort()).toEqual([t.A.did, t.M.did].sort());
    expect(store.pin(TEAM)).toMatchObject({ version: 2 });
  });

  it('the server naming someone else as admin does not move an admin to the member path: no hand-over means rejected, blocking', async () => {
    const t = await team();
    const B = await person('Bob');
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.A, chains: [t.A, t.M, B], store });
    r.served.lists = [t.v1, t.v2];
    expect((await refreshTeamTrust(r.env)).ok).toBe(true);
    expect(store.pinnedAdmin(TEAM)).toBe(t.A.did);
    const v3 = await listOf({ version: 3, prev: t.v2.list, members: [B, t.A, t.M], admin: B });
    r.served.lists = [t.v1, t.v2, v3];
    expect(await refreshTeamTrust(r.env)).toEqual({ ok: false, code: 'team_list_rejected' });
    expect(honouredTeam(store, r.clock.now)).toBeNull();
  });

  it('a valid hand-over from this admin (both signatures) is followed: the pin moves, the former admin needs a fresh anchor and honours nothing until then', async () => {
    const t = await team();
    const B = await person('Bob');
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.A, chains: [t.A, t.M, B], store });
    r.served.lists = [t.v1, t.v2];
    expect((await refreshTeamTrust(r.env)).ok).toBe(true);
    const v3 = await listOf({ version: 3, prev: t.v2.list, members: [B, t.A, t.M], admin: B, handover: t.A });
    r.served.lists = [t.v1, t.v2, v3];
    expect(await refreshTeamTrust(r.env)).toEqual({ ok: false, code: 'team_anchor_missing' });
    expect(store.pin(TEAM)).toMatchObject({ version: 3 });
    expect(store.pinnedAdmin(TEAM)).toBe(B.did);
    expect(honouredTeam(store, r.clock.now)).toBeNull();
    // the next run is a member's: without an anchor for Bob there is still nothing; with one the list is honoured
    r.clock.now += 60;
    expect(await refreshTeamTrust(r.env)).toEqual({ ok: false, code: 'team_anchor_missing' });
    r.served.anchor = await anchorOf(t.A, B);
    const again = await refreshTeamTrust(r.env);
    expect(again.ok, JSON.stringify(again)).toBe(true);
    expect(store.colleagues().sort()).toEqual([B.did, t.A.did, t.M.did].sort());
  });

  it('a hand-over signed by the new admin alone (no signature of this admin) is not followed', async () => {
    const t = await team();
    const B = await person('Bob');
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.A, chains: [t.A, t.M, B], store });
    r.served.lists = [t.v1, t.v2];
    expect((await refreshTeamTrust(r.env)).ok).toBe(true);
    const v3 = await listOf({ version: 3, prev: t.v2.list, members: [B, t.A, t.M], admin: B, handover: t.A });
    (v3.sigs as unknown[]).pop();
    r.served.lists = [t.v1, t.v2, v3];
    expect(await refreshTeamTrust(r.env)).toEqual({ ok: false, code: 'team_list_rejected' });
  });

  it('keeps the verified head list itself (as signed) for the join screens, on both paths', async () => {
    const t = await team();
    const sa = new TeamTrustStore(await vault());
    const ra = rig({ me: t.A, chains: [t.A, t.M], store: sa });
    ra.served.lists = [t.v1, t.v2];
    await refreshTeamTrust(ra.env);
    expect(sa.verified()?.head).toMatchObject({ version: 2, admin_did: t.A.did });
    const sm = new TeamTrustStore(await vault());
    const rm = rig({ me: t.M, chains: [t.A, t.M], store: sm });
    rm.served.lists = [t.v1, t.v2];
    rm.served.anchor = t.anchor;
    await refreshTeamTrust(rm.env);
    expect(sm.verified()?.head).toMatchObject({ version: 2, admin_did: t.A.did });
  });

  it('an older list after a newer one was seen is a rollback here too', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.A, chains: [t.A, t.M], store });
    r.served.lists = [t.v1, t.v2];
    expect((await refreshTeamTrust(r.env)).ok).toBe(true);
    r.served.lists = [t.v1];
    r.served.ignoreFrom = true;
    const out = await refreshTeamTrust(r.env);
    expect(out.ok).toBe(false);
    expect(honouredTeam(store, r.clock.now)).toBeNull();
  });
});

// ─── the sealed slot ────────────────────────────────────────────────────────

describe('the teamTrust slot', () => {
  const H = (c: string) => `sha256:${c.repeat(64)}`;
  const ver = (version: number, c: string, did = 'did:key:z6MkAdmin'): VerifiedTeam => ({ adminDid: did, version, hash: H(c), members: [{ did, name: 'A' }], verifiedAt: now0 });

  it('the pin only moves up: lower is a rollback, the same version with another hash is a fork; the Authority Server cannot lower it', async () => {
    const st = new TeamTrustStore(await vault());
    st.accept(TEAM, ver(3, 'a'));
    expect(() => st.accept(TEAM, ver(2, 'b'))).toThrow(TeamTrustRefused);
    try { st.accept(TEAM, ver(2, 'b')); } catch (e) { expect((e as TeamTrustRefused).reason).toBe('rollback'); }
    try { st.accept(TEAM, ver(3, 'b')); } catch (e) { expect((e as TeamTrustRefused).reason).toBe('fork'); }
    st.accept(TEAM, ver(3, 'a'));
    st.accept(TEAM, ver(4, 'c'));
    expect(st.pin(TEAM)).toEqual({ version: 4, hash: H('c') });
  });

  it('is sealed: it survives a restart (same vault file) and is not in the clear', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'team-trust-'));
    const v = new Vault(dir, { ...FAST, deviceKeys: true });
    await v.createWithPassword('correct horse battery', 'u1');
    new TeamTrustStore(v).accept(TEAM, ver(3, 'a'));
    const again = new Vault(dir, { ...FAST, deviceKeys: true });
    await again.unlockWithPassword('correct horse battery');
    expect(new TeamTrustStore(again).pin(TEAM)).toEqual({ version: 3, hash: H('a') });
    expect((await import('node:fs')).readFileSync(join(dir, 'vault.enc.json'), 'utf8')).not.toContain('did:key:z6MkAdmin');
  });

  it('a blocking warning drops what was verified; a good verification clears the warning', async () => {
    const st = new TeamTrustStore(await vault());
    st.accept(TEAM, ver(3, 'a'));
    st.warn(TEAM, 'team_list_unreachable', now0);
    expect(st.colleagues()).toEqual(['did:key:z6MkAdmin']);   // a failed fetch alone does not stop the grace window
    st.warn(TEAM, 'team_list_rollback', now0);
    expect(st.colleagues()).toEqual([]);
    expect(st.verified()).toBeNull();
    st.accept(TEAM, ver(4, 'b'));
    expect(st.warning()).toBeNull();
    expect(st.colleagues()).toEqual(['did:key:z6MkAdmin']);
  });
});

// ─── team approval S2: a removed or departed colleague, and the honest windows ─────────────────────────

describe('a removed or departed colleague (team approval S2): who is honoured when', () => {
  /** A (admin), M (the gateway under test) and X (the colleague who leaves or is removed): v1 alone, v2 + M, v3 + X. */
  async function three() {
    const A = await person('Anna');
    const M = await person('Max');
    const X = await person('Xaver');
    const v1 = await listOf({ version: 1, prev: null, members: [A], admin: A });
    const v2 = await listOf({ version: 2, prev: v1.list, members: [A, M], admin: A });
    const v3 = await listOf({ version: 3, prev: v2.list, members: [A, M, X], admin: A });
    return { A, M, X, v1, v2, v3, anchor: await anchorOf(M, A) };
  }
  const who = (store: TeamTrustStore, now: number) => honouredTeam(store, now)?.members.map(m => m.did).sort();

  it('the removal list takes the colleague off at this gateway\'s next fetch; until then it still honours them (up to the refresh time)', async () => {
    const t = await three();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M, t.X], store });
    r.served.lists = [t.v1, t.v2, t.v3]; r.served.anchor = t.anchor;
    await ensureTeamTrust(r.env);
    expect(who(store, r.clock.now)).toEqual([t.A.did, t.M.did, t.X.did].sort());
    // the admin signs version 4 without X (the Authority Server has it at once)
    const v4 = await listOf({ version: 4, prev: t.v3.list, members: [t.A, t.M], admin: t.A });
    r.served.lists = [t.v1, t.v2, t.v3, v4];
    const callsBefore = r.served.calls.length;
    r.clock.now = now0 + TEAM_TRUST_REFRESH_SECONDS - 1;
    await ensureTeamTrust(r.env);
    expect(r.served.calls.length, 'younger than the refresh time: nothing is asked').toBe(callsBefore);
    expect(who(store, r.clock.now), 'THE WINDOW: the removed colleague is still honoured here').toContain(t.X.did);
    r.clock.now = now0 + TEAM_TRUST_REFRESH_SECONDS;
    await ensureTeamTrust(r.env);
    expect(who(store, r.clock.now), 'after the refresh time the removal is applied').toEqual([t.A.did, t.M.did].sort());
  });

  it('with the Authority Server out of reach the old list is honoured for the grace time and not a second longer', async () => {
    const t = await three();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M, t.X], store });
    r.served.lists = [t.v1, t.v2, t.v3]; r.served.anchor = t.anchor;
    await ensureTeamTrust(r.env);
    r.served.unreachable = true;
    r.clock.now = now0 + TEAM_TRUST_GRACE_SECONDS;
    await ensureTeamTrust(r.env);
    expect(who(store, r.clock.now), 'THE WINDOW: up to the grace time a removal this gateway cannot fetch is not known').toContain(t.X.did);
    r.clock.now = now0 + TEAM_TRUST_GRACE_SECONDS + 1;
    await ensureTeamTrust(r.env);
    expect(who(store, r.clock.now), 'past the grace time nobody is honoured (fail closed)').toBeUndefined();
  });

  it('a colleague\'s own signed leave counts at once on the next fetch, before the admin has signed anything', async () => {
    const t = await three();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M, t.X], store });
    r.served.lists = [t.v1, t.v2, t.v3]; r.served.anchor = t.anchor;
    await ensureTeamTrust(r.env);
    expect(who(store, r.clock.now)).toContain(t.X.did);
    r.served.leaves = [await leaveOf(t.X, 3)];
    r.clock.now = now0 + TEAM_TRUST_REFRESH_SECONDS;
    await ensureTeamTrust(r.env);
    expect(who(store, r.clock.now), 'the list still names X, the leave takes X off').toEqual([t.A.did, t.M.did].sort());
  });

  it('adding the colleague again needs a newer list; an old list that names them does not bring them back', async () => {
    const t = await three();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M, t.X], store });
    const v4 = await listOf({ version: 4, prev: t.v3.list, members: [t.A, t.M], admin: t.A });
    r.served.lists = [t.v1, t.v2, t.v3, v4]; r.served.anchor = t.anchor;
    await ensureTeamTrust(r.env);
    expect(who(store, r.clock.now)).toEqual([t.A.did, t.M.did].sort());
    // a server that serves the older list again (version 3 as the head) is a rollback: blocking, nobody honoured
    r.served.lists = [t.v1, t.v2, t.v3];
    r.clock.now = now0 + TEAM_TRUST_REFRESH_SECONDS;
    await ensureTeamTrust(r.env);
    expect(who(store, r.clock.now)).toBeUndefined();
    expect(store.warning()?.code).toBe('team_list_rollback');
    // the admin's new version 5 names X again: honoured once this gateway verifies it
    r.served.lists = [t.v1, t.v2, t.v3, v4, await listOf({ version: 5, prev: v4.list, members: [t.A, t.M, t.X], admin: t.A })];
    r.clock.now = now0 + 2 * TEAM_TRUST_REFRESH_SECONDS;
    await refreshTeamTrust(r.env);
    expect(who(store, r.clock.now), 'a verified newer version names them again').toEqual([t.A.did, t.M.did, t.X.did].sort());
  });
});

// Security review 4c: the gateway verifies the team a mandate names, never "the first non-personal group the Authority Server lists". The
// server lists every membership row (a disabled one of a team the person left too), in no set order.
describe('which team\'s list is verified (security review 4c)', () => {
  const OLD = 'team_old';

  it('a person who changed teams: the team they left is listed first and answers "no member"; the page still verifies the team they are in', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });
    r.served.lists = [t.v1, t.v2];
    r.served.anchor = t.anchor;
    r.served.groups = [{ id: OLD, isPersonal: false }, { id: 'personal', isPersonal: true }, { id: TEAM, isPersonal: false }];
    r.served.others = { [OLD]: { requester: true } };
    expect(await refreshTeamTrust(r.env)).toMatchObject({ ok: true });
    expect(store.currentTeam()).toBe(TEAM);
    expect(store.warning()).toBeNull();
    expect(honouredTeam(store, r.clock.now, TEAM)?.members.map(m => m.did).sort()).toEqual([t.A.did, t.M.did].sort());
  });

  it('a mandate of TEAM: only TEAM\'s list answers, even when the server lists an old team first and serves that team\'s valid lists', async () => {
    const t = await team();
    const X = await person('Xaver');   // on the OLD team's list only (removed from TEAM, or never in it)
    const o1 = await listOf({ version: 1, prev: null, members: [t.A], admin: t.A, team: OLD });
    const o2 = await listOf({ version: 2, prev: o1.list, members: [t.A, t.M, X], admin: t.A, team: OLD });
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M, X], store });
    r.served.lists = [t.v1, t.v2];
    r.served.anchor = t.anchor;
    r.served.groups = [{ id: OLD, isPersonal: false }, { id: 'personal', isPersonal: true }, { id: TEAM, isPersonal: false }];
    r.served.others = { [OLD]: { lists: [o1, o2], anchor: await anchorOf(t.M, t.A, OLD) } };
    // Asked for TEAM (the group the grant names): TEAM's list, never OLD's.
    expect(await refreshTeamTrust(r.env, TEAM)).toMatchObject({ ok: true });
    expect(r.served.calls.some(c => c.includes(`/api/teams/${OLD}/`))).toBe(false);
    const v = honouredTeam(store, r.clock.now, TEAM);
    expect(v?.members.some(m => m.did === X.did)).toBe(false);
    // And a list verified for another team never answers for TEAM.
    expect(await refreshTeamTrust(r.env, OLD)).toMatchObject({ ok: true });
    expect(honouredTeam(store, r.clock.now, TEAM)).toBeNull();
    expect(honouredTeam(store, r.clock.now, OLD)?.members.some(m => m.did === X.did)).toBe(true);
  });

  it('a server that calls the mandate\'s team "Personal": no list answers for it, never the current (other) team\'s', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });
    r.served.lists = [t.v1, t.v2];
    r.served.anchor = t.anchor;
    await refreshTeamTrust(r.env);   // TEAM verified and current
    r.served.groups = [{ id: TEAM, isPersonal: false }, { id: 'team_new', isPersonal: true }];
    expect(await refreshTeamTrust(r.env, 'team_new')).toEqual({ ok: false, code: 'personal_group' });
    expect(honouredTeam(store, r.clock.now, 'team_new')).toBeNull();
  });

  it('a mandate of a Personal group: nothing is fetched or recorded (no member list there)', async () => {
    const t = await team();
    const store = new TeamTrustStore(await vault());
    const r = rig({ me: t.M, chains: [t.A, t.M], store });
    r.served.lists = [t.v1, t.v2];
    r.served.anchor = t.anchor;
    await refreshTeamTrust(r.env);
    r.served.calls.length = 0;
    expect(await refreshTeamTrust(r.env, 'personal')).toEqual({ ok: false, code: 'personal_group' });
    expect(r.served.calls).toEqual(['/api/groups']);
    expect(store.currentTeam()).toBe(TEAM);
  });
});

