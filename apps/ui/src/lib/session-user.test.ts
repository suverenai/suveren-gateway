import { describe, it, expect, vi, afterEach } from 'vitest';
import { sessionUserFromGroup, sessionUserFromDirectory, spClient } from './sp-client';

describe('the signed-in person from the personal workspace (unlock on a gateway with device keys)', () => {
  it('reads the Authority Server\'s shape: { group, members: [{ userId }] }', () => {
    const detail = { group: { id: 'grp_1', isPersonal: true, ownerUserId: 'u-1' }, members: [{ groupId: 'grp_1', userId: 'u-1', name: 'Ann', email: 'ann@test.local' }], isAdmin: true };
    expect(sessionUserFromGroup(detail)).toEqual({ id: 'u-1', name: 'Ann', email: 'ann@test.local', did: '' });
  });
  it('takes the owner when several members are listed', () => {
    const detail = { group: { ownerUserId: 'u-2' }, members: [{ userId: 'u-1', name: 'A' }, { userId: 'u-2', name: 'B' }] };
    expect(sessionUserFromGroup(detail)?.id).toBe('u-2');
  });
  it('still reads an `id` member (older shape); nobody → null', () => {
    expect(sessionUserFromGroup({ members: [{ id: 'u-3', name: 'C' }] })?.id).toBe('u-3');
    expect(sessionUserFromGroup({ members: [] })).toBeNull();
    expect(sessionUserFromGroup({ group: { ownerUserId: 'u-9' }, members: [{ userId: 'u-1' }] })).toBeNull();
  });
});

describe('the signed-in person on an account without a Personal workspace (a team with several members)', () => {
  const client = spClient as unknown as {
    getGroups: () => Promise<unknown[]>; getGroupById: (id: string) => Promise<unknown>;
    getMyTeam: () => Promise<unknown>; listUsers: () => Promise<unknown[]>;
  };
  const team = { id: 'grp_team', name: 'Company', isPersonal: false };
  const members = [{ userId: 'u-lead', name: 'Lead' }, { userId: 'u-me', name: 'Me' }, { userId: 'u-other', name: 'Other' }];
  const people = [
    { id: 'u-lead', name: 'Lead', email: 'lead@test.local', did: 'did:key:zLead' },
    { id: 'u-me', name: 'Me', email: 'me@test.local', did: 'did:key:zMe' },
    { id: 'u-other', name: 'Other', email: 'other@test.local', did: 'did:key:zOther' },
  ];
  afterEach(() => { vi.restoreAllMocks(); });

  it('takes the person the Authority Server names for the session (GET /api/groups/me), not a team member', async () => {
    vi.spyOn(client, 'getGroups').mockResolvedValue([team]);
    const detail = vi.spyOn(client, 'getGroupById').mockResolvedValue({ group: team, members });
    vi.spyOn(client, 'getMyTeam').mockResolvedValue({ group: team, membership: { groupId: team.id, userId: 'u-me' }, pendingRequest: null });
    vi.spyOn(client, 'listUsers').mockResolvedValue(people);
    expect(await spClient.loadSessionUser()).toEqual({ id: 'u-me', name: 'Me', email: 'me@test.local', did: 'did:key:zMe' });
    expect(detail).not.toHaveBeenCalled();
  });

  it('null when the Authority Server names no membership, or a person it does not list', async () => {
    vi.spyOn(client, 'getGroups').mockResolvedValue([team]);
    vi.spyOn(client, 'getGroupById').mockResolvedValue({ group: team, members: [members[0]] });
    vi.spyOn(client, 'listUsers').mockResolvedValue(people);
    const me = vi.spyOn(client, 'getMyTeam').mockResolvedValue({ group: null, membership: null, pendingRequest: null });
    expect(await spClient.loadSessionUser()).toBeNull(); // not the team's only member: a team never says who is asking
    me.mockResolvedValue({ group: team, membership: { groupId: team.id, userId: 'u-gone' }, pendingRequest: null });
    expect(await spClient.loadSessionUser()).toBeNull();
  });

  it('an account with a Personal workspace still reads it, and never asks for a team membership', async () => {
    vi.spyOn(client, 'getGroups').mockResolvedValue([team, { id: 'grp_p', name: 'Mine', isPersonal: true }]);
    vi.spyOn(client, 'getGroupById').mockResolvedValue({ group: { id: 'grp_p', isPersonal: true, ownerUserId: 'u-me' }, members: [{ userId: 'u-me', name: 'Me', email: 'me@test.local' }] });
    const myTeam = vi.spyOn(client, 'getMyTeam');
    expect(await spClient.loadSessionUser()).toEqual({ id: 'u-me', name: 'Me', email: 'me@test.local', did: '' });
    expect(myTeam).not.toHaveBeenCalled();
  });

  it('sessionUserFromDirectory: the listed person by id, else null', () => {
    expect(sessionUserFromDirectory('u-other', people)?.name).toBe('Other');
    expect(sessionUserFromDirectory('u-x', people)).toBeNull();
  });
});
