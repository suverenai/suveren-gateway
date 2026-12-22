/**
 * A member leaves by themselves (team approval S2): the refusals that need no key. That a leave is really signed, accepted by the
 * Authority Server and applied by the other gateways runs with real servers (suveren-e2e, e2e/phone/team-approval-leaving.spec.ts).
 */
import { describe, it, expect } from 'vitest';
import { JoinRefusal, TeamJoin } from '../lib/team-join';
import { TeamLeave } from '../lib/team-leave';
import type { MandateGrants } from '../lib/mandate-grants';
import type { Vault } from '../lib/vault';
import type { DeviceChainStore } from '../lib/device-chain-store';

const ADMIN = 'did:key:z6MkAdminAdminAdminAdminAdminAdminAdmin1111';
const MEMBER = 'did:key:z6MkMemberMemberMemberMemberMemberMember22222';

function rig(own: string, as: (method: string, path: string) => { status: number; body: unknown }) {
  const calls: string[] = [];
  const grants = {
    approvalSession: async () => ({ credential: 'Bearer x', stored: { rootDid: own, keyId: 'k1' }, own: { devices: {}, head: { seq: 0, hash: 'h' } } }),
    asCall: async (_s: unknown, method: string, path: string) => { calls.push(`${method} ${path}`); return as(method, path); },
  } as unknown as MandateGrants;
  const join = new TeamJoin({ vault: {} as Vault, store: { exists: () => true } as unknown as DeviceChainStore, grants, trust: { head: async () => null } });
  return { leave: new TeamLeave(join), calls };
}

describe('leaving by a signed leave', () => {
  it('a team without a signed list is not left this way (the page uses the Authority Server\'s own leave)', async () => {
    const { leave, calls } = rig(MEMBER, () => ({ status: 200, body: { head: null, admin_did: ADMIN, admin_gone: false } }));
    await expect(leave.leave('team_1')).rejects.toMatchObject({ code: 'no_list', status: 409 });
    expect(calls, 'nothing was posted').toEqual(['GET /api/teams/team_1/offers']);
  });
  it('the admin cannot leave: the team is handed over first', async () => {
    const { leave, calls } = rig(ADMIN, () => ({ status: 200, body: { head: { version: 3, hash: 'h' }, admin_did: ADMIN, admin_gone: false } }));
    await expect(leave.leave('team_1')).rejects.toMatchObject({ code: 'admin_cannot_leave', status: 409 });
    expect(calls.some(c => c.startsWith('POST'))).toBe(false);
  });
  it('a team the Authority Server does not show to this person is unknown', async () => {
    const { leave } = rig(MEMBER, () => ({ status: 403, body: {} }));
    await expect(leave.leave('team_1')).rejects.toBeInstanceOf(JoinRefusal);
  });
  it('a malformed team id is refused before anything is asked', async () => {
    const { leave, calls } = rig(MEMBER, () => ({ status: 200, body: {} }));
    await expect(leave.leave('../x')).rejects.toMatchObject({ code: 'bad_request' });
    expect(calls).toEqual([]);
  });
});
