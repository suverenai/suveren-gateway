import { describe, it, expect } from 'vitest';
import { teamInviteCodeOf, TEAM_INVITE } from './team-invite';

// Walkthrough 0.48: the admin had to go to the Authority Server's dashboard for the team's invite code.
describe('the team invite code on the Team page', () => {
  const answer = (over: Record<string, unknown> = {}, group: Record<string, unknown> = {}) =>
    ({ group: { id: 'g1', name: 'Team', inviteCode: 'ABC123', createdBy: 'u1', ...group }, members: [], isAdmin: true, ...over });

  it('the admin sees the code the Authority Server sends with the group', () => {
    expect(teamInviteCodeOf(answer())).toBe('ABC123');
  });
  it('a member who is not the admin does not', () => {
    expect(teamInviteCodeOf(answer({ isAdmin: false }))).toBeNull();
    expect(teamInviteCodeOf(answer({ isAdmin: undefined }))).toBeNull();
  });
  it('never for a personal workspace, never an empty or missing code, never from a malformed answer', () => {
    expect(teamInviteCodeOf(answer({}, { isPersonal: true }))).toBeNull();
    expect(teamInviteCodeOf(answer({}, { inviteCode: '' }))).toBeNull();
    expect(teamInviteCodeOf(answer({}, { inviteCode: 42 }))).toBeNull();
    expect(teamInviteCodeOf(answer({ group: undefined }))).toBeNull();
    expect(teamInviteCodeOf(null)).toBeNull();
    expect(teamInviteCodeOf('x')).toBeNull();
  });
  it('labels', () => {
    expect(TEAM_INVITE).toEqual({ label: 'Invite code', hint: 'Give this code to a person who should join this team.', copy: 'Copy', copied: 'Copied' });
  });
});
