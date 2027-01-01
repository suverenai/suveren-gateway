/**
 * The shared walk with REAL hap-core objects: real device chains (with added and removed devices), real signed lists, anchors and leaves,
 * real platform checks. The only stand-in is the Authority Server's paging, a function that serves what a test puts in it, including what a
 * hostile server would serve (a second list at a version, an old leave again, a list withheld, a leaver whose chain is gone).
 * The reviewer's scenarios of the phone walk and the gateway walk are cases here.
 */
import { describe, it, expect } from 'vitest';
import { webcrypto } from 'node:crypto';
import * as dk from '@hap/core/device-keys';
import type { ChainState, DeviceRecord, MemberList, TeamPin } from '@hap/core/device-keys';
import { LIMITS, listToConfirm, readHistory, teamListCode, verifyAsAdmin, verifyAsAdminByHandover, verifyAsMember, WalkFailure, type LeafEntry, type WalkEnv, type WalkPage } from './index';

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

async function leaveOf(m: Person, listVersion: number): Promise<LeafEntry> {
  const h = await m.head();
  const leave = dk.buildLeave({ member_did: m.did, team_id: TEAM, list_version: listVersion, key_id: m.devices[0].record.key_id, chain_seq: h.seq, chain_head: h.hash, created_at: now0, nonce: nonce() });
  return { leave, sig: await dk.signObject(leave, m.devices[0].seed), memberDid: m.did };
}

/** The Authority Server's paging: `window` versions per window; the leaves that name a version of that window (the real server's rule). */
function paging(lists: Signed[], leaves: LeafEntry[], window = 256): (from: number) => Promise<WalkPage> {
  const sorted = [...lists].sort((a, b) => a.list.version - b.list.version);
  return async (from) => {
    const win = sorted.filter((l) => l.list.version >= from).slice(0, window);
    const last = win.length ? win[win.length - 1].list.version : 0;
    const truncated = win.length > 0 && last < sorted[sorted.length - 1].list.version;
    return { lists: win, truncated, lastVersion: last, leaves: leaves.filter((l) => (l.leave as { list_version: number }).list_version >= from && (!truncated || (l.leave as { list_version: number }).list_version <= last)) };
  };
}

async function envFor(me: Person, others: Person[], o: { noLeaverChain?: string[] } = {}): Promise<WalkEnv> {
  const chains = new Map<string, ChainState>();
  for (const p of others) chains.set(p.did, await p.state());
  return {
    dk, teamId: TEAM, ownDid: me.did, own: await me.state(),
    adminChain: async (did) => { const c = chains.get(did); if (!c) throw Object.assign(new Error('chain_unknown'), { code: 'chain_unknown' }); return c; },
    leaverChain: async (did) => (o.noLeaverChain?.includes(did) ? null : chains.get(did) ?? null),
  };
}

const pinOf = async (s: Signed): Promise<TeamPin> => ({ version: s.list.version, hash: await dk.memberListHash(s.list) });
const refused = async (p: Promise<unknown>): Promise<string> => { try { await p; return 'ok'; } catch (e) { return e instanceof WalkFailure ? e.reason : `other:${String(e)}`; } };

async function team() {
  const A = await Person.make('Anna');
  const M = await Person.make('Max');
  const v1 = await listOf({ version: 1, prev: null, members: [A], admin: A });
  const v2 = await listOf({ version: 2, prev: v1.list, members: [A, M], admin: A });
  return { A, M, v1, v2 };
}

/** `n` versions on top of `v2`, each naming `members`. */
async function more(prev: Signed, n: number, members: Person[], admin: Person, signer?: Device, from = prev.list.version + 1): Promise<Signed[]> {
  const out: Signed[] = [];
  let p = prev;
  for (let v = from; v < from + n; v++) { p = await listOf({ version: v, prev: p.list, members, admin, signer }); out.push(p); }
  return out;
}

describe('the shared team walk', () => {
  it('a member verifies the lists from the anchored admin; the admin verifies their own', async () => {
    const t = await team();
    const hist = await readHistory(dk, TEAM, paging([t.v1, t.v2], []));
    const m = await verifyAsMember(await envFor(t.M, [t.A]), hist, t.A.did, null);
    expect(m).toMatchObject({ version: 2, adminDid: t.A.did });
    expect(m.members.map((x) => x.did).sort()).toEqual([t.A.did, t.M.did].sort());
    const a = await verifyAsAdmin(await envFor(t.A, [t.M]), hist, null);
    expect(a.version).toBe(2);
  });

  it('a forged SECOND window that carries an old version 3 is refused (a second hash at a version, across windows)', async () => {
    const t = await team();
    const rest = await more(t.v2, 5, [t.A, t.M], t.A);                   // v3..v7
    const lists = [t.v1, t.v2, ...rest];
    const forgedV3 = await listOf({ version: 3, prev: t.v2.list, members: [t.A, t.M], admin: t.A, salt: 'Forged' });
    const honest = paging(lists, [], 3);
    const fetch = async (from: number) => { const p = await honest(from); return from > 1 ? { ...p, lists: [forgedV3, ...p.lists] } : p; };
    expect(await refused(readHistory(dk, TEAM, fetch))).toBe('fork');
  });

  it('versions that are not contiguous from 1 are refused (a window withheld)', async () => {
    const t = await team();
    const rest = await more(t.v2, 4, [t.A, t.M], t.A);
    const lists = [t.v1, t.v2, ...rest.slice(1)];                       // v3 withheld
    expect(await refused(readHistory(dk, TEAM, paging(lists, [], 256)))).toBe('gap');
  });

  it('windows of 3 with the signer device REMOVED between them: the history is accepted, member and admin, and again with the pin at the head', async () => {
    const t = await team();
    const d1 = t.A.devices[0];
    const early = await more(t.v2, 4, [t.A, t.M], t.A, d1);             // v3..v6 signed by the first device
    const d2 = await t.A.addDevice();
    await t.A.removeDevice(d2, d1);                                       // the first device is gone
    const late = await more(early[early.length - 1], 4, [t.A, t.M], t.A, d2);   // v7..v10 signed by the second
    const lists = [t.v1, t.v2, ...early, ...late];
    const hist = await readHistory(dk, TEAM, paging(lists, [], 3));
    expect(hist.seen).toHaveLength(10);
    const env = await envFor(t.M, [t.A]);
    const first = await verifyAsMember(env, hist, t.A.did, null);
    expect(first).toMatchObject({ version: 10, rejected: null });
    const again = await verifyAsMember(env, hist, t.A.did, await pinOf(lists[lists.length - 1]));
    expect(again.version).toBe(10);
    const adminEnv = await envFor(t.A, [t.M]);
    expect((await verifyAsAdmin(adminEnv, hist, await pinOf(lists[lists.length - 1]))).version).toBe(10);
  });

  it('a hand-over AFTER the first window: ok for a member anchored to the new admin and for the new admin\'s own gateway', async () => {
    const t = await team();
    const B = await Person.make('Bea');
    const v3 = await listOf({ version: 3, prev: t.v2.list, members: [t.A, t.M, B], admin: t.A });
    const v4 = await listOf({ version: 4, prev: v3.list, members: [t.A, t.M, B], admin: B, handover: t.A });   // hand-over in window 2
    const v5 = await listOf({ version: 5, prev: v4.list, members: [t.A, t.M, B], admin: B });
    const lists = [t.v1, t.v2, v3, v4, v5];
    const hist = await readHistory(dk, TEAM, paging(lists, [], 2));
    const asMember = await verifyAsMember(await envFor(t.M, [t.A, B]), hist, B.did, null);
    expect(asMember).toMatchObject({ version: 5, adminDid: B.did });
    // the new admin's own gateway: she was a member (anchored to Anna), so she takes the member path through the hand-over she co-signed
    const asNewAdmin = await verifyAsMember(await envFor(B, [t.A]), hist, t.A.did, null);
    expect(asNewAdmin).toMatchObject({ version: 5, adminDid: B.did });
    // the admin path of someone whose first list is not theirs needs an anchor
    expect(await refused(verifyAsAdmin(await envFor(B, [t.A]), hist, null))).toBe('anchor_missing');
  });

  it('the old admin after a hand-over: anchor_missing, carrying the hand-over that verified', async () => {
    const t = await team();
    const B = await Person.make('Bea');
    const v3 = await listOf({ version: 3, prev: t.v2.list, members: [t.A, t.M, B], admin: B, handover: t.A });
    const hist = await readHistory(dk, TEAM, paging([t.v1, t.v2, v3], []));
    try { await verifyAsAdmin(await envFor(t.A, [B, t.M]), hist, null); throw new Error('no failure'); } catch (e) {
      expect(e).toBeInstanceOf(WalkFailure);
      expect((e as WalkFailure).reason).toBe('anchor_missing');
      expect((e as WalkFailure).handedOver).toMatchObject({ version: 3, adminDid: B.did });
    }
  });

  it('a hand-over list the old admin did not co-sign is no hand-over: rejected, nothing to move a pin to', async () => {
    const t = await team();
    const B = await Person.make('Bea');
    const bad = await listOf({ version: 3, prev: t.v2.list, members: [t.A, t.M, B], admin: B, handover: t.A });
    bad.sigs = [bad.sigs[0]];                                           // only the new admin signed
    const hist = await readHistory(dk, TEAM, paging([t.v1, t.v2, bad], []));
    expect(await refused(verifyAsAdmin(await envFor(t.A, [B, t.M]), hist, null))).toBe('rejected');
  });

  it('a leave of a version BEFORE a hand-over still applies, and one in window 1 of 260 versions applies at the head with the pin at 260', async () => {
    const t = await team();
    const N = await Person.make('Nora');
    const B = await Person.make('Bea');
    const v2 = await listOf({ version: 2, prev: t.v1.list, members: [t.A, B, t.M, N], admin: t.A });
    const v3 = await listOf({ version: 3, prev: v2.list, members: [t.A, B, t.M, N], admin: B, handover: t.A });
    const hist = await readHistory(dk, TEAM, paging([t.v1, v2, v3], [await leaveOf(N, 2)]));
    const out = await verifyAsMember(await envFor(t.M, [t.A, B, N]), hist, B.did, null);
    expect(out.members.map((x) => x.did).sort()).toEqual([t.A.did, B.did, t.M.did].sort());
    expect(out.left.has(N.did)).toBe(true);

    const rest = await more(v2, 258, [t.A, t.M, B, N], t.A);            // 3..260 (v3 re-made: the hand-over above is another history)
    const long = [t.v1, v2, ...rest];
    const histLong = await readHistory(dk, TEAM, paging(long, [await leaveOf(N, 2)]));
    expect(histLong.seen).toHaveLength(260);
    const env = await envFor(t.M, [t.A, B, N]);
    const first = await verifyAsMember(env, histLong, t.A.did, null);
    expect(first.left.has(N.did)).toBe(true);
    const again = await verifyAsMember(env, histLong, t.A.did, await pinOf(long[long.length - 1]));   // pinned at 260: the first window ends below it
    expect(again.version).toBe(260);
    expect(again.left.has(N.did)).toBe(true);
  }, 180_000);

  it('an OLD leave replayed against a member who was removed and added again does not apply (the leaver was not named in every version since)', async () => {
    const t = await team();
    const N = await Person.make('Nora');
    const v2 = await listOf({ version: 2, prev: t.v1.list, members: [t.A, t.M, N], admin: t.A });
    const v3 = await listOf({ version: 3, prev: v2.list, members: [t.A, t.M], admin: t.A });             // Nora removed
    const v4 = await listOf({ version: 4, prev: v3.list, members: [t.A, t.M, N], admin: t.A });          // and added again
    const hist = await readHistory(dk, TEAM, paging([t.v1, v2, v3, v4], [await leaveOf(N, 2), await leaveOf(N, 2)]));
    const out = await verifyAsMember(await envFor(t.M, [t.A, N]), hist, t.A.did, null);
    expect(out.left.has(N.did)).toBe(false);
    expect(out.members.map((x) => x.did)).toContain(N.did);
  });

  it('a leave that cannot be confirmed (the leaver\'s chain is gone, or the leave is forged) is ignored: the list still verifies, the leaver is judged by the lists', async () => {
    const t = await team();
    const N = await Person.make('Nora');
    const X = await Person.make('Xaver');
    const v2 = await listOf({ version: 2, prev: t.v1.list, members: [t.A, t.M, N], admin: t.A });
    const forged = { ...(await leaveOf(N, 2)), sig: (await leaveOf(X, 2)).sig };                           // Nora's leave with someone else's signature
    const gone = await envFor(t.M, [t.A], {});                                                            // no chain for Nora at all
    const hist = await readHistory(dk, TEAM, paging([t.v1, v2], [await leaveOf(N, 2), forged]));
    const out = await verifyAsMember(gone, hist, t.A.did, null);
    expect(out.version).toBe(2);
    expect(out.left.size).toBe(0);
    expect(out.members.map((x) => x.did)).toContain(N.did);
    const withChain = await verifyAsMember(await envFor(t.M, [t.A, N, X]), await readHistory(dk, TEAM, paging([t.v1, v2], [forged])), t.A.did, null);
    expect(withChain.left.size).toBe(0);                                                                   // forged: not a leave
  });

  it('this person\'s own leave is reported (left has their DID) so the host can say they are no member', async () => {
    const t = await team();
    const hist = await readHistory(dk, TEAM, paging([t.v1, t.v2], [await leaveOf(t.M, 2)]));
    const out = await verifyAsMember(await envFor(t.M, [t.A]), hist, t.A.did, null);
    expect(out.left.has(t.M.did)).toBe(true);
  });

  it('70 OTHER leavers do not use up the budget: the leave of the owner (and of this person) is still judged', async () => {
    const t = await team();
    const owner = await Person.make('Olga');
    const others = await Promise.all(Array.from({ length: 70 }, (_, i) => Person.make(`Other ${i}`)));
    const v2 = await listOf({ version: 2, prev: t.v1.list, members: [t.A, t.M, owner, ...others], admin: t.A });
    const leaves = [...(await Promise.all(others.map((o) => leaveOf(o, 2)))), await leaveOf(owner, 2)];   // the owner's leave is the LAST one
    const hist = await readHistory(dk, TEAM, paging([t.v1, v2], leaves));
    // the phone only has chains for this person and the owner; every other leaver's chain is null
    const env = await envFor(t.M, [t.A, owner]);
    const plain = await verifyAsMember({ ...env, leaverChain: async (did) => (did === owner.did ? await owner.state() : null) }, hist, t.A.did, null);
    expect(plain.left.has(owner.did), 'even without naming the owner first').toBe(true);
    const named = await verifyAsMember({ ...env, judgeFirst: [owner.did, t.M.did], leaverChain: async (did) => (did === owner.did ? await owner.state() : null) }, hist, t.A.did, null);
    expect(named.left.has(owner.did)).toBe(true);
    // with chains for everybody all 71 are judged
    const all = await envFor(t.M, [t.A, owner, ...others]);
    const full = await verifyAsMember({ ...all, judgeFirst: [owner.did] }, hist, t.A.did, null);
    expect(full.left.has(owner.did)).toBe(true);
    expect(full.left.size, 'every leaver is judged: the budget covers every member a list can name').toBe(71);
    expect(LIMITS.leaversJudged).toBeGreaterThanOrEqual(500);
  });

  it('a former admin does not take the team back alone: Anna to Bea (co-signed), Bea, then Anna alone adding an intruder is refused, for a member anchored to Anna and for Bea', async () => {
    const t = await team();
    const B = await Person.make('Bea');
    const X = await Person.make('Intruder');
    const v3 = await listOf({ version: 3, prev: t.v2.list, members: [t.A, t.M, B], admin: B, handover: t.A });   // Anna hands over to Bea (both sign)
    const v4 = await listOf({ version: 4, prev: v3.list, members: [t.A, t.M, B], admin: B });                    // Bea, alone
    const v5 = await listOf({ version: 5, prev: v4.list, members: [t.A, t.M, B, X], admin: t.A });               // Anna alone, adds an intruder
    const hist = await readHistory(dk, TEAM, paging([t.v1, t.v2, v3, v4, v5], []));
    const pin4 = await pinOf(v4);
    // the member's original anchor names Anna, the pin is v4: no newer anchor, so the walk starts at Anna's FIRST run and v5 is no hand-over
    const m = await verifyAsMember(await envFor(t.M, [t.A, B]), hist, t.A.did, pin4);
    expect(m).toMatchObject({ version: 4, adminDid: B.did, rejected: { version: 5, code: 'HANDOVER_REQUIRED' } });
    // the same for a member anchored to Bea herself
    const b = await verifyAsMember(await envFor(t.M, [t.A, B]), hist, B.did, pin4);
    expect(b).toMatchObject({ version: 4, adminDid: B.did, rejected: { version: 5, code: 'HANDOVER_REQUIRED' } });
    // and with no pin at all
    const none = await verifyAsMember(await envFor(t.M, [t.A, B]), hist, t.A.did, null);
    expect(none).toMatchObject({ version: 4, rejected: { version: 5, code: 'HANDOVER_REQUIRED' } });
  });

  it('a member who anchors the admin again (a NEWER anchor than the one the pin was accepted under) is vouched for from that admin latest run above the pin', async () => {
    const t = await team();
    const B = await Person.make('Bea');
    const v3 = await listOf({ version: 3, prev: t.v2.list, members: [t.A, t.M, B], admin: B, handover: t.A });          // Anna hands over to Bea
    const v4 = await listOf({ version: 4, prev: v3.list, members: [t.A, t.M, B], admin: t.A });                          // Anna is admin again (signed by her alone)
    const hist3 = await readHistory(dk, TEAM, paging([t.v1, t.v2, v3], []));
    const hist4 = await readHistory(dk, TEAM, paging([t.v1, t.v2, v3, v4], []));
    const env = await envFor(t.M, [t.A, B]);
    // anchored to Bea: accepted at v3 (pinned)
    const atV3 = await verifyAsMember(env, hist3, B.did, null);
    expect(atV3.version).toBe(3);
    const pin3 = await pinOf(v3);
    // the same anchor still stands: v4 (Anna alone) is no hand-over
    expect(await verifyAsMember(env, hist4, t.A.did, pin3)).toMatchObject({ version: 3, rejected: { version: 4, code: 'HANDOVER_REQUIRED' } });
    // a NEWER anchor to Anna (the person compared codes with her again): the walk starts at her run above the pin
    const again = await verifyAsMember(env, hist4, t.A.did, pin3, { anchorNewer: true });
    expect(again).toMatchObject({ version: 4, adminDid: t.A.did, rejected: null });
    // a newer anchor changes nothing when there is no pin to be above
    expect(await verifyAsMember(env, hist4, t.A.did, null, { anchorNewer: true })).toMatchObject({ version: 3, rejected: { version: 4, code: 'HANDOVER_REQUIRED' } });
  });

  it('a pin above what the server serves is a rollback, a different list at the pinned version is a fork', async () => {
    const t = await team();
    const hist = await readHistory(dk, TEAM, paging([t.v1, t.v2], []));
    const env = await envFor(t.M, [t.A]);
    expect(await refused(verifyAsMember(env, hist, t.A.did, { version: 5, hash: 'sha256:' + 'a'.repeat(64) }))).toBe('rollback');
    expect(await refused(verifyAsMember(env, hist, t.A.did, { version: 2, hash: 'sha256:' + 'b'.repeat(64) }))).toBe('fork');
  });

  it('32 windows x 10 pages x 1000 leaves: what is kept is bounded, and reading them stays fast', async () => {
    const t = await team();
    const fakes: LeafEntry[] = [];
    // 320 000 leaves of 4 000 different (unnamed) people, each repeated; the server can send what it likes
    const people = Array.from({ length: 4000 }, (_, i) => `did:key:z6Mk${String(i).padStart(40, 'x')}`);
    for (let i = 0; i < 320_000; i++) fakes.push({ leave: { n: i % 50 }, sig: `s${i % 7}`, memberDid: people[i % people.length] });
    const base = paging([t.v1, t.v2], []);
    const t0 = Date.now();
    const hist = await readHistory(dk, TEAM, async (from) => ({ ...(await base(from)), leaves: fakes }));
    expect(hist.leaves.size).toBeLessThanOrEqual(LIMITS.leaversKept * LIMITS.leavesPerMember);
    expect(Date.now() - t0).toBeLessThan(20_000);
    const out = await verifyAsMember(await envFor(t.M, [t.A]), hist, t.A.did, null);   // none of them is named by the head: nothing judged
    expect(out.left.size).toBe(0);
  });

  it('a server that never stops paging is refused after 32 windows (gap)', async () => {
    const t = await team();
    const endless = async (from: number): Promise<WalkPage> => ({ lists: [t.v1, t.v2], truncated: true, lastVersion: from + 1, leaves: [] });
    expect(await refused(readHistory(dk, TEAM, endless))).toBe('gap');
  });
});

describe('the admin signs the list again after the signing device is gone', () => {
  /** Anna (admin) adds a second device, which then removes the first: the one that signed every list so far. */
  async function signerGone(t: Awaited<ReturnType<typeof team>>) {
    const second = await t.A.addDevice();
    await t.A.removeDevice(second, t.A.devices[0]);
    return second;
  }

  it('the ordinary check refuses the list; the list to confirm names everybody with the date since; signed again, the ordinary check accepts it', async () => {
    const t = await team();
    const second = await signerGone(t);
    const hist = await readHistory(dk, TEAM, paging([t.v1, t.v2], []));
    expect(await refused(verifyAsAdmin(await envFor(t.A, [t.M]), hist, null))).toBe('invalid');
    const c = (await listToConfirm(await envFor(t.A, [t.M]), hist, null))!;
    expect([c.version, c.hash]).toEqual([2, await dk.memberListHash(t.v2.list)]);
    expect(c.members.find((m) => m.did === t.M.did)).toEqual({ did: t.M.did, name: 'Name of Max', since: t.v2.list.created_at });
    expect(c.members.find((m) => m.did === t.A.did)!.since).toBe(t.v1.list.created_at);
    const v3 = await listOf({ version: 3, prev: t.v2.list, members: [t.A, t.M], admin: t.A, signer: second });
    const after = await readHistory(dk, TEAM, paging([t.v1, t.v2, v3], []));
    expect((await verifyAsAdmin(await envFor(t.A, [t.M]), after, null)).version).toBe(3);
    expect((await verifyAsMember(await envFor(t.M, [t.A]), after, t.A.did, await pinOf(t.v2))).version).toBe(3);
    expect(await listToConfirm(await envFor(t.A, [t.M]), after, null), 'nothing to repair any more').toBeNull();
  });

  it('a list whose signer is still a device of the admin is never offered', async () => {
    const t = await team();
    expect(await listToConfirm(await envFor(t.A, [t.M]), await readHistory(dk, TEAM, paging([t.v1, t.v2], [])), null)).toBeNull();
  });

  it('a pin is kept to: an older list is a rollback, another list at the pinned version a fork, a newer one that contains it is offered', async () => {
    const t = await team();
    const v3 = await listOf({ version: 3, prev: t.v2.list, members: [t.A, t.M], admin: t.A });
    const fork = await listOf({ version: 3, prev: t.v2.list, members: [t.A], admin: t.A });
    await signerGone(t);
    const e = await envFor(t.A, [t.M]);
    expect(await refused(listToConfirm(e, await readHistory(dk, TEAM, paging([t.v1, t.v2], [])), await pinOf(v3)))).toBe('rollback');
    expect(await refused(listToConfirm(e, await readHistory(dk, TEAM, paging([t.v1, t.v2, fork], [])), await pinOf(v3)))).toBe('fork');
    expect((await listToConfirm(e, await readHistory(dk, TEAM, paging([t.v1, t.v2, v3], [])), await pinOf(t.v2)))!.version).toBe(3);
  });

  it('hostile: a list by a key that was never the admin\'s, one that names a point after the removal, and a broken link are refused', async () => {
    const t = await team();
    const stranger = await device('a stranger');
    const byStranger = await listOf({ version: 3, prev: t.v2.list, members: [t.A, t.M], admin: t.A, signer: stranger });
    const old = t.A.devices[0];
    await signerGone(t);
    const e = await envFor(t.A, [t.M]);
    expect(await refused(listToConfirm(e, await readHistory(dk, TEAM, paging([t.v1, t.v2, byStranger], [])), null))).toBe('invalid');
    const afterRemoval = await listOf({ version: 3, prev: t.v2.list, members: [t.A, t.M], admin: t.A, signer: old });
    expect(await refused(listToConfirm(e, await readHistory(dk, TEAM, paging([t.v1, t.v2, afterRemoval], [])), null))).toBe('invalid');
    const noLink = await listOf({ version: 3, prev: t.v1.list, members: [t.A, t.M], admin: t.A, signer: old });
    expect(await refused(listToConfirm(e, await readHistory(dk, TEAM, paging([t.v1, t.v2, { ...noLink, list: { ...noLink.list, version: 3 } }], [])), null))).toBe('invalid');
  });

  it('hostile: a removed device signs a false member on top, back-dated. No machine check sees it; the list code of a member\'s true list does not match', async () => {
    const t = await team();
    const X = await Person.make('Mallory');
    const back = await listOf({ version: 3, prev: t.v2.list, members: [t.A, t.M, X], admin: t.A });   // names the head from before the removal
    await signerGone(t);
    const c = (await listToConfirm(await envFor(t.A, [t.M, X]), await readHistory(dk, TEAM, paging([t.v1, t.v2, back], [])), null))!;
    expect(c.members.map((m) => m.name)).toContain('Name of Mallory');
    const member = await verifyAsMember(await envFor(t.M, [t.A]), await readHistory(dk, TEAM, paging([t.v1, t.v2], [])), t.A.did, await pinOf(t.v2));
    expect(await teamListCode(TEAM, member.hash)).not.toBe(await teamListCode(TEAM, c.hash));
    // and the member's own gateway, shown the false list, accepts nothing newer than what it had
    expect((await verifyAsMember(await envFor(t.M, [t.A]), await readHistory(dk, TEAM, paging([t.v1, t.v2, back], [])), t.A.did, await pinOf(t.v2))).rejected).toMatchObject({ version: 3 });
  });

  it('hostile: an older list on a computer without a pin is offered, and its code is not the one of the members\' newer list', async () => {
    const t = await team();
    const v3 = await listOf({ version: 3, prev: t.v2.list, members: [t.A], admin: t.A });   // Max was removed
    await signerGone(t);
    const c = (await listToConfirm(await envFor(t.A, [t.M]), await readHistory(dk, TEAM, paging([t.v1, t.v2], [])), null))!;
    expect(await teamListCode(TEAM, c.hash)).not.toBe(await teamListCode(TEAM, await dk.memberListHash(v3.list)));
  });

  it('somebody whose signed leave applies is named as left', async () => {
    const t = await team();
    const leave = await leaveOf(t.M, 2);
    await signerGone(t);
    const c = (await listToConfirm(await envFor(t.A, [t.M]), await readHistory(dk, TEAM, paging([t.v1, t.v2], [leave])), null))!;
    expect([...c.left]).toEqual([t.M.did]);
  });

  it('the code: 6 groups of 4 digits, another one for another list and for another team', async () => {
    const h = `sha256:${'ab'.repeat(32)}`;
    const code = await teamListCode(TEAM, h);
    expect(code).toMatch(/^(\d{4} ){5}\d{4}$/);
    expect(await teamListCode(TEAM, h)).toBe(code);
    expect(await teamListCode('team_two', h)).not.toBe(code);
    expect(await teamListCode(TEAM, `sha256:${'ab'.repeat(31)}ac`)).not.toBe(code);
  });
});

describe('an admin who got the team by a hand-over, without a valid anchor of their own', () => {
  async function handed() {
    const t = await team();
    const v3 = await listOf({ version: 3, prev: t.v2.list, members: [t.A, t.M], admin: t.M, handover: t.A });
    return { ...t, v3 };
  }

  it('their own device chain is the root; after the signing device went, the list is offered, and signed again it verifies', async () => {
    const t = await handed();
    expect((await verifyAsAdminByHandover(await envFor(t.M, [t.A]), await readHistory(dk, TEAM, paging([t.v1, t.v2, t.v3], [])), null)).version).toBe(3);
    const second = await t.M.addDevice();
    await t.M.removeDevice(second, t.M.devices[0]);
    const hist = await readHistory(dk, TEAM, paging([t.v1, t.v2, t.v3], []));
    expect(await refused(verifyAsAdminByHandover(await envFor(t.M, [t.A]), hist, null))).toBe('invalid');
    expect((await listToConfirm(await envFor(t.M, [t.A]), hist, null))!.version).toBe(3);
    const v4 = await listOf({ version: 4, prev: t.v3.list, members: [t.A, t.M], admin: t.M, signer: second });
    expect(await verifyAsAdminByHandover(await envFor(t.M, [t.A]), await readHistory(dk, TEAM, paging([t.v1, t.v2, t.v3, v4], [])), null)).toMatchObject({ version: 4, adminDid: t.M.did });
  });

  it('a change of admin with only their own signature is refused (the one-signature exception is for an anchor only), in both checks', async () => {
    const t = await team();
    const alone = await listOf({ version: 3, prev: t.v2.list, members: [t.A, t.M], admin: t.M });
    expect(await refused(verifyAsAdminByHandover(await envFor(t.M, [t.A]), await readHistory(dk, TEAM, paging([t.v1, t.v2, alone], [])), null))).toBe('invalid');
    const second = await t.M.addDevice();
    await t.M.removeDevice(second, t.M.devices[0]);
    expect(await refused(listToConfirm(await envFor(t.M, [t.A]), await readHistory(dk, TEAM, paging([t.v1, t.v2, alone], [])), null))).toBe('invalid');
  });

  it('somebody who never was admin, and one who handed the team on, get nothing from these checks', async () => {
    const t = await handed();
    expect(await refused(verifyAsAdminByHandover(await envFor(t.A, [t.M]), await readHistory(dk, TEAM, paging([t.v1, t.v2, t.v3], [])), null))).toBe('anchor_missing');
    expect(await refused(listToConfirm(await envFor(t.A, [t.M]), await readHistory(dk, TEAM, paging([t.v1, t.v2, t.v3], [])), null))).toBe('anchor_missing');
    const S = await Person.make('Stranger');
    expect(await refused(listToConfirm(await envFor(S, [t.A, t.M]), await readHistory(dk, TEAM, paging([t.v1, t.v2], [])), null))).toBe('anchor_missing');
  });
});
