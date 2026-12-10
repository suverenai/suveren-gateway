import { describe, it, expect } from 'vitest';
import { groupsView, hasPersonalWorkspace, offerLeave, TEAM_ONLY_NO_TEAM } from './team-only';

describe('team-only Authority Server (no Personal workspace)', () => {
  it('learns "no Personal workspace" only from a real groups list', () => {
    expect(hasPersonalWorkspace([{ isPersonal: false }])).toBe(false);
    expect(hasPersonalWorkspace([])).toBe(false);
    expect(hasPersonalWorkspace(undefined)).toBeNull();
  });

  it('an account in no team sees the no-team line, not "Join or create a team"', () => {
    expect(groupsView(null, false)).toBe('team-only-no-team');
    expect(TEAM_ONLY_NO_TEAM).toBe('Your account is in no team right now. Ask your administrator.');
  });

  it('in its team, leaving is not offered', () => {
    expect(groupsView({ id: 't' }, false)).toBe('team');
    expect(offerLeave(false)).toBe(false);
  });

  it('hosted twin: with a Personal workspace (or not yet known) everything is as before', () => {
    expect(hasPersonalWorkspace([{ isPersonal: true }, { isPersonal: false }])).toBe(true);
    expect(groupsView(null, true)).toBe('personal');
    expect(groupsView(null, null)).toBe('personal');
    expect(groupsView({ id: 't' }, true)).toBe('team');
    expect(offerLeave(true)).toBe(true);
    expect(offerLeave(null)).toBe(true);
  });
});
