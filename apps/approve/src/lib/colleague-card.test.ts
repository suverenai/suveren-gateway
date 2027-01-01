/**
 * Team approval, slice S3: a COLLEAGUE's request on this phone. Every refusal has a test; the allowed paths run the real decision.
 * Real keys, signatures and hap-core verification throughout (colleague-world.ts); only the network is fake.
 * The version-1 member list in these worlds is a TEST FIXTURE made with hap-core directly (slice S1 makes it by button in production).
 */
import { describe, it, expect } from 'vitest';
import { b64uEncode, buildLeave, objectHash, randomBytes, signedBytes } from '@hap/core/device-keys';
import { checkCard, type CardReason } from './card-checks';
import { colleagueWorld, TEAM_ID, type ColleagueWorld, type ColleagueOptions } from './colleague-world';
import { PROPOSAL_ID } from './card-world';
import { BLOCKED_REASONS, blockedText } from '../texts';

const check = (w: ColleagueWorld) => checkCard(w.rt.checks, w.as.byId.get(PROPOSAL_ID) as never);
const reason = async (w: ColleagueWorld): Promise<CardReason | 'ok'> => { const c = await check(w); return c.ok ? 'ok' : c.reason; };
const world = (o?: ColleagueOptions) => colleagueWorld(o);
const team = (w: ColleagueWorld) => w.as.teams.get(TEAM_ID)!;
const list = (w: ColleagueWorld, v: number) => team(w).lists.find((l) => (l as { list: { version: number } }).list.version === v) as { list: Record<string, unknown>; sigs: Array<Record<string, unknown>> };

describe('a colleague\'s request is offered once the phone has verified the owner, the grant and the team', () => {
  it.each([['owner', 'the owner is the team\'s admin'], ['third', 'a third person is the admin'], ['me', 'this person is the admin']] as const)(
    'passes when %s signs the list (%s), shows the owner\'s name from the list, and decides over the approver route', async (admin, _why) => {
      const w = await world({ admin });
      const c = await check(w);
      expect(c.ok, c.ok ? '' : c.reason).toBe(true);
      if (!c.ok) return;
      expect(c.ready.route).toEqual({ kind: 'approver' });
      expect(c.ready.colleague).toEqual({ name: w.names.owner, firstCheck: true });
      // the real signed decision, counted by the (fake) server as the real one counts a gateway-page decision
      const done = await w.rt.decider.decide(w.as.byId.get(PROPOSAL_ID) as never, c.ready, 'approve');
      // the stamp's line (approved by the owner, 2026-12-29): the owner's name from the signed member list, never a ticket id
      // and its own "not known" line (text round addendum 2, D3, approved 2026-12-30)
      expect(done).toEqual({ line: "Ben Owner's gateway runs it now", unknownLine: "No answer yet. Ben Owner's gateway will run it once it gets the ticket; nothing more is needed from you.", ticketLine: "Ben Owner's gateway got the ticket." });
      expect(w.as.decisions).toHaveLength(1);
      expect(w.as.decisions[0].route).toBe('approve');
      expect(w.as.decisions[0].decision.approver_did).toBe(w.me.did);
    });

  it('a colleague\'s request can be rejected with the same signed decision', async () => {
    const w = await world();
    const c = await check(w);
    if (!c.ok) throw new Error(c.reason);
    await w.rt.decider.decide(w.as.byId.get(PROPOSAL_ID) as never, c.ready, 'reject');
    expect(w.as.decisions[0].route).toBe('reject');
  });

  it('the pins move forward: the list version and the owner\'s chain head are remembered', async () => {
    const w = await world();
    expect(await reason(w)).toBe('ok');
    expect((await w.rt.accounts.teamPin(TEAM_ID))?.version).toBe(2);
    expect((await w.rt.accounts.teamPin(TEAM_ID))?.anchor?.version).toBe(1);
    expect(await w.rt.accounts.chainPin(w.owner.did)).toEqual(w.owner.chain.head);
  });
});

describe('refusals: whose request it is and whether this person may decide it', () => {
  it('a mandate that does not name this person as an approver is not theirs to decide', async () => {
    const w = await world({ approvers: ['did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK'] });
    expect(await reason(w)).toBe('not_an_approver');
  });

  it('a request that waits for the person\'s own queue, not for them as approver, is not decided on a colleague\'s mandate', async () => {
    const w = await world({ pendingApprovers: [], pendingDomains: ['owner'] });
    expect(await reason(w)).toBe('not_an_approver');
  });

  it('a request that waits for someone else as approver is not this person\'s to decide', async () => {
    const w = await world({ pendingApprovers: ['user-other'], pendingDomains: ['user-other'] });
    expect(await reason(w)).toBe('not_an_approver');
  });
});

describe('refusals: the owner\'s device chain', () => {
  it('a chain the server does not have is "could not look up", nothing is offered', async () => {
    const w = await world();
    w.as.chainsOf.delete(w.owner.did);
    expect(await reason(w)).toBe('owner_chain_unavailable');
  });

  it('a chain with a forged entry does not verify', async () => {
    const w = await world();
    const entries = JSON.parse(JSON.stringify(w.owner.as.entries));
    entries[0].sigs[0].sig = b64uEncode(randomBytes(64));
    w.as.chainsOf.set(w.owner.did, entries);
    expect(await reason(w)).toBe('owner_chain_invalid');
  });

  it('a chain that differs from the head this phone pinned is a fork: an alarm, not an update', async () => {
    const w = await world();
    await w.rt.accounts.noteChainPin(w.owner.did, { seq: w.owner.chain.head.seq, hash: 'sha256:' + '1'.repeat(64) });
    expect(await reason(w)).toBe('owner_chain_changed');
  });

  it('a chain shorter than the one pinned is a rollback', async () => {
    const w = await world();
    await w.rt.accounts.noteChainPin(w.owner.did, { seq: w.owner.chain.head.seq + 3, hash: 'sha256:' + '2'.repeat(64) });
    expect(await reason(w)).toBe('owner_chain_changed');
  });
});

describe('refusals: the owner\'s grant of this mandate (against the owner\'s chain, not this person\'s)', () => {
  it('a colleague\'s mandate with no grant is not offered, and the sentence names the colleague, not this person (recheck R5 F5)', async () => {
    expect(await reason(await world({ noGrant: true }))).toBe('colleague_mandate_not_granted');
    const { blockedText } = await import('../texts');
    expect(blockedText('colleague_mandate_not_granted')).not.toMatch(/\bYou did not confirm\b/);
    expect(blockedText('colleague_mandate_not_granted')).not.toBe(blockedText('reads_failed'));
  });

  it('a grant signed by another person (not the owner) does not count', async () => {
    const w = await world();
    // the stranger's grant of the same mandate: this person's own device signs it, which is not the owner's chain
    const { signGrant } = await import('./card-world');
    w.as.grants.set(w.payload.mandate_id, [await signGrant(w.rt, w.payload as never, { chainDids: [w.me.did], groupId: TEAM_ID })]);
    expect(await reason(w)).toBe('colleague_mandate_not_granted');
  });

  it('a revoke by the owner ends it', async () => {
    const w = await world();
    const { signGrant } = await import('./card-world');
    w.as.grants.set(w.payload.mandate_id, [
      ...(w.as.grants.get(w.payload.mandate_id) ?? []),
      await signGrant(w.owner.rt, w.payload as never, { chainDids: [w.me.did], groupId: TEAM_ID, revoke: true }, 2),
    ]);
    expect(await reason(w)).toBe('mandate_ended');
  });
});

describe('refusals: the team\'s signed member list', () => {
  it('no list at all (the admin never started one): the team is unavailable', async () => {
    const w = await world();
    w.as.teams.delete(TEAM_ID);
    expect(await reason(w)).toBe('team_unavailable');
  });

  it('a server that shows this person only the requester view (not an active member) gives no list', async () => {
    const w = await world();
    team(w).role = 'requester';
    expect(await reason(w)).toBe('team_unavailable');
  });

  it('the team named in the owner\'s grant is not the one the server knows: unavailable', async () => {
    expect(await reason(await world({ grantGroupId: 'some-other-team' }))).toBe('team_unavailable');
  });

  it('a member who never signed their own anchor for this admin cannot check the team', async () => {
    expect(await reason(await world({ anchor: false }))).toBe('team_anchor_missing');
  });

  it('this person is not on the list: only version 1 (the admin alone) exists', async () => {
    expect(await reason(await world({ v2: false }))).toBe('you_not_in_team');
  });

  it('this person is not on the newest list (the admin signed a version without them)', async () => {
    expect(await reason(await world({ leave: { me: true } }))).toBe('you_not_in_team');
  });

  it('the owner is not on the list', async () => {
    expect(await reason(await world({ admin: 'third', leave: { owner: true } }))).toBe('owner_not_in_team');
  });

  it('a list whose signature was forged does not verify', async () => {
    const w = await world();
    list(w, 1).sigs[0].sig = b64uEncode(randomBytes(64));
    expect(await reason(w)).toBe('team_list_invalid');
  });

  it('a newer version that does not verify is not honoured: the server\'s newer list is refused while it stands (admin\'s own walk)', async () => {
    const w = await world({ admin: 'me' });
    list(w, 2).sigs[0].sig = b64uEncode(randomBytes(64));
    expect(await reason(w)).toBe('team_list_changed');
  });

  it('a member: a forged newer version is a newer list the server served that does not verify: "changed", not "not on the list"', async () => {
    const w = await world();
    list(w, 2).sigs[0].sig = b64uEncode(randomBytes(64));
    expect(await reason(w)).toBe('team_list_changed');
  });

  it('a list another admin signed for the same team, not the one this person trusts, is not followed', async () => {
    const w = await world({ admin: 'third' });
    // the server swaps in lists of the OWNER as admin: this person's anchor names the third person
    const other = await world({ admin: 'owner' });
    team(w).lists = team(other).lists;
    team(w).adminDid = w.owner.did;
    // the pin-less member path trusts the admin its OWN anchor names (the third person): the owner's lists have no start for it
    expect(await reason(w)).toBe('team_unavailable');
  });

  it('a list older than the one this phone pinned is a rollback', async () => {
    const w = await world();
    expect(await reason(w)).toBe('ok');
    team(w).lists = [team(w).lists[0]];
    // version 1 alone: this person is not on it, and the pin (version 2) is above it
    expect(await reason(w)).toBe('team_list_changed');
  });

  it('a list at the pinned version with another hash is a fork', async () => {
    const w = await world();
    await w.rt.accounts.noteTeamPin(TEAM_ID, { version: 2, hash: 'sha256:' + '4'.repeat(64), admin_did: w.owner.did });
    expect(await reason(w)).toBe('team_list_changed');
  });

  it('a colleague who left (their own signed leave) is no longer on the list', async () => {
    const w = await world({ admin: 'third' });
    const leave = buildLeave({
      member_did: w.owner.did, team_id: TEAM_ID, list_version: 2, key_id: w.owner.keyId,
      chain_seq: w.owner.chain.head.seq, chain_head: w.owner.chain.head.hash, created_at: w.as.now(), nonce: b64uEncode(randomBytes(16)),
    });
    const s = await w.owner.sign(leave, false);
    team(w).leaves = [{ hash: await objectHash(leave), member_did: w.owner.did, list_version: 2, leave, sig: s.sig }];
    expect(await reason(w)).toBe('owner_not_in_team');
  });

  it('this person\'s own leave takes them off the list for this phone too', async () => {
    const w = await world();
    const leave = buildLeave({
      member_did: w.me.did, team_id: TEAM_ID, list_version: 2, key_id: w.me.keyId,
      chain_seq: w.me.chain.head.seq, chain_head: w.me.chain.head.hash, created_at: w.as.now(), nonce: b64uEncode(randomBytes(16)),
    });
    const s = await w.me.sign(leave, false);
    team(w).leaves = [{ hash: await objectHash(leave), member_did: w.me.did, list_version: 2, leave, sig: s.sig }];
    expect(await reason(w)).toBe('you_not_in_team');
  });

  it('as the admin: a list with the admin\'s own signature missing does not verify', async () => {
    const w = await world({ admin: 'me' });
    list(w, 1).sigs[0].sig = b64uEncode(randomBytes(64));
    expect(await reason(w)).toBe('team_list_invalid');
  });

  it('as the admin: the owner is not on the list', async () => {
    expect(await reason(await world({ admin: 'me', leave: { owner: true } }))).toBe('owner_not_in_team');
  });

  it('as the admin: a list another person signed (a hand-over this phone does not follow) is refused', async () => {
    const w = await world({ admin: 'me' });
    const other = await world({ admin: 'owner' });
    team(w).lists = [...team(w).lists.slice(0, 1), team(other).lists[1]];
    expect(await reason(w)).toBe('team_list_changed');
  });
});

function leaveOf(w: ColleagueWorld, who: 'owner' | 'me', version: number) {
  const p = who === 'owner' ? w.owner : w.me;
  const leave = buildLeave({
    member_did: p.did, team_id: TEAM_ID, list_version: version, key_id: p.keyId,
    chain_seq: p.chain.head.seq, chain_head: p.chain.head.hash, created_at: w.as.now(), nonce: b64uEncode(randomBytes(16)),
  });
  return p.sign(leave, false).then(async (s) => ({ hash: await objectHash(leave), member_did: p.did, list_version: version, leave, sig: s.sig }));
}

describe('a leave below the pin is never lost (S3 review, finding 1)', () => {
  it.each([['third', 'owner', 'owner_not_in_team'], ['third', 'me', 'you_not_in_team'], ['me', 'owner', 'owner_not_in_team']] as const)(
    'admin %s: %s leaves at version 2, the admin adds someone at 3, the phone is pinned at 3: still refused', async (admin, who, expected) => {
      const w = await world({ admin, v3: true });
      expect(await reason(w)).toBe('ok');
      expect((await w.rt.accounts.teamPin(TEAM_ID))?.version).toBe(3);
      team(w).leaves = [await leaveOf(w, who, 2)];
      expect(await reason(w)).toBe(expected);
    });

  it('the server\'s window of leaves is cut at the read version, as the real route cuts it: the phone reads from version 1 and still sees the leave', async () => {
    const w = await world({ admin: 'third', v3: true });
    expect(await reason(w)).toBe('ok');
    team(w).leaves = [await leaveOf(w, 'owner', 2)];
    w.as.calls.length = 0;
    await reason(w);
    const reads = w.as.calls.filter((c) => c.path.includes('/trust?')).map((c) => c.path);
    expect(reads.some((p) => /from=1(&|$)/.test(p))).toBe(true);
    expect(reads.every((p) => !/from=([2-9]|\d\d)(&|$)/.test(p) || p.includes('from=2147483647'))).toBe(true);
  });
});

// 260 lists are each signed with a check: a slow CI runner needs more than vitest's 5 s.
describe('a team with more than 256 list versions (all windows are read)', { timeout: 120_000 }, () => {
  it('260 versions: the phone pages through both windows, accepts the head, and pins it', async () => {
    const w = await world({ admin: 'third', versions: 260 });
    expect(team(w).lists).toHaveLength(260);
    expect(await reason(w)).toBe('ok');
    expect((await w.rt.accounts.teamPin(TEAM_ID))?.version).toBe(260);
    expect(w.as.calls.filter((c) => c.path.includes('/trust?from=')).some((c) => c.path.includes('from=257'))).toBe(true);
    // pinned at 260, checked again: still ok (the pin is applied to the final head only)
    expect(await reason(w)).toBe('ok');
  });

  it('260 versions: a leave at version 2 (first window) is found and applies at the head in the second window', async () => {
    const w = await world({ admin: 'third', versions: 260 });
    expect(await reason(w)).toBe('ok');
    team(w).leaves = [await leaveOf(w, 'owner', 2)];
    expect(await reason(w)).toBe('owner_not_in_team');
  });

  it('260 versions: a head below the pin is still a rollback; a list withheld in the second window is not an accepted older head', async () => {
    const w = await world({ admin: 'third', versions: 260 });
    expect(await reason(w)).toBe('ok');
    team(w).lists = team(w).lists.slice(0, 258);
    expect(await reason(w)).toBe('team_list_changed');
  });

  it('260 versions: a forged signature on the last list is not honoured', async () => {
    const w = await world({ admin: 'third', versions: 260 });
    list(w, 260).sigs[0].sig = b64uEncode(randomBytes(64));
    expect(await reason(w)).toBe('team_list_changed');
  });
});

describe('many other leavers (the shared walk\'s budget)', { timeout: 120_000 }, () => {
  it('260 other members left (their leaves cannot be confirmed here), then the owner\'s leave comes last: the owner is still refused', async () => {
    const w = await world({ admin: 'third', others: 260 });
    expect(w.crowdDids).toHaveLength(260);
    const junk = w.crowdDids.map((did) => ({ hash: 'x', member_did: did, list_version: 2, leave: { typ: 'not-a-leave', did }, sig: 'AAAA' }));
    team(w).leaves = [...junk, await leaveOf(w, 'owner', 2)];
    expect(await reason(w)).toBe('owner_not_in_team');
  });

  it('...and this person\'s own leave after 260 others', async () => {
    const w = await world({ admin: 'third', others: 260 });
    const junk = w.crowdDids.map((did) => ({ hash: 'x', member_did: did, list_version: 2, leave: { typ: 'not-a-leave', did }, sig: 'AAAA' }));
    team(w).leaves = [...junk, await leaveOf(w, 'me', 2)];
    expect(await reason(w)).toBe('you_not_in_team');
  });
});

describe('a hand-over of the admin role', () => {
  it('a leave BEFORE the hand-over still applies: the owner leaves at v2, the hand-over at v3 copies the owner, a phone anchored to the new admin refuses', async () => {
    const w = await world({ admin: 'third', handover: { to: 'extra', anchor: 'new' } });
    expect(await reason(w)).toBe('ok');
    team(w).leaves = [await leaveOf(w, 'owner', 2)];
    expect(await reason(w)).toBe('owner_not_in_team');
  });

  it('...and with the leave at the hand-over version itself, and this person\'s own leave before it', async () => {
    const w = await world({ admin: 'third', handover: { to: 'extra', anchor: 'new' } });
    team(w).leaves = [await leaveOf(w, 'me', 2)];
    expect(await reason(w)).toBe('you_not_in_team');
  });

  it('a leave of someone who was removed before the hand-over, and is not listed after it, changes nothing', async () => {
    const w = await world({ admin: 'third', handover: { to: 'extra', anchor: 'new' } });
    const gone = await leaveOf(w, 'owner', 1);
    team(w).leaves = [gone];
    // version 1 (the admin alone) never listed the owner: the leave names a version the owner was not in, so it does not apply
    expect(await reason(w)).toBe('ok');
  });

  it('a phone anchored to the OLD admin follows the hand-over the old admin co-signed', async () => {
    const w = await world({ admin: 'third', handover: { to: 'extra', anchor: 'old' } });
    const c = await check(w);
    expect(c.ok, c.ok ? '' : c.reason).toBe(true);
    expect((await w.rt.accounts.teamPin(TEAM_ID))?.version).toBe(3);
    team(w).leaves = [await leaveOf(w, 'owner', 2)];
    expect(await reason(w)).toBe('owner_not_in_team');
  });

  it('the new admin\'s own phone (anchored to the old admin as a member) follows the hand-over to itself', async () => {
    const w = await world({ admin: 'third', handover: { to: 'me', anchor: 'old' } });
    const c = await check(w);
    expect(c.ok, c.ok ? '' : c.reason).toBe(true);
    // asked again with a pin that says admin = me: the same path, the same answer
    expect(await reason(w)).toBe('ok');
  });

  it('the OLD admin\'s own phone refuses after the hand-over: they must anchor the new admin themselves', async () => {
    const w = await world({ admin: 'me', handover: { to: 'extra', anchor: 'old' } });
    expect(await reason(w)).toBe('team_anchor_missing');
  });

  it('...and once the old admin has anchored the new admin (their own act, on a computer), their phone checks as a member again', async () => {
    const w = await world({ admin: 'me', handover: { to: 'extra', anchor: 'new' } });
    expect(await reason(w)).toBe('ok');
  });

  it('a hand-over list without the old admin\'s co-signature is refused', async () => {
    const w = await world({ admin: 'third', handover: { to: 'extra', anchor: 'new' } });
    list(w, 3).sigs = [list(w, 3).sigs[0]];
    expect(await reason(w)).toBe('team_list_invalid');
  });
});

describe('the first check of a team and the checks at the tap (S3 review, findings 2 and 5)', () => {
  it('the first check says so; once a pin exists it does not', async () => {
    const w = await world();
    const a = await check(w);
    expect(a.ok && a.ready.colleague?.firstCheck).toBe(true);
    const b = await check(w);
    expect(b.ok && b.ready.colleague?.firstCheck).toBe(false);
  });

  it('the decision stops if the owner or the team the card was shown for differs at the tap', async () => {
    const w = await world();
    const c = await check(w);
    if (!c.ok) throw new Error(c.reason);
    const row = w.as.byId.get(PROPOSAL_ID) as never;
    await expect(w.rt.decider.decide(row, { ...c.ready, ownerDid: 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK' }, 'approve')).rejects.toMatchObject({ code: 'content_changed' });
    await expect(w.rt.decider.decide(row, { ...c.ready, teamId: 'another-team' }, 'approve')).rejects.toMatchObject({ code: 'content_changed' });
    expect(w.as.decisions).toHaveLength(0);
  });
});

describe('the approver route on the person\'s own mandate (S3 review, finding 7)', () => {
  it('a request that waits for this person as approver on THEIR OWN mandate, which does not name them, is refused', async () => {
    const { cardWorld } = await import('./card-world');
    const w = await cardWorld({ pendingApprovers: ['user-1'] });
    const c = await checkCard(w.rt.checks, w.as.byId.get(PROPOSAL_ID) as never);
    expect(c.ok ? 'ok' : c.reason).toBe('not_an_approver');
  });

  it('the one who filed the request is never its approver on the phone', async () => {
    const w = await world();
    (w.as.byId.get(PROPOSAL_ID) as { createdBy?: string }).createdBy = 'user-1';
    expect(await reason(w)).toBe('not_an_approver');
  });
});

describe('the session and the server', () => {
  it('a server that cannot be reached is "could not check", never a pass', async () => {
    const w = await world();
    w.as.down = true;
    expect(await reason(w)).toBe('reads_failed');
  });

  it('a request is checked again at the moment of the decision, and a removal in between stops it', async () => {
    const w = await world();
    const c = await check(w);
    if (!c.ok) throw new Error(c.reason);
    // between the card and the tap the admin signed a list without this person
    const second = await world({ leave: { me: true } });
    team(w).lists = team(second).lists;
    team(w).adminDid = second.owner.did;
    await expect(w.rt.decider.decide(w.as.byId.get(PROPOSAL_ID) as never, c.ready, 'approve')).rejects.toThrow();
    expect(w.as.decisions).toHaveLength(0);
  });
});

describe('the words', () => {
  it('every new reason has a sentence of its own, and the old "use your computer" text for owner_not_you is gone', () => {
    for (const r of ['not_an_approver', 'owner_chain_unavailable', 'owner_chain_invalid', 'owner_chain_changed', 'team_unavailable', 'team_list_invalid', 'team_list_changed', 'team_anchor_missing', 'you_not_in_team', 'owner_not_in_team']) {
      expect(BLOCKED_REASONS, r).toContain(r);
      expect(blockedText(r), r).not.toBe(blockedText('reads_failed'));
    }
    expect(BLOCKED_REASONS).not.toContain('owner_not_you');
  });
});
