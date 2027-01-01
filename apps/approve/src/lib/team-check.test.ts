// @vitest-environment node
/**
 * The phone's team check (verifyTeam) with REAL hap-core objects: a former admin does not take the team back alone, and a member who
 * anchors an admin AGAIN (a newer anchor than the one the pin was accepted under) is vouched for from that admin's latest run above the pin.
 * The only stand-in is the Authority Server's answers, a function that serves what a test puts in it.
 */
import { describe, it, expect } from 'vitest';
import { webcrypto } from 'node:crypto';
import * as dk from '@hap/core/device-keys';
import type { ChainState, DeviceRecord, MemberList } from '@hap/core/device-keys';
import { AccountStore } from './account-store';
import { MemoryKv } from './kv';
import { TeamFailure, verifyTeam, type TeamDeps } from './team-check';

const TEAM = 'team_one';
const now0 = 1_800_000_000;
let tick = 0;
const nonce = () => dk.b64uEncode(dk.randomBytes(16));

async function checkOver(priv: webcrypto.CryptoKey, hash: string) {
  const digest = Buffer.from(hash.slice('sha256:'.length), 'hex');
  const raw = new Uint8Array(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, digest));
  return { signature: dk.b64uEncode(dk.ecdsaRawToDer(raw)) };
}

interface Device { seed: Uint8Array; record: DeviceRecord; checkPriv: webcrypto.CryptoKey }
async function device(label: string): Promise<Device> {
  const seed = dk.randomBytes(32);
  const signPub = await dk.ed25519PublicKey(seed);
  const kp = (await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as webcrypto.CryptoKeyPair;
  const check = { type: 'platform' as const, pub: dk.b64uEncode(new Uint8Array(await webcrypto.subtle.exportKey('raw', kp.publicKey))) };
  const record: DeviceRecord = { key_id: await dk.keyIdOf(signPub), sign_pub: dk.b64uEncode(signPub), read_pub: dk.b64uEncode(dk.randomBytes(32)), kind: 'gateway', label, keystore: 'platform', check };
  return { seed, record, checkPriv: kp.privateKey };
}

class Person {
  entries: dk.ChainEntry[] = [];
  devices: Device[] = [];
  constructor(readonly name: string, readonly root: Awaited<ReturnType<typeof dk.deriveRootKey>>) {}
  get did() { return this.root.did; }
  static async make(name: string): Promise<Person> {
    const p = new Person(name, await dk.deriveRootKey(dk.randomBytes(16)));
    const d = await device(`${name}'s first`);
    const g = dk.buildEntry({ root_did: p.did, seq: 0, prev: null, op: 'genesis', created_at: now0, signer: 'root', device: d.record });
    const h = await dk.entryHash(g);
    g.sigs = [await dk.signEntry(g, 'root', p.root.privateSeed), await dk.signEntry(g, d.record.key_id, d.seed)];
    g.checks = [{ by: d.record.key_id, check: await checkOver(d.checkPriv, h) }];
    p.entries = [g]; p.devices = [d];
    return p;
  }
  /** A second device, admitted by the first. */
  async addDevice(): Promise<Device> {
    const admitter = this.devices[0];
    const joiner = await device(`${this.name}'s second`);
    const prev = this.entries[this.entries.length - 1];
    const e = dk.buildEntry({ root_did: this.did, seq: prev.seq + 1, prev: await dk.entryHash(prev), op: 'add', created_at: now0 + 1, signer: admitter.record.key_id, device: joiner.record });
    const h = await dk.entryHash(e);
    e.sigs = [await dk.signEntry(e, admitter.record.key_id, admitter.seed), await dk.signEntry(e, joiner.record.key_id, joiner.seed)];
    e.checks = [{ by: admitter.record.key_id, check: await checkOver(admitter.checkPriv, h) }, { by: joiner.record.key_id, check: await checkOver(joiner.checkPriv, h) }];
    this.entries.push(e); this.devices.push(joiner);
    return joiner;
  }
  /** `target` removed, signed by `signer`. */
  async removeDevice(signer: Device, target: Device): Promise<void> {
    const prev = this.entries[this.entries.length - 1];
    const e = dk.buildEntry({ root_did: this.did, seq: prev.seq + 1, prev: await dk.entryHash(prev), op: 'remove', created_at: now0 + 2, signer: signer.record.key_id, target: target.record.key_id });
    const h = await dk.entryHash(e);
    e.sigs = [await dk.signEntry(e, signer.record.key_id, signer.seed)];
    e.checks = [{ by: signer.record.key_id, check: await checkOver(signer.checkPriv, h) }];
    this.entries.push(e);
  }
  state(): Promise<ChainState> { return dk.verifyChain({ expectedRootDid: this.did, entries: this.entries }); }
  async head() { const last = this.entries[this.entries.length - 1]; return { seq: last.seq, hash: await dk.entryHash(last) }; }
}

interface Signed { list: MemberList; sigs: unknown[] }
async function listOf(o: { version: number; prev: MemberList | null; members: Person[]; admin: Person; signer?: Device; handover?: Person; salt?: string }): Promise<Signed> {
  const { admin } = o;
  const signer = o.signer ?? admin.devices[0];
  const members = await Promise.all(o.members.map((m) => dk.buildTeamMember(m.did, `${o.salt ?? 'Name'} of ${m.name}`)));
  members.sort((a, b) => (a.did < b.did ? -1 : 1));
  const old = o.handover;
  const h = await admin.head();
  const oh = old ? await old.head() : null;
  const list = dk.buildMemberList({
    team_id: TEAM, version: o.version, prev: o.prev ? await dk.memberListHash(o.prev) : null, admin_did: admin.did, members,
    handover: old ? { admin_did: old.did, key_id: old.devices[0].record.key_id, chain_seq: oh!.seq, chain_head: oh!.hash } : null,
    key_id: signer.record.key_id, chain_seq: h.seq, chain_head: h.hash, created_at: now0 + tick++, nonce: nonce(),
  });
  const hash = await dk.objectHash(list);
  const sigs: unknown[] = [{ key_id: signer.record.key_id, sig: await dk.signObject(list, signer.seed), check: await checkOver(signer.checkPriv, hash) }];
  if (old) sigs.push({ key_id: old.devices[0].record.key_id, sig: await dk.signObject(list, old.devices[0].seed), check: await checkOver(old.devices[0].checkPriv, hash) });
  return { list, sigs };
}

async function anchorOf(m: Person, admin: Person) {
  const h = await m.head();
  const anchor = dk.buildAnchor({ member_did: m.did, team_id: TEAM, admin_did: admin.did, version: 1, prev: null, key_id: m.devices[0].record.key_id, chain_seq: h.seq, chain_head: h.hash, created_at: now0, nonce: nonce() });
  return { anchor, sig: await dk.signObject(anchor, m.devices[0].seed), check: await checkOver(m.devices[0].checkPriv, await dk.objectHash(anchor)) };
}


const sorted = (l: Signed[]) => [...l].sort((x, y) => x.list.version - y.list.version);

/** One phone of `me`, with a store of pins that lives across checks, and a server that serves `served`. */
function phone(me: Person, people: Person[]) {
  const served = { lists: [] as Signed[], anchor: null as unknown };
  const accounts = new AccountStore(new MemoryKv());
  const api = {
    chain: async (did: string) => { const p = people.find((x) => x.did === did); return p ? { ok: true, data: { entries: p.entries } } : { ok: false, status: 404, code: 'NOT_FOUND' }; },
    teamTrust: async (_team: string, q: { from?: number }) => {
      const all = sorted(served.lists);
      const win = all.filter((l) => l.list.version >= (q.from ?? 0)).slice(0, 256);
      const last = all.length ? all[all.length - 1] : null;
      return { ok: true, data: { lists: win, truncated: false, leaves: [], leaves_truncated: false, head: last ? { version: last.list.version } : null, admin_did: last ? last.list.admin_did : null } };
    },
    teamAnchor: async () => ({ ok: true, data: { anchor: served.anchor } }),
  };
  const check = async (): Promise<unknown> => {
    const d = { api, accounts, session: { lost: () => undefined }, bearer: 'b', own: await me.state(), ownDid: me.did } as unknown as TeamDeps;
    return verifyTeam(d, TEAM, { did: me.did, chain: d.own });
  };
  return { served, accounts, check };
}
const reason = async (p: Promise<unknown>): Promise<string> => { try { await p; return 'ok'; } catch (e) { return e instanceof TeamFailure ? e.reason : `other:${String(e)}`; } };

async function anchorLine(m: Person, admin: Person, version: number, prev: Awaited<ReturnType<typeof anchorOf>> | null) {
  const h = await m.head();
  const anchor = dk.buildAnchor({ member_did: m.did, team_id: TEAM, admin_did: admin.did, version, prev: prev ? await dk.anchorHash(prev.anchor) : null, key_id: m.devices[0].record.key_id, chain_seq: h.seq, chain_head: h.hash, created_at: now0 + version, nonce: nonce() });
  return { anchor, sig: await dk.signObject(anchor, m.devices[0].seed), check: await checkOver(m.devices[0].checkPriv, await dk.objectHash(anchor)) };
}

async function world() {
  const A = await Person.make('Anna');
  const M = await Person.make('Max');
  const B = await Person.make('Bea');
  const X = await Person.make('Intruder');
  const v1 = await listOf({ version: 1, prev: null, members: [A], admin: A });   // version 1: the admin alone
  const v2 = await listOf({ version: 2, prev: v1.list, members: [A, M], admin: A });
  const v3 = await listOf({ version: 3, prev: v2.list, members: [A, M, B], admin: B, handover: A });   // Anna hands over to Bea (both sign)
  return { A, M, B, X, v1, v2, v3 };
}

describe('the phone: who may be the admin of the team', () => {
  it('a former admin does not take the team back alone: Anna to Bea (co-signed), Bea, then Anna alone adding an intruder is refused, the pin stays', async () => {
    const w = await world();
    const v4 = await listOf({ version: 4, prev: w.v3.list, members: [w.A, w.M, w.B], admin: w.B });
    const v5 = await listOf({ version: 5, prev: v4.list, members: [w.A, w.M, w.B, w.X], admin: w.A });   // Anna alone
    const p = phone(w.M, [w.A, w.B, w.M]);
    p.served.anchor = await anchorLine(w.M, w.A, 1, null);                        // Max anchored Anna when he joined
    p.served.lists = [w.v1, w.v2, w.v3, v4];
    expect(await p.check()).toMatchObject({ version: 4, adminDid: w.B.did, firstCheck: true });
    p.served.lists = [w.v1, w.v2, w.v3, v4, v5];
    expect(await reason(p.check())).toBe('team_list_changed');
    expect((await p.accounts.teamPin(TEAM))?.version).toBe(4);
  });

  it('a member who anchors the admin AGAIN (a newer anchor than the pin was accepted under) is vouched for from the admin\'s latest run above the pin', async () => {
    const w = await world();
    const v4 = await listOf({ version: 4, prev: w.v3.list, members: [w.A, w.M, w.B], admin: w.A });      // Anna is admin again, alone
    const p = phone(w.M, [w.A, w.B, w.M]);
    const a1 = await anchorLine(w.M, w.B, 1, null);                               // first anchored to Bea
    p.served.anchor = a1;
    p.served.lists = [w.v1, w.v2, w.v3];
    expect(await p.check()).toMatchObject({ version: 3, adminDid: w.B.did });
    // the same anchor still stands while the list says Anna alone: refused
    p.served.lists = [w.v1, w.v2, w.v3, v4];
    expect(await reason(p.check())).toBe('team_list_changed');
    // Max compares codes with Anna and anchors her: a NEWER anchor of his own line
    p.served.anchor = await anchorLine(w.M, w.A, 2, a1);
    expect(await p.check()).toMatchObject({ version: 4, adminDid: w.A.did });
    expect((await p.accounts.teamPin(TEAM))).toMatchObject({ version: 4, anchor: { version: 2 } });
  });

  it('who reads follows the verified list: a member with the admin\'s signed name; after Max is taken off the list, alone (no ending)', async () => {
    const { currentReader, setReader } = await import('@suveren/approval-card/lib/tell-admin');
    const w = await world();
    const v3 = await listOf({ version: 3, prev: w.v2.list, members: [w.A], admin: w.A });   // Anna takes Max off
    const p = phone(w.M, [w.A, w.M]);
    p.served.anchor = await anchorLine(w.M, w.A, 1, null);
    p.served.lists = [w.v1, w.v2];
    try {
      await p.check();
      expect(currentReader()).toEqual({ kind: 'member', adminName: 'Name of Anna' });   // as the admin signed it in the list
      p.served.lists = [w.v1, w.v2, v3];
      await p.check().catch(() => undefined);
      expect((await p.accounts.teamPin(TEAM))).toMatchObject({ version: 3, member: false });
      expect(currentReader()).toEqual({ kind: 'personal' });
    } finally { setReader({ kind: 'unknown' }); }
  });
});
