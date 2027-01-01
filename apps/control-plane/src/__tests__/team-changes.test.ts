/**
 * Changes of a team's list after the join (DEC-73 step 5): the rules the screens rely on, with the Authority Server, the verified
 * head and the touch stood in by small fakes and REAL hap-core for the lists and the identity codes. NOT covered here (needs real
 * servers, real chains and a touch): the lists actually being verified by the Authority Server and by the members' gateways, the
 * native prompt text; that is `test/team-admin-change.test.ts` and the Playwright spec in suveren-e2e. NOT RUN when written
 * (the machine was held by a full e2e run).
 */
import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import { TeamListChanges } from '../lib/team-changes';
import { CodeGate, type TeamJoin } from '../lib/team-join';
import { deviceKeys } from '../lib/device-keys-lazy';
import { TeamTrustUnavailable } from '../lib/mandate-grants';
import type { MemberList } from '@hap/core/device-keys';
import { teamListCode } from '@suveren/team-trust-walk';

const TEAM = 't1';
const kid = (c: string): string => Buffer.alloc(32, c).toString('base64url');
const K_ME = kid('m'), K_SIGNER = kid('s'), K_OLD = kid('o'), K_B = kid('b');

async function did(): Promise<string> { return (await (await deviceKeys()).deriveRootKey(randomBytes(16))).did; }

interface Rig { verified: number; c: TeamListChanges; posts: Array<{ method: string; path: string; body: any }>; touches: number; auths: unknown[]; head: { list: MemberList; hash: string }; people: Who }

/** `own` is this gateway's person; `members` the verified list (own first: the admin when `admin` is true). */
type Who = Record<'own' | 'maria' | 'jonas' | 'other' | 'newMaria', string>;
async function rig(o: { admin: boolean; oneDevice?: boolean; offers?: (w: Who) => Record<string, unknown>; signerActive?: boolean; pin?: (head: { list: MemberList; hash: string }) => { version: number; hash: string } | null; asLists?: (head: { list: MemberList; hash: string }) => MemberList[]; handover?: (head: { list: MemberList; hash: string }, w: Who) => unknown; anchor?: 'none' | 'ok' | 'invalid'; withHead?: boolean; /** The list to confirm when it cannot be verified (read at every call). */ repair?: (r: Rig) => unknown }): Promise<Rig> {
  const dk = await deviceKeys();
  const own = await did(); const maria = await did(); const jonas = await did(); const other = await did(); const newMaria = await did();
  const adminDid = o.admin ? own : other;
  const members = await Promise.all([own, maria, jonas, other].filter((d, i, a) => a.indexOf(d) === i).map(d => dk.buildTeamMember(d, d === own ? 'Me' : d === maria ? 'Maria' : d === jonas ? 'Jonas' : 'Other')));
  members.sort((a, b) => (a.did < b.did ? -1 : 1));
  const list = dk.buildMemberList({ team_id: TEAM, version: 3, prev: 'sha256:' + 'a'.repeat(64), admin_did: adminDid, members, handover: null, key_id: K_SIGNER, chain_seq: 1, chain_head: 'sha256:' + 'b'.repeat(64), created_at: 1794000000, nonce: Buffer.alloc(16, 'n').toString('base64url') });
  const head = { list, hash: await dk.memberListHash(list) };
  const posts: Rig['posts'] = [];
  const people: Who = { own, maria, jonas, other, newMaria };
  const out = { posts, touches: 0, verified: 0, auths: [], head, people } as unknown as Rig;
  const gate = new CodeGate(() => 0);
  const asCall = async (method: string, path: string, body?: unknown) => {
    posts.push({ method, path, body });
    if (method === 'GET' && path.endsWith('/offers')) return { status: 200, body: { admin_did: adminDid, admin_gone: false, ...(o.offers ? o.offers(people) : {}) } };
    if (method === 'GET' && path.endsWith('/handover')) return { status: 200, body: { handover: o.handover ? o.handover(head, people) : null } };
    if (method === 'GET' && path.endsWith('/anchor')) return { status: 200, body: { anchor: { anchor: { admin_did: adminDid } } } };
    if (method === 'GET' && path.includes('/trust')) return { status: 200, body: { lists: [] } };
    return { status: 201, body: {} };
  };
  const join = {
    active: () => true,
    teamId: (v: unknown) => v as string,
    userId: (v: unknown) => v as string,
    session: async () => ({ credential: 'x', stored: { rootDid: own, keyId: K_ME }, own: { devices: { [K_SIGNER]: { removed_seq: o.signerActive === false ? 2 : null, check: { type: 'platform', pub: 's' } }, [K_ME]: { removed_seq: null, check: { type: 'platform', pub: 'm' } }, ...(o.oneDevice ? {} : { [K_B]: { removed_seq: null, check: { type: 'webauthn', pub: 'b' } } }) }, head: { seq: 5, hash: 'sha256:' + 'c'.repeat(64) } } }),
    call: async (_s: unknown, m: string, p: string, b?: unknown) => asCall(m, p, b),
    signWithCheck: async (...a: unknown[]) => { out.touches++; out.auths.push(a[4]); return { sig: 'sig', check: { signature: 'chk' } }; },
    anchorState: async () => o.anchor ?? 'none',
    adminGate: gate,
    verifyAgain: async () => { out.verified++; },
    d: { trust: { forRepair: async () => (o.repair ? o.repair(out) : null), head: async () => (o.withHead === false ? (() => { throw new TeamTrustUnavailable('stale'); })() : head) }, grants: { verifiedChainOf: async () => ({ devices: {}, root_did: 'x' }) } },
  } as unknown as TeamJoin;
  out.c = new TeamListChanges({ join, now: () => 1794000100 });
  return out;
}

describe('what is on offer: only what the verified list names', () => {
  it('the admin sees remove offers for listed members only, never for itself or a stranger, with the name from the signed list', async () => {
    let stranger = '';
    const r = await rig({ admin: true, offers: w => ({ remove: [{ did: w.maria, name: 'Hacker', reason: 'left' }, { did: w.own, reason: 'left' }, { did: stranger = w.newMaria, reason: 'removed' }] }) });
    const s = await r.c.status(TEAM);
    expect(s.role).toBe('admin');
    if (s.role !== 'admin') return;
    expect(s.remove).toEqual([{ did: r.people.maria, name: 'Maria', reason: 'left' }]);
    expect(s.remove.map(x => x.did)).not.toContain(stranger);
    expect(s.candidates.map(x => x.did)).not.toContain(r.people.own);
  });

  it('a replacement is offered with the old name; an offer for the admin itself is ignored', async () => {
    const r = await rig({ admin: true, anchor: 'ok', offers: w => ({ replace: [{ old_did: w.maria, new_did: w.newMaria, user_id: 'u1' }, { old_did: w.own, new_did: w.newMaria, user_id: 'u2' }] }) });
    const s = await r.c.status(TEAM);
    expect(s.role === 'admin' && s.replace).toEqual([{ oldDid: r.people.maria, newDid: r.people.newMaria, name: 'Maria', userId: 'u1', triesLeft: 3, compared: false, anchor: 'ok' }]);
  });

  it('re-sign is decided HERE from the own chain, not by what the Authority Server says', async () => {
    const gone = await rig({ admin: true, signerActive: false, offers: () => ({ resign: null }) });
    const sg = await gone.c.status(TEAM);
    expect(sg.role === 'admin' && sg.resign).toBe(true);
    const fine = await rig({ admin: true, signerActive: true, offers: () => ({ resign: { signer_key_id: K_SIGNER } }) });
    const sf = await fine.c.status(TEAM);
    expect(sf.role === 'admin' && sf.resign).toBe(false);
  });

  it('a member sees that the admin is gone, and never the admin\'s offers', async () => {
    const r = await rig({ admin: false, offers: () => ({ admin_gone: true }) });
    const s = await r.c.status(TEAM);
    expect(s).toMatchObject({ role: 'member', adminGone: true });
    expect(JSON.stringify(s)).not.toContain('"remove"');
  });
});

describe('remove: one touch, built on the verified head', () => {
  it('posts the list without that person: version + 1, prev = the head hash, admin stays, sorted', async () => {
    const r = await rig({ admin: true });
    const maria = r.head.list.members.find(m => m.name === 'Maria')!.did;
    expect(await r.c.removeMember(TEAM, maria)).toEqual({ version: 4 });
    const post = r.posts.find(p => p.method === 'POST')!;
    expect(post.path).toBe(`/api/teams/${TEAM}/members/remove`);
    expect(post.body.list.version).toBe(4);
    expect(post.body.list.prev).toBe(r.head.hash);
    expect(post.body.list.admin_did).toBe(r.people.own);
    expect(post.body.list.members.map((m: { did: string }) => m.did)).not.toContain(maria);
    expect(post.body.list.members.map((m: { did: string }) => m.did)).toEqual([...post.body.list.members.map((m: { did: string }) => m.did)].sort());
    expect(r.touches).toBe(1);
    expect(r.verified, 'the new head is read at once, so a second change builds on it (not on the head kept for 5 minutes)').toBe(1);
  });
  it('refuses to remove the admin itself, a stranger, or when this person is not the admin; no touch is spent', async () => {
    const r = await rig({ admin: true });
    await expect(r.c.removeMember(TEAM, r.people.own)).rejects.toMatchObject({ code: 'bad_request' });
    await expect(r.c.removeMember(TEAM, await did())).rejects.toMatchObject({ code: 'not_a_member' });
    const m = await rig({ admin: false });
    await expect(m.c.removeMember(TEAM, m.people.maria)).rejects.toMatchObject({ code: 'not_admin' });
    expect(r.touches + m.touches).toBe(0);
  });
  it('without a verified head nothing is signed', async () => {
    const r = await rig({ admin: true, withHead: false });
    await expect(r.c.removeMember(TEAM, r.people.maria)).rejects.toMatchObject({ code: 'trust_unavailable' });
    expect(r.touches).toBe(0);
  });
});

describe('a new identity of a member is a new join', () => {
  const offerOf = (w: Who) => ({ replace: [{ old_did: w.maria, new_did: w.newMaria, name: 'Maria', user_id: 'u-maria', anchored: true }] });

  it('refuses before the code matched; then replaces the old DID by the new one with one touch', async () => {
    const r = await rig({ admin: true, anchor: 'ok', offers: offerOf });
    await expect(r.c.replaceMember(TEAM, 'u-maria', r.people.maria)).rejects.toMatchObject({ code: 'not_compared' });
    expect(r.touches).toBe(0);
    const dk = await deviceKeys();
    // a wrong code counts; the right one (of the NEW DID the Authority Server names) matches
    expect(await r.c.replaceCheck(TEAM, 'u-maria', r.people.maria, '0000')).toMatchObject({ match: false, triesLeft: 2 });
    expect(await r.c.replaceCheck(TEAM, 'u-maria', r.people.maria, await dk.identityCode(r.people.newMaria))).toEqual({ match: true });
    expect((await r.c.replaceMember(TEAM, 'u-maria', r.people.maria)).version).toBe(4);
    const post = r.posts.filter(p => p.method === 'POST').pop()!;
    expect(post.path).toBe(`/api/teams/${TEAM}/members/replace`);
    const dids = post.body.list.members.map((m: { did: string }) => m.did);
    expect(dids).toContain(r.people.newMaria);
    expect(dids).not.toContain(r.people.maria);
    expect(post.body.list.members.find((m: { did: string }) => m.did === r.people.newMaria).name).toBe('Maria');
    expect(r.touches).toBe(1);
  });

  it('the comparison is for ONE old identity: a different old DID is refused and the match does not carry over', async () => {
    const r = await rig({ admin: true, anchor: 'ok', offers: offerOf });
    const dk = await deviceKeys();
    await r.c.replaceCheck(TEAM, 'u-maria', r.people.maria, await dk.identityCode(r.people.newMaria));
    await expect(r.c.replaceMember(TEAM, 'u-maria', r.people.jonas)).rejects.toMatchObject({ code: 'replacement_changed' });
    await expect(r.c.replaceCheck(TEAM, 'u-maria', r.people.jonas, '1')).rejects.toMatchObject({ code: 'no_replacement' });
    expect(r.touches).toBe(0);
  });

  it('a person whose new anchor is missing or does not verify is not confirmed; no touch is spent', async () => {
    for (const anchor of ['none', 'invalid'] as const) {
      const r = await rig({ admin: true, anchor, offers: offerOf });
      const dk = await deviceKeys();
      await r.c.replaceCheck(TEAM, 'u-maria', r.people.maria, await dk.identityCode(r.people.newMaria));
      await expect(r.c.replaceMember(TEAM, 'u-maria', r.people.maria)).rejects.toMatchObject({ code: 'anchor_required' });
      expect(r.touches).toBe(0);
    }
  });

  it('three wrong codes close this person\'s check; a person with no new identity yet cannot be checked', async () => {
    const r = await rig({ admin: true, anchor: 'ok', offers: offerOf });
    await r.c.replaceCheck(TEAM, 'u-maria', r.people.maria, '1'); await r.c.replaceCheck(TEAM, 'u-maria', r.people.maria, '2');
    expect(await r.c.replaceCheck(TEAM, 'u-maria', r.people.maria, '3')).toMatchObject({ match: false, triesLeft: 0 });
    await expect(r.c.replaceCheck(TEAM, 'u-maria', r.people.maria, '4')).rejects.toMatchObject({ code: 'tries_used' });
    const n = await rig({ admin: true, offers: w => ({ replace: [{ old_did: w.maria, new_did: null, user_id: 'u-maria' }] }) });
    await expect(n.c.replaceCheck(TEAM, 'u-maria', n.people.maria, '1')).rejects.toMatchObject({ code: 'new_identity_missing' });
  });
});

describe('re-sign', () => {
  it('refused while the signer device is still one of the own devices', async () => {
    const r = await rig({ admin: true, signerActive: true });
    await expect(r.c.resign(TEAM)).rejects.toMatchObject({ code: 'resign_not_needed' });
    expect(r.touches).toBe(0);
  });
  it('posts the same members again, version + 1, once the signer is gone', async () => {
    const r = await rig({ admin: true, signerActive: false });
    expect(await r.c.resign(TEAM)).toEqual({ version: 4 });
    const post = r.posts.find(p => p.method === 'POST')!;
    expect(post.path).toBe(`/api/teams/${TEAM}/members/resign`);
    expect(post.body.list.members).toEqual(r.head.list.members);
    expect(post.body.sigs[0].key_id).toBe(K_ME);
  });
});

describe('repair: the list this computer cannot verify, because the device that signed it is gone', () => {
  const since = 1794000000;
  const toConfirm = (r: Rig, left: string[] = []) => ({ version: 3, hash: r.head.hash, head: r.head.list, members: r.head.list.members.map(m => ({ did: m.did, name: m.name, since })), left: new Set(left) });
  const broken = (o: Partial<Parameters<typeof rig>[0]> = {}) => rig({ admin: true, signerActive: false, withHead: false, repair: r => toConfirm(r), ...o });
  const shown = async (r: Rig) => { const v = await r.c.status(TEAM); if (v.role !== 'repair') throw new Error(`role ${v.role}`); return { version: v.version, hash: v.hash, off: v.off.map(x => x.did) }; };

  it('shows every name with its date, this person first; the code is needed; nothing is signed by looking', async () => {
    const r = await broken();
    const v = await r.c.status(TEAM);
    expect(v).toMatchObject({ role: 'repair', version: 3, hash: r.head.hash, codeNeeded: true, compared: false, triesLeft: 3, off: [] });
    expect(v.role === 'repair' && v.members.map(m => [m.name, m.you, m.since])[0]).toEqual(['Me', true, since]);
    expect(v.role === 'repair' && v.members.map(m => m.name).sort()).toEqual(['Jonas', 'Maria', 'Me', 'Other']);
    expect(r.touches).toBe(0);
  });
  it('without the matching code nothing is signed; the code of ANOTHER list does not match; three wrong codes close it', async () => {
    const r = await broken();
    const s = await shown(r);
    await expect(r.c.repairSign(TEAM, s)).rejects.toMatchObject({ code: 'list_code_needed' });
    const other = await teamListCode(TEAM, 'sha256:' + 'd'.repeat(64));
    expect(await r.c.repairCheck(TEAM, s, other)).toEqual({ match: false, triesLeft: 2 });
    await r.c.repairCheck(TEAM, s, '1'); await r.c.repairCheck(TEAM, s, '');
    await expect(r.c.repairCheck(TEAM, s, await teamListCode(TEAM, r.head.hash))).rejects.toMatchObject({ code: 'tries_used' });
    await expect(r.c.repairSign(TEAM, s)).rejects.toMatchObject({ code: 'list_code_needed' });
    expect(r.touches).toBe(0);
    expect(r.posts.filter(p => p.method === 'POST')).toEqual([]);
  });
  it('the tries count for the team: another list or other people taken off gives no new ones', async () => {
    let gone = false;
    const r = await broken({ repair: x => toConfirm(x, gone ? [x.people.jonas] : []) });
    for (let i = 0; i < 2; i++) await r.c.repairCheck(TEAM, await shown(r), '1');
    gone = true;
    expect(await r.c.status(TEAM)).toMatchObject({ role: 'repair', triesLeft: 1 });
    await r.c.repairCheck(TEAM, await shown(r), '1');
    await expect(r.c.repairCheck(TEAM, await shown(r), await teamListCode(TEAM, r.head.hash))).rejects.toMatchObject({ code: 'tries_used' });
  });
  it('with the right code: the same members, version + 1 on exactly the hash shown, one touch', async () => {
    const r = await broken();
    const s = await shown(r);
    expect(await r.c.repairCheck(TEAM, s, await teamListCode(TEAM, r.head.hash))).toEqual({ match: true });
    expect(await r.c.repairSign(TEAM, s)).toEqual({ version: 4 });
    const post = r.posts.find(p => p.method === 'POST')!;
    expect(post.path).toBe(`/api/teams/${TEAM}/members/resign`);
    expect([post.body.list.prev, post.body.list.version, post.body.list.key_id]).toEqual([r.head.hash, 4, K_ME]);
    expect(post.body.list.members).toEqual(r.head.list.members);
    expect([r.touches, r.verified]).toEqual([1, 1]);
  });
  it('people who left (the server\'s word, or their own signed leave) are named and taken off in the same step; this person and strangers never', async () => {
    const r = await broken({ offers: w => ({ remove: [{ did: w.maria, reason: 'removed' }, { did: w.own, reason: 'left' }, { did: w.other, reason: 'left' }, { did: w.newMaria, reason: 'left' }] }), repair: x => toConfirm(x, [x.people.jonas]) });
    const v = await r.c.status(TEAM);
    expect(v.role === 'repair' && v.off.map(o => [o.name, o.reason]).sort()).toEqual([['Jonas', 'left'], ['Maria', 'removed'], ['Other', 'left']]);
    expect(v.role === 'repair' && v.codeNeeded, 'alone on the list: nobody is there to read a code').toBe(false);
    expect(await r.c.repairSign(TEAM, await shown(r))).toEqual({ version: 4 });
    const post = r.posts.find(p => p.method === 'POST')!;
    expect(post.path).toBe(`/api/teams/${TEAM}/members/remove`);
    expect(post.body.list.members.map((m: { did: string }) => m.did)).toEqual([r.people.own]);
  });
  it('another list, or other people taken off, between looking and signing: refused, also after the code matched', async () => {
    let hash: string | null = null; let gone = false;
    const r = await broken({ repair: x => ({ ...toConfirm(x, gone ? [x.people.jonas] : []), ...(hash ? { hash } : {}) }) });
    const s = await shown(r);
    await r.c.repairCheck(TEAM, s, await teamListCode(TEAM, r.head.hash));
    gone = true;
    await expect(r.c.repairSign(TEAM, s)).rejects.toMatchObject({ code: 'list_changed' });
    await expect(r.c.repairSign(TEAM, await shown(r)), 'the match was for the list as it was shown').rejects.toMatchObject({ code: 'list_code_needed' });
    gone = false; hash = 'sha256:' + 'e'.repeat(64);
    await expect(r.c.repairSign(TEAM, s)).rejects.toMatchObject({ code: 'list_changed' });
    for (const bad of [null, {}, { version: 3, hash: r.head.hash }, { version: '3', hash: r.head.hash, off: [] }]) await expect(r.c.repairSign(TEAM, bad)).rejects.toMatchObject({ code: 'bad_request' });
    expect(r.touches).toBe(0);
  });
  it('a list this gateway verifies is never repaired, and a member never gets the repair', async () => {
    const ok = await rig({ admin: true, signerActive: false, repair: r => toConfirm(r) });
    expect((await ok.c.status(TEAM)).role).toBe('admin');
    await expect(ok.c.repairSign(TEAM, { version: 3, hash: ok.head.hash, off: [] })).rejects.toMatchObject({ code: 'resign_not_needed' });
    const m = await rig({ admin: false, withHead: false, repair: r => toConfirm(r) });
    expect((await m.c.status(TEAM)).role).toBe('member');
    await expect(m.c.repairSign(TEAM, { version: 3, hash: m.head.hash, off: [] })).rejects.toMatchObject({ code: 'not_admin' });
  });
  it('an admin whose list cannot be repaired is not told that the team has a new admin (that would be themselves)', async () => {
    const r = await broken({ repair: () => null, offers: w => ({ admin_did: w.own }) });
    expect(await r.c.status(TEAM)).toMatchObject({ role: 'member', adminChanged: false, listCode: null });
  });
  it('the code of the verified list shows for the admin and for a member, the same one', async () => {
    const a = await rig({ admin: true }); const m = await rig({ admin: false });
    expect(await a.c.status(TEAM)).toMatchObject({ listCode: await teamListCode(TEAM, a.head.hash) });
    expect(await m.c.status(TEAM)).toMatchObject({ role: 'member', listCode: await teamListCode(TEAM, m.head.hash) });
  });
});

describe('hand-over: the old admin signs last, and only what she expected', () => {
  it('the old admin names a member of the verified list and her own device; nothing is signed', async () => {
    const r = await rig({ admin: true });
    await r.c.handoverOffer(TEAM, r.people.maria);
    const post = r.posts.find(p => p.method === 'POST')!;
    expect(post.path).toBe(`/api/teams/${TEAM}/handover`);
    expect(post.body).toMatchObject({ new_admin_did: r.people.maria, handover: { key_id: K_ME, chain_seq: 5 } });
    expect(r.touches).toBe(0);
    await expect(r.c.handoverOffer(TEAM, r.people.own)).rejects.toMatchObject({ code: 'not_a_member' });
  });
  it('P1: a new admin with fewer than two devices that can sign cannot take the team over (second_device_needed); nothing is signed', async () => {
    const r = await rig({ admin: false, oneDevice: true, signerActive: false, handover: () => ({ you: 'new_admin', handover: { key_id: K_OLD, chain_seq: 9, chain_head: 'sha256:' + 'd'.repeat(64) }, list: null, sigs: null }) });
    await expect(r.c.handoverBuild(TEAM)).rejects.toMatchObject({ code: 'second_device_needed', status: 409 });
    expect(r.touches).toBe(0);
    expect(r.posts.some(p => p.method === 'POST')).toBe(false);
  });
  it('the new admin builds the list on the device the old admin named and signs it', async () => {
    const r = await rig({ admin: false, handover: () => ({ you: 'new_admin', handover: { key_id: K_OLD, chain_seq: 9, chain_head: 'sha256:' + 'd'.repeat(64) }, list: null, sigs: null }) });
    expect(await r.c.handoverBuild(TEAM)).toEqual({ version: 4 });
    const post = r.posts.find(p => p.method === 'POST')!;
    expect(post.path).toBe(`/api/teams/${TEAM}/handover/list`);
    expect(post.body.list).toMatchObject({ admin_did: r.people.own, version: 4, prev: r.head.hash, handover: { admin_did: r.head.list.admin_did, key_id: K_OLD, chain_seq: 9 } });
    expect(post.body.list.members).toEqual(r.head.list.members);
  });
  const listFor = (dk: Awaited<ReturnType<typeof deviceKeys>>, head: { list: MemberList; hash: string }, admin: string, own: string) =>
    dk.buildMemberList({ ...head.list, version: head.list.version + 1, prev: head.hash, admin_did: admin, members: head.list.members, handover: { admin_did: own, key_id: K_ME, chain_seq: 5, chain_head: 'sha256:' + 'c'.repeat(64) }, key_id: K_B, nonce: Buffer.alloc(16, 'n').toString('base64url') } as never);

  it('the old admin signs only for the person she chose at step 1, and only if she chose at all; no touch is spent otherwise', async () => {
    const dk = await deviceKeys();
    const r = await rig({ admin: true, handover: (head, w) => ({ you: 'old_admin', handover: {}, sigs: [{ key_id: K_B, sig: 's', check: {} }], list: listFor(dk, head, w.maria, w.own) }) });
    await expect(r.c.handoverSign(TEAM)).rejects.toMatchObject({ code: 'handover_not_chosen' });
    await r.c.handoverOffer(TEAM, r.people.jonas);       // she chose Jonas; the Authority Server serves a list for Maria
    await expect(r.c.handoverSign(TEAM)).rejects.toMatchObject({ code: 'handover_mismatch' });
    expect(r.touches).toBe(0);
  });

  it('the new admin\'s signature is verified BEFORE her touch: a signature that does not verify spends no touch', async () => {
    const dk = await deviceKeys();
    const r = await rig({ admin: true, handover: (head, w) => ({ you: 'old_admin', handover: {}, sigs: [{ key_id: K_B, sig: 's', check: {} }], list: listFor(dk, head, w.maria, w.own) }) });
    await r.c.handoverOffer(TEAM, r.people.maria);
    await expect(r.c.handoverSign(TEAM)).rejects.toMatchObject({ code: 'handover_invalid' });
    expect(r.touches).toBe(0);
  });

  it('a choice older than 7 days is not honoured', async () => {
    const dk = await deviceKeys();
    const r = await rig({ admin: true, handover: (head, w) => ({ you: 'old_admin', handover: {}, sigs: [{ key_id: K_B, sig: 's', check: {} }], list: listFor(dk, head, w.maria, w.own) }) });
    await r.c.handoverOffer(TEAM, r.people.maria);
    (r.c as any).now = () => 1794000100 + 7 * 24 * 60 * 60 + 1;
    await expect(r.c.handoverSign(TEAM)).rejects.toMatchObject({ code: 'handover_not_chosen' });
  });

  it('a list that changes the members or does not name her device is refused and no touch is spent', async () => {
    const dk = await deviceKeys();
    const r = await rig({
      admin: true,
      handover: (head, w) => ({
        you: 'old_admin', handover: {}, sigs: [{ key_id: K_B, sig: 's', check: {} }],
        list: dk.buildMemberList({ ...head.list, version: 4, prev: head.hash, admin_did: w.maria, members: head.list.members.slice(0, 2), handover: { admin_did: w.own, key_id: K_ME, chain_seq: 5, chain_head: 'sha256:' + 'c'.repeat(64) }, key_id: K_B, nonce: Buffer.alloc(16, 'n').toString('base64url') } as never),
      }),
    });
    await expect(r.c.handoverSign(TEAM)).rejects.toMatchObject({ code: expect.stringMatching(/handover_not_chosen|handover_mismatch|list_invalid/) });
    expect(r.touches).toBe(0);
  });
});

describe('a computer without Touch ID: every signing step passes on the unlock password typed for it', () => {
  it('remove, re-sign and hand-over build hand the password to the check signer, and only for that one signature', async () => {
    const pw = { password: 'typed for this step' };
    const r = await rig({ admin: true });
    await r.c.removeMember(TEAM, r.head.list.members.find(m => m.name === 'Maria')!.did, pw);
    const g = await rig({ admin: true, signerActive: false });
    await g.c.resign(TEAM, pw);
    const n = await rig({ admin: false, handover: () => ({ you: 'new_admin', handover: { key_id: K_OLD, chain_seq: 9, chain_head: 'sha256:' + 'd'.repeat(64) }, list: null, sigs: null }) });
    await n.c.handoverBuild(TEAM, pw);
    expect([...r.auths, ...g.auths, ...n.auths]).toEqual([pw, pw, pw]);
    // nothing of it goes to the Authority Server
    for (const p of [...r.posts, ...g.posts, ...n.posts]) expect(JSON.stringify(p.body ?? null)).not.toContain(pw.password);
    // and without it, nothing is passed (the signer then refuses a password check key)
    const z = await rig({ admin: true });
    await z.c.removeMember(TEAM, z.head.list.members.find(m => m.name === 'Maria')!.did);
    expect(z.auths).toEqual([undefined]);
  });

  it('the routes read `password` from the page request\'s body and hand it on', async () => {
    const express = (await import('express')).default;
    const { createTeamChangesRouter } = await import('../routes/team-changes');
    const { createTeamJoinRouter } = await import('../routes/team-join');
    const seen: unknown[] = [];
    const c = new Proxy({}, { get: (_t, k) => k === 'active' ? () => true : (...a: unknown[]) => { seen.push([k, a[a.length - 1]]); return Promise.resolve({ version: 1, stored: true }); } });
    const app = express();
    app.use('/tc', express.json(), createTeamChangesRouter(c as never));
    app.use('/tj', express.json(), createTeamJoinRouter(c as never));
    const srv = await new Promise<import('node:http').Server>(res => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
    const port = (srv.address() as { port: number }).port;
    const post = (p: string, body: unknown) => fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      for (const p of ['/tc/t1/remove', '/tc/t1/replace/u1', '/tc/t1/resign', '/tc/t1/handover/build', '/tc/t1/handover/sign', '/tj/member/t1/anchor', '/tj/admin/t1/u1/add']) {
        expect((await post(p, { did: 'x', oldDid: 'y', password: 'pw-123' })).status, p).toBe(200);
      }
    } finally { srv.close(); }
    expect(seen.map(x => (x as unknown[])[1])).toEqual(Array(7).fill({ password: 'pw-123' }));
  });
});
