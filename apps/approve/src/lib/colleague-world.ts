/**
 * A test world for a COLLEAGUE's request on this phone (team approval, slice S3): this phone's person is an approver; the request and the
 * mandate belong to a colleague (the owner) with a device chain of their own; the team has a signed member list.
 *
 * Real keys, real signatures, real hap-core verification: the owner, the admin and this person each have an account on a fake Authority
 * Server of their own (so each has real devices and a real fake-passkey check), and the server this phone talks to carries their chains,
 * the signed lists and this person's anchor, the way the real routes do.
 *
 * TEST FIXTURE, marked: the version-1 list is made here with hap-core directly. In production the admin signs it by button (slice S1);
 * until that lands, nothing else makes one. The shapes are the ones S1's `adminCreateList` and the existing `adminAdd` make.
 */
import {
  b64uEncode, buildAnchor, buildMemberList, buildTeamMember, objectHash, randomBytes, signedBytes, memberListHash,
  type ChainState,
} from '@hap/core/device-keys';
import { encodeDidKey, type MandatePayload } from '@hap/core';
import { FakeAs, registerPhone, testRuntime, type TestRuntime } from './test-kit';
import { cardWorld, signGrant, AUTHZ, PROFILE, PROPOSAL_ID, type WorldOptions } from './card-world';

export const TEAM_ID = 'team-0001';

export interface Person {
  name: string;
  as: FakeAs;
  rt: TestRuntime;
  did: string;
  keyId: string;
  chain: ChainState;
  /** Sign `obj` with this person's device and pass this person's check over its hash, as the gateway does for a list or an anchor. */
  sign(obj: object, withCheck?: boolean): Promise<{ key_id: string; sig: string; check?: unknown }>;
}

/** A person with an account and an open session on a server of their own. */
export async function newPerson(name: string, now?: number): Promise<Person> {
  const as = await FakeAs.create();
  if (now !== undefined) as.clock = now;
  const rt = testRuntime(as);
  await registerPhone(rt, as, `${name}'s phone`);
  const opened = await rt.session.open();
  if (!opened.ok) throw new Error('the session did not open');
  return personOf(name, as, rt);
}

async function personOf(name: string, as: FakeAs, rt: TestRuntime): Promise<Person> {
  const account = (await rt.accounts.read())!;
  const open = rt.session.current()!;
  return {
    name, as, rt, did: account.root_did, keyId: account.key_id, chain: open.chain,
    async sign(obj, withCheck = true) {
      const sig = b64uEncode(await rt.keys.sign(signedBytes(obj)));
      return { key_id: account.key_id, sig, ...(withCheck ? { check: await rt.check.prove(account.check.cred_id, await objectHash(obj)) } : {}) };
    },
  };
}

export interface ColleagueOptions extends Omit<WorldOptions, 'ownerDid' | 'mandate' | 'grant' | 'pendingApprovers'> {
  /** Who signs the member lists: the owner (default), this phone's person, or a third person. */
  admin?: 'owner' | 'me' | 'third';
  /** Names on the list. */
  names?: { owner?: string; me?: string; admin?: string };
  /** Version 2 adds the owner and this person to the admin (default). `false`: only version 1 exists (the admin alone). */
  v2?: boolean;
  /** List members of version 2 without these. */
  leave?: { owner?: true; me?: true };
  /** Other members of version 2 on (fake people with real DIDs, no chain): for a team with many leavers. */
  others?: number;
  /** More list versions: the total number of versions (each adds the same members; at least 2). */
  versions?: number;
  /** A hand-over of the admin role at the next version (copying the members): to a new person or to this person. `anchor`: which admin this person's anchor names. */
  handover?: { to: 'extra' | 'me'; anchor: 'old' | 'new' };
  /** Version 3: the admin adds one more person while the colleague stays listed (the history a pin sits on top of). */
  v3?: boolean;
  /** This person's own anchor ("I trust this admin"): default made; `false`: none. Ignored when this person is the admin. */
  anchor?: boolean;
  /** The mandate names these approvers instead of this person (DIDs, or 'me'). Default: this person alone. */
  approvers?: Array<'me' | string>;
  /** The mandate's signed grant lives in this team (default: the team of this world). */
  grantGroupId?: string;
  /** No grant at all. */
  noGrant?: true;
  /** The request waits for this user id instead of this person. */
  pendingApprovers?: string[];
}

export async function colleagueWorld(o: ColleagueOptions = {}) {
  const owner = await newPerson('Ben Owner');
  const third = o.admin === 'third' ? await newPerson('Tina Admin') : null;
  const world = await cardWorld({
    ...o,
    ownerDid: owner.did,
    pendingApprovers: o.pendingApprovers ?? ['user-1'],
    pendingDomains: o.pendingDomains ?? [],
    mandate: (account) => ({
      commitment_mode: 'review_above_cap',
      above_cap_caps: { [Object.keys((PROFILE as unknown as { boundsSchema: { fields: object } }).boundsSchema.fields)[0]]: 10 },
      above_cap_approvers: (o.approvers ?? ['me']).map((a) => (a === 'me' ? account.root_did : a)).sort(),
      above_cap_approvals: 1,
    }),
    grant: { none: true },
  });
  const { as, rt, account } = world;
  const me = await personOf('Anna Me', as, rt);
  const admin = o.admin === 'me' ? me : o.admin === 'third' ? third! : owner;
  const names = { owner: o.names?.owner ?? owner.name, me: o.names?.me ?? me.name, admin: o.names?.admin ?? admin.name };
  const payload = world.payload as unknown as MandatePayload;

  // the chains this phone will fetch: the owner's, the admin's
  as.chainsOf.set(owner.did, owner.as.entries);
  if (third) as.chainsOf.set(third.did, third.as.entries);

  // the owner's signed grant: names the team, and the approvers (this phone's person) in `chain_dids`
  if (!o.noGrant) {
    const approvers = (payload.above_cap_approvers ?? []) as string[];
    as.grants.set(payload.mandate_id, [await signGrant(owner.rt, payload, { chainDids: approvers, groupId: o.grantGroupId ?? TEAM_ID })]);
  }

  // the signed member lists, the admin alone first (TEST FIXTURE for slice S1's "version 1 by button")
  const lists: Array<{ list: unknown; sigs: unknown }> = [];
  let newAdmin: Person | null = null;
  const crowdDids: string[] = [];
  const make = async (version: number, prev: string | null, members: Array<{ did: string; name: string }>) => {
    const list = buildMemberList({
      team_id: TEAM_ID, version, prev, admin_did: admin.did,
      members: (await Promise.all(members.map((m) => buildTeamMember(m.did, m.name)))).sort((a, b) => (a.did < b.did ? -1 : a.did > b.did ? 1 : 0)),
      handover: null, key_id: admin.keyId, chain_seq: admin.chain.head.seq, chain_head: admin.chain.head.hash,
      created_at: as.now() - 1000 + version, nonce: b64uEncode(randomBytes(16)),
    });
    const s = await admin.sign(list);
    lists.push({ list, sigs: [s] });
    return memberListHash(list);
  };
  const h1 = await make(1, null, [{ did: admin.did, name: names.admin }]);
  if (o.v2 !== false) {
    const crowd = await Promise.all(Array.from({ length: o.others ?? 0 }, async () => ({ did: encodeDidKey(randomBytes(32)), name: 'Someone' })));
    const everyone = [
      { did: admin.did, name: names.admin },
      ...(admin.did !== owner.did && !o.leave?.owner ? [{ did: owner.did, name: names.owner }] : []),
      ...(admin.did !== me.did && !o.leave?.me ? [{ did: me.did, name: names.me }] : []),
      ...crowd,
    ];
    crowdDids.push(...crowd.map((c) => c.did));
    let h = await make(2, h1, everyone);
    let version = 2;
    if (o.v3) h = await make(++version, h, [...everyone, { did: (await newPerson('Extra Person')).did, name: 'Extra Person' }]);
    for (; version < (o.versions ?? 0);) h = await make(++version, h, everyone);
    if (o.handover) {
      const nw = o.handover.to === 'me' ? me : await newPerson('New Admin');
      newAdmin = nw;
      if (nw !== me) { as.chainsOf.set(nw.did, nw.as.entries); }
      as.chainsOf.set(admin.did, admin.as.entries);
      const members = await Promise.all([...everyone, ...(everyone.some((m) => m.did === nw.did) ? [] : [{ did: nw.did, name: nw.name }])].map((m) => buildTeamMember(m.did, m.name)));
      const list = buildMemberList({
        team_id: TEAM_ID, version: ++version, prev: h, admin_did: nw.did,
        members: members.sort((a, b) => (a.did < b.did ? -1 : a.did > b.did ? 1 : 0)),
        handover: { admin_did: admin.did, key_id: admin.keyId, chain_seq: admin.chain.head.seq, chain_head: admin.chain.head.hash },
        key_id: nw.keyId, chain_seq: nw.chain.head.seq, chain_head: nw.chain.head.hash, created_at: as.now() - 1000 + version, nonce: b64uEncode(randomBytes(16)),
      });
      lists.push({ list, sigs: [await nw.sign(list), await admin.sign(list)] });
    }
  }

  // this person's anchor (a member's own "I trust this admin for this team"); the admin has none
  let anchor: unknown = null;
  const anchored = o.handover?.anchor === 'new' && newAdmin ? newAdmin : admin;
  if (anchored.did !== me.did && o.anchor !== false) {
    const a = buildAnchor({
      member_did: me.did, team_id: TEAM_ID, admin_did: anchored.did, version: 1, prev: null, key_id: me.keyId,
      chain_seq: me.chain.head.seq, chain_head: me.chain.head.hash, created_at: as.now() - 900, nonce: b64uEncode(randomBytes(16)),
    });
    const s = await me.sign(a);
    anchor = { anchor: a, sig: s.sig, check: s.check, version: 1, hash: await objectHash(a), stored_at: as.now() };
  }
  as.teams.set(TEAM_ID, { lists: lists as never, anchor: anchor as never, leaves: [], role: 'member', adminDid: (newAdmin ?? admin).did });
  void account; void PROPOSAL_ID; void AUTHZ;
  return { ...world, owner, me, admin, third, names, lists, crowdDids };
}
export type ColleagueWorld = Awaited<ReturnType<typeof colleagueWorld>>;
