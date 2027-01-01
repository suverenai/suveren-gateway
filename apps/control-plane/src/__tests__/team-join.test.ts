/**
 * The join (DEC-73 step 4): the rules the screens rely on, with the Authority Server and the chain stood in by small fakes and
 * REAL hap-core for the identity codes. What is NOT covered here (needs real servers, a real chain and a touch): the anchor and
 * the list actually being signed and verified by the Authority Server; that is `e2e/team-join-codes.spec.ts` in suveren-e2e.
 */
import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import { CodeGate, JoinRefusal, MAX_TRIES, MATCH_TTL_MS, TeamJoin, leaversStillListed } from '../lib/team-join';
import { createTeamJoinRouter } from '../routes/team-join';
import { deviceKeys } from '../lib/device-keys-lazy';
import type { MandateGrants } from '../lib/mandate-grants';
import type { Vault } from '../lib/vault';
import type { DeviceChainStore } from '../lib/device-chain-store';

describe('CodeGate: three tries, one match per person, a match runs out', () => {
  it('a right code matches, spaces and groups do not matter', () => {
    const g = new CodeGate(() => 0);
    expect(g.attempt('k', '4721 8830 1169 2284 0937 1250', '472188301169228409371250')).toEqual({ match: true });
    expect(g.matched('k')).toBe(true);
  });
  it('wrong codes count down and the third wrong one closes the side', () => {
    const g = new CodeGate(() => 0);
    expect(g.attempt('k', '1111', '2222')).toEqual({ match: false, triesLeft: 2 });
    expect(g.attempt('k', '1111', '2222')).toEqual({ match: false, triesLeft: 1 });
    expect(g.attempt('k', '1111', '2222')).toEqual({ match: false, triesLeft: 0 });
    expect(MAX_TRIES).toBe(3);
    // closed: even the right code is refused now
    expect(() => g.attempt('k', '1111', '1111')).toThrowError(JoinRefusal);
    expect(g.matched('k')).toBe(false);
  });
  it('an empty or letters-only entry never matches', () => {
    const g = new CodeGate(() => 0);
    expect(g.attempt('k', '1111', '')).toMatchObject({ match: false });
    expect(g.attempt('k', '', '')).toMatchObject({ match: false });
  });
  it('a match is for that key only (another team or another DID is not matched)', () => {
    const g = new CodeGate(() => 0);
    g.attempt('team1:did1', '1111', '1111');
    expect(g.matched('team1:did2')).toBe(false);
    expect(g.matched('team2:did1')).toBe(false);
  });
  it('a match runs out after 30 minutes', () => {
    let t = 0;
    const g = new CodeGate(() => t);
    g.attempt('k', '1111', '1111');
    t = MATCH_TTL_MS - 1; expect(g.matched('k')).toBe(true);
    t = MATCH_TTL_MS; expect(g.matched('k')).toBe(false);
  });
  it('a right code gives the three tries back; forget starts over', () => {
    const g = new CodeGate(() => 0);
    g.attempt('k', '1111', '9'); g.attempt('k', '1111', '9');
    g.attempt('k', '1111', '1111');
    expect(g.triesLeft('k')).toBe(3);
    g.forget('k');
    expect(g.matched('k')).toBe(false);
  });
});

const ADMIN = 'did:key:z6MkAdminAdminAdminAdminAdminAdminAdmin1111';
const MEMBER = 'did:key:z6MkMemberMemberMemberMemberMemberMember22222';

/** A gateway whose only knowledge is what the Authority Server says (the fake) and its own DID. */
function rig(own: string, as: (method: string, path: string) => { status: number; body: unknown }) {
  const calls: string[] = [];
  const grants = {
    approvalSession: async () => ({ credential: 'Bearer x', stored: { rootDid: own, keyId: 'k1' }, own: { devices: { k1: { key_id: 'k1', removed_seq: null }, k0: { key_id: 'k0', removed_seq: 1 } }, head: { seq: 0, hash: 'h' } } }),
    asCall: async (_s: unknown, method: string, path: string) => { calls.push(`${method} ${path}`); return as(method, path); },
    verifiedChainOf: async () => { throw new Error('not reached in these tests'); },
  } as unknown as MandateGrants;
  const join = new TeamJoin({ vault: {} as Vault, store: { exists: () => true } as unknown as DeviceChainStore, grants, trust: { head: async () => null } });
  return { join, calls };
}

describe('member: nothing is signed before the admin\'s code matched', () => {
  const as = (method: string, path: string) => {
    if (path.endsWith('/trust')) return { status: 200, body: { team_id: 't1', admin_did: ADMIN, head: null } };
    if (path.endsWith('/anchor') && method === 'GET') return { status: 200, body: { anchor: null } };
    return { status: 500, body: {} };
  };
  it('shows only its own code, computed from its own DID, and never the admin\'s', async () => {
    const dk = await deviceKeys();
    const { join } = rig(MEMBER, as);
    const v = await join.memberView('t1');
    expect(v.yourCode).toBe(await dk.identityCode(MEMBER));
    expect(JSON.stringify(v)).not.toContain(await dk.identityCode(ADMIN));
    expect(v).toMatchObject({ triesLeft: 3, compared: false, anchored: false });
  });
  it('the anchor is refused (409 not_compared) before any code matched, and the Authority Server is not asked to store one', async () => {
    const { join, calls } = rig(MEMBER, as);
    await expect(join.memberAnchor('t1')).rejects.toMatchObject({ code: 'not_compared', status: 409 });
    expect(calls.some(c => c.startsWith('POST'))).toBe(false);
  });
  it('a wrong admin code counts down; three close the side; the right one afterwards is still refused', async () => {
    const dk = await deviceKeys();
    const { join } = rig(MEMBER, as);
    expect(await join.memberCheck('t1', '0000 0000 0000 0000 0000 0000')).toEqual({ match: false, triesLeft: 2 });
    expect(await join.memberCheck('t1', '1')).toEqual({ match: false, triesLeft: 1 });
    expect(await join.memberCheck('t1', '2')).toEqual({ match: false, triesLeft: 0 });
    await expect(join.memberCheck('t1', await dk.identityCode(ADMIN))).rejects.toMatchObject({ code: 'tries_used' });
    await expect(join.memberAnchor('t1')).rejects.toMatchObject({ code: 'not_compared' });
  });
  it('the code of the admin matches, and the view then says so', async () => {
    const dk = await deviceKeys();
    const { join } = rig(MEMBER, as);
    expect(await join.memberCheck('t1', await dk.identityCode(ADMIN))).toEqual({ match: true });
    expect((await join.memberView('t1')).compared).toBe(true);
  });
  it('a different admin DID from the Authority Server is a different join: the earlier match does not carry over', async () => {
    const dk = await deviceKeys();
    let admin = ADMIN;
    const { join } = rig(MEMBER, (m, p) => p.endsWith('/trust') ? { status: 200, body: { team_id: 't1', admin_did: admin, head: null } } : as(m, p));
    await join.memberCheck('t1', await dk.identityCode(ADMIN));
    admin = 'did:key:z6MkSomebodyElseSomebodyElseSomebodyElse9999';
    await expect(join.memberAnchor('t1')).rejects.toMatchObject({ code: 'not_compared' });
  });
  it('bad input is a 400 before anything is asked', async () => {
    const { join, calls } = rig(MEMBER, as);
    await expect(join.memberView('../x')).rejects.toMatchObject({ status: 400 });
    await expect(join.memberCheck('t1', 42)).rejects.toMatchObject({ status: 400 });
    expect(calls).toEqual([]);
  });
});

describe('admin: no add before the member\'s code matched AND the member\'s anchor is there', () => {
  let anchor: unknown = null;
  const as = (method: string, path: string) => {
    if (path === '/api/groups/t1/requests') return { status: 200, body: { requests: [{ userId: 'u1', name: 'Maria (account)', memberDid: MEMBER, memberName: 'Maria Huber' }, { userId: 'u2', name: 'Old', memberDid: null, memberName: null }] } };
    if (path === '/api/teams/t1/anchors/u1') return { status: 200, body: { user_id: 'u1', member_did: MEMBER, anchor } };
    if (path === '/api/teams/t1/unlisted') return { status: 200, body: { head: null, admin_did: ADMIN, members: [] } };
    return { status: 500, body: {} };
  };
  it('the view has the admin\'s own code and each request, a request without identity marked', async () => {
    const dk = await deviceKeys();
    const { join } = rig(ADMIN, as);
    const v = await join.adminView('t1');
    expect(v.yourCode).toBe(await dk.identityCode(ADMIN));
    expect(v.requests).toEqual([
      { userId: 'u1', memberName: 'Maria Huber', hasDid: true, triesLeft: 3, compared: false, anchor: 'none' },
      { userId: 'u2', memberName: 'Old', hasDid: false, triesLeft: 0, compared: false, anchor: 'none' },
    ]);
    expect(v.list, 'a team with no verified list').toBeNull();
    expect(v.existing, 'nobody is offered before the list exists').toEqual([]);
    expect(JSON.stringify(v)).not.toContain(await dk.identityCode(MEMBER));
  });
  it('add is refused before the code matched (not_compared) and no list is posted', async () => {
    const { join, calls } = rig(ADMIN, as);
    await expect(join.adminAdd('t1', 'u1')).rejects.toMatchObject({ code: 'not_compared', status: 409 });
    expect(calls.some(c => c.startsWith('POST'))).toBe(false);
  });
  it('after the right code but without the member\'s anchor: anchor_required', async () => {
    const dk = await deviceKeys();
    const { join, calls } = rig(ADMIN, as);
    expect(await join.adminCheck('t1', 'u1', await dk.identityCode(MEMBER))).toEqual({ match: true });
    await expect(join.adminAdd('t1', 'u1')).rejects.toMatchObject({ code: 'anchor_required', status: 409 });
    expect(calls.some(c => c.startsWith('POST'))).toBe(false);
  });
  it('a person without a device chain cannot be compared', async () => {
    const { join } = rig(ADMIN, as);
    await expect(join.adminCheck('t1', 'u2', '1111')).rejects.toMatchObject({ code: 'member_has_no_chain' });
  });
  it('three wrong codes close this request on the admin\'s side only', async () => {
    const { join } = rig(ADMIN, as);
    for (let i = 0; i < 3; i++) await join.adminCheck('t1', 'u1', '1');
    await expect(join.adminCheck('t1', 'u1', '1')).rejects.toMatchObject({ code: 'tries_used', status: 423 });
    expect((await join.adminView('t1')).requests[0].triesLeft).toBe(0);
  });
  it('a request the Authority Server no longer lists is unknown', async () => {
    const { join } = rig(ADMIN, as);
    await expect(join.adminCheck('t1', 'nobody', '1')).rejects.toMatchObject({ code: 'no_join_request', status: 404 });
  });
});

describe('the routes', () => {
  const servers: Array<{ close: () => void }> = [];
  afterEach(() => { while (servers.length) servers.pop()!.close(); });
  function serve(join: Pick<TeamJoin, 'active' | 'memberView' | 'memberCheck'>) {
    const app = express();
    app.use('/api/team-join', express.json(), createTeamJoinRouter(join as unknown as TeamJoin));
    const srv = app.listen(0); servers.push(srv);
    return `http://127.0.0.1:${(srv.address() as { port: number }).port}/api/team-join`;
  }
  it('answers not_set_up (409) on a gateway without a chain, whatever the path', async () => {
    const base = serve({ active: () => false, memberView: async () => { throw new Error('no'); }, memberCheck: async () => { throw new Error('no'); } });
    const r = await fetch(`${base}/member/t1`);
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ ok: false, code: 'not_set_up' });
  });
  it('a refusal keeps its status and neutral code; a wrong code is a 200 answer, never a failure', async () => {
    const base = serve({
      active: () => true,
      memberView: async () => { throw new JoinRefusal('as_unreachable', 502); },
      memberCheck: async () => ({ match: false, triesLeft: 2 }),
    });
    const a = await fetch(`${base}/member/t1`);
    expect(a.status).toBe(502); expect(await a.json()).toEqual({ ok: false, error: 'as_unreachable', code: 'as_unreachable' });
    const b = await fetch(`${base}/member/t1/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: '1' }) });
    expect(b.status).toBe(200); expect(await b.json()).toEqual({ ok: true, match: false, triesLeft: 2 });
    expect(a.headers.get('cache-control')).toBe('no-store');
  });
  it('an unexpected error answers 500 with no detail', async () => {
    const base = serve({ active: () => true, memberView: async () => { throw new Error('secret detail'); }, memberCheck: async () => { throw new Error('x'); } });
    const r = await fetch(`${base}/member/t1`);
    expect(r.status).toBe(500);
    expect(JSON.stringify(await r.json())).not.toContain('secret');
  });
});


describe('the first member list and existing members (S1 of team approval)', () => {
  const OTHER = 'did:key:z6MkOtherOtherOtherOtherOtherOtherOther33333';
  /** `head`: the verified head list this gateway holds, or null; `unlisted`: what the Authority Server says is not on it. */
  function rigWith(own: string, o: { head: { list: { version: number; members: Array<{ did: string }> } } | null; unlisted: unknown[]; adminAnswer?: number; pinned?: boolean; devices?: 1 | 2; leavers?: Array<{ did: string; name: string; reason: string }> }) {
    const calls: string[] = [];
    const grants = {
      approvalSession: async () => ({ credential: 'Bearer x', stored: { rootDid: own, keyId: 'k1' }, own: o.devices === 1 ? { devices: { k1: { key_id: 'k1', removed_seq: null, check: { type: 'platform', pub: 'a' } } }, head: { seq: 0, hash: 'h' } } : { devices: { k1: { key_id: 'k1', removed_seq: null, check: { type: 'platform', pub: 'a' } }, k2: { key_id: 'k2', removed_seq: null, check: { type: 'webauthn', pub: 'b' } } }, head: { seq: 0, hash: 'h' } } }),
      asCall: async (_s: unknown, method: string, path: string) => {
        calls.push(`${method} ${path}`);
        if (path === '/api/teams/t1/unlisted') return o.adminAnswer ? { status: o.adminAnswer, body: {} } : { status: 200, body: { head: null, admin_did: own, members: o.unlisted } };
        if (path === '/api/teams/t1/offers') return { status: 200, body: { head: null, admin_did: own, admin_gone: false, remove: o.leavers ?? [] } };
        if (path === '/api/groups/t1/requests') return o.adminAnswer === 403 ? { status: 403, body: {} } : { status: 200, body: { requests: [] } };
        if (path === '/api/teams/t1/trust') return { status: 200, body: { team_id: 't1', admin_did: ADMIN, head: null } };
        if (path === '/api/teams/t1/anchor' && method === 'GET') return { status: 200, body: { anchor: null } };
        if (path.startsWith('/api/teams/t1/anchors/')) return { status: 200, body: { member_did: MEMBER, anchor: null } };
        return { status: 500, body: {} };
      },
      verifiedChainOf: async () => { throw new Error('not reached'); },
    } as unknown as MandateGrants;
    const join = new TeamJoin({ vault: {} as Vault, store: { exists: () => true } as unknown as DeviceChainStore, grants, trust: { head: async () => o.head as never, ...(o.pinned ? { pinned: () => true } : {}) } });
    return { join, calls };
  }

  it('the admin of a team with no list is offered the start; nobody is offered for adding before that', async () => {
    const { join } = rigWith(ADMIN, { head: null, unlisted: [{ user_id: 'u9', did: MEMBER, name: 'Maria' }] });
    const v = await join.adminView('t1');
    expect(v.list).toBeNull();
    expect(v.existing).toEqual([]);
  });

  it('once the list exists, the members it does not name show with their own state, one without a chain marked', async () => {
    const { join } = rigWith(ADMIN, { head: { list: { version: 1, members: [{ did: ADMIN }] } }, unlisted: [{ user_id: 'u9', did: MEMBER, name: 'Maria' }, { user_id: 'u8', did: null, name: 'Old account' }] });
    const v = await join.adminView('t1');
    expect(v.list).toEqual({ version: 1 });
    expect(v.existing).toEqual([
      { userId: 'u9', memberName: 'Maria', hasDid: true, triesLeft: 3, compared: false, anchor: 'none' },
      { userId: 'u8', memberName: 'Old account', hasDid: false, triesLeft: 0, compared: false, anchor: 'none' },
    ]);
  });

  it('an existing member is compared like a request; add is still refused before the code matched and posts nothing', async () => {
    const dk = await deviceKeys();
    const { join, calls } = rigWith(ADMIN, { head: { list: { version: 1, members: [{ did: ADMIN }] } }, unlisted: [{ user_id: 'u9', did: MEMBER, name: 'Maria' }] });
    await expect(join.adminAdd('t1', 'u9')).rejects.toMatchObject({ code: 'not_compared', status: 409 });
    expect(await join.adminCheck('t1', 'u9', await dk.identityCode(MEMBER))).toEqual({ match: true });
    await expect(join.adminAdd('t1', 'u9')).rejects.toMatchObject({ code: 'anchor_required', status: 409 });
    expect(calls.some(c => c.startsWith('POST'))).toBe(false);
  });

  it('starting the list is refused for a person who is not the admin (the Authority Server says 403) and posts nothing', async () => {
    const { join, calls } = rigWith(MEMBER, { head: null, unlisted: [], adminAnswer: 403 });
    await expect(join.adminCreateList('t1')).rejects.toMatchObject({ code: 'not_admin', status: 403 });
    expect(calls.some(c => c.startsWith('POST'))).toBe(false);
  });

  it('starting the list is refused when this gateway already verified one (list_exists), and posts nothing', async () => {
    const { join, calls } = rigWith(ADMIN, { head: { list: { version: 2, members: [{ did: ADMIN }] } }, unlisted: [] });
    await expect(join.adminCreateList('t1')).rejects.toMatchObject({ code: 'list_exists', status: 409 });
    expect(calls.some(c => c.startsWith('POST'))).toBe(false);
  });

  it('someone who left or was removed and is still on the head list is found, so the next version is not built on them (remove_first)', () => {
    const head = { members: [{ did: ADMIN }, { did: 'did:key:zLeaver' }, { did: MEMBER }] } as never;
    expect(leaversStillListed({ remove: [{ did: 'did:key:zLeaver', reason: 'left' }, { did: 'did:key:zNotOnTheList', reason: 'removed' }] }, head)).toEqual(['did:key:zLeaver']);
    expect(leaversStillListed({ remove: [] }, head)).toEqual([]);
    expect(leaversStillListed({}, head)).toEqual([]);
    expect(leaversStillListed(null, head)).toEqual([]);
  });

  it('a list this gateway PINNED is never started again, whatever the Authority Server now says (it answers "no list"): refused, nothing signed', async () => {
    const { join, calls } = rigWith(ADMIN, { head: null, unlisted: [], pinned: true });
    await expect(join.adminCreateList('t1')).rejects.toMatchObject({ code: 'list_exists', status: 409 });
    expect(calls.some(c => c.startsWith('POST'))).toBe(false);
  });

  it('on an Authority Server without /unlisted the admin view still works (no existing members offered); adding an existing member says the server is too old', async () => {
    const { join } = rigWith(ADMIN, { head: { list: { version: 1, members: [{ did: ADMIN }] } }, unlisted: [], adminAnswer: 404 });
    const v = await join.adminView('t1');
    expect(v.list).toEqual({ version: 1 });
    expect(v.existing).toEqual([]);
    await expect(join.adminCheck('t1', 'u9', '1')).rejects.toMatchObject({ code: 'as_too_old', status: 409 });
  });

  it('P1: one signing device is not enough to start the list (second_device_needed), nothing is posted; the view says how many there are', async () => {
    const one = rigWith(ADMIN, { head: null, unlisted: [], devices: 1 });
    expect((await one.join.adminView('t1')).signingDevices).toBe(1);
    await expect(one.join.adminCreateList('t1')).rejects.toMatchObject({ code: 'second_device_needed', status: 409 });
    expect(one.calls.some(c => c.startsWith('POST'))).toBe(false);
    const two = rigWith(ADMIN, { head: null, unlisted: [] });
    expect((await two.join.adminView('t1')).signingDevices).toBe(2);
  });

  it('the name version 1 carries is shown first, and a name that changed since is refused (name_changed) before anything is signed', async () => {
    const { join, calls } = rigWith(ADMIN, { head: null, unlisted: [] });
    const v = await join.adminView('t1');
    expect(typeof v.yourName).toBe('string');
    await expect(join.adminCreateList('t1', undefined, 'Someone Else')).rejects.toMatchObject({ code: 'name_changed', status: 409 });
    expect(calls.some(c => c.startsWith('POST'))).toBe(false);
  });

  it('a member sees where the list stands for them, from the list THIS gateway verified', async () => {
    const none = await rigWith(MEMBER, { head: null, unlisted: [] }).join.memberView('t1');
    expect(none.list).toBe('none');
    const unlisted = await rigWith(MEMBER, { head: { list: { version: 1, members: [{ did: ADMIN }] } }, unlisted: [] }).join.memberView('t1');
    expect(unlisted.list).toBe('unlisted');
    const listed = await rigWith(MEMBER, { head: { list: { version: 2, members: [{ did: ADMIN }, { did: MEMBER }] } }, unlisted: [] }).join.memberView('t1');
    expect(listed.list).toBe('listed');
    void OTHER;
  });
});

describe('member: one match, one anchor (owner\'s walk 2026-12-30)', () => {
  it('the match is used up once the anchor is stored: the view no longer offers the touch step, a spent anchor never re-opens it', async () => {
    const dk = await deviceKeys();
    const anchor = { anchor: { member_did: MEMBER, team_id: 't1', admin_did: ADMIN, version: 1, key_id: 'k1' }, hash: 'sha256:a', sig: 's' };
    let admitted: number | null = null;
    const { join, calls } = rig(MEMBER, (method, path) => {
      if (path.endsWith('/trust')) return { status: 200, body: { team_id: 't1', admin_did: ADMIN, head: null } };
      if (path.endsWith('/anchor') && method === 'GET') return { status: 200, body: { anchor: { ...anchor, ...(admitted !== null ? { admitted_in_version: admitted } : {}) } } };
      return { status: 500, body: {} };
    });
    expect(await join.memberCheck('t1', await dk.identityCode(ADMIN))).toEqual({ match: true });
    expect((await join.memberView('t1')).compared).toBe(true);
    // The anchor for this admin is there and not used yet: nothing new is signed, and the match is spent.
    expect(await join.memberAnchor('t1')).toEqual({ stored: true });
    expect(calls.some(c => c.startsWith('POST'))).toBe(false);
    expect(await join.memberView('t1')).toMatchObject({ anchored: true, compared: false, triesLeft: 3 });
    // The admin added the person with it: the anchor is spent. Before: `compared` stayed true for 30 minutes and the page showed
    // "Trust <admin>" again, a touch that would sign a new anchor.
    admitted = 2;
    expect(await join.memberView('t1')).toMatchObject({ anchored: false, compared: false });
    await expect(join.memberAnchor('t1')).rejects.toMatchObject({ code: 'not_compared' });
  });

  it('an unused anchor signed by a device that is gone is no answer: the next one is signed (security review 2027-01-01)', async () => {
    const dk = await deviceKeys();
    const { join } = rig(MEMBER, (_method, path) => (path.endsWith('/trust')
      ? { status: 200, body: { team_id: 't1', admin_did: ADMIN, head: null } }
      : { status: 200, body: { anchor: { anchor: { member_did: MEMBER, team_id: 't1', admin_did: ADMIN, version: 1, key_id: 'k0' }, hash: 'sha256:' + 'a'.repeat(64), sig: 's' } } }));
    expect((await join.memberView('t1')).anchored, 'not "waiting for the admin"').toBe(false);
    await join.memberCheck('t1', await dk.identityCode(ADMIN));
    // It goes on to sign (this stand-in has no check key), instead of answering "stored" with nothing signed.
    await expect(join.memberAnchor('t1')).rejects.toMatchObject({ code: expect.not.stringMatching(/^not_compared$/) });
  });
});
