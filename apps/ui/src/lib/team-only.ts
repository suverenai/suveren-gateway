/**
 * A team-only Authority Server (self-hosted) gives no account a Personal workspace. The gateway learns that from
 * `GET /api/groups` (no `isPersonal` entry) — no edition flag. `hasPersonal` is null while that answer is not known.
 */

/** An account in no team on a team-only server (approved wording, 2026-12-10). */
export const TEAM_ONLY_NO_TEAM = 'Your account is in no team right now. Ask your administrator.';

/** Does the account have a Personal workspace? null when the answer is unknown (not loaded, or unreadable). */
export function hasPersonalWorkspace(groups: Array<{ isPersonal?: boolean }> | null | undefined): boolean | null {
  return Array.isArray(groups) ? groups.some(g => g.isPersonal === true) : null;
}

/** What the Groups page shows: the team, the no-team line (team-only server, no team), or Personal (as before). */
export function groupsView(activeTeam: unknown, hasPersonal: boolean | null): 'team' | 'team-only-no-team' | 'personal' {
  if (activeTeam) return 'team';
  return hasPersonal === false ? 'team-only-no-team' : 'personal';
}

/** "Leave team" is offered unless the account is known to have no Personal workspace to go back to. */
export function offerLeave(hasPersonal: boolean | null): boolean {
  return hasPersonal !== false;
}
