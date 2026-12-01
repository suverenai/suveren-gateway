/**
 * The team's invite code on the gateway's Team page, for the team's admin: the same value the Authority Server's
 * dashboard shows as "Invite Code" (dashboard/groups/[id]), read from the same group answer (GET /api/groups/:id,
 * through the gateway's proxy). So the admin need not open the Authority Server to invite someone.
 */

export const TEAM_INVITE = {
  label: 'Invite code', // approved 2026-11-30
  hint: 'Give this code to a person who should join this team.', // approved 2026-11-30
  copy: 'Copy', // approved 2026-11-30
  copied: 'Copied', // approved 2026-11-30
} as const;

/**
 * The code to show, or null. Only for the team's admin (the Authority Server says `isAdmin`), never for a personal
 * workspace, and only a non-empty text.
 */
export function teamInviteCodeOf(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { group?: { inviteCode?: unknown; isPersonal?: unknown }; isAdmin?: unknown };
  if (r.isAdmin !== true || !r.group || r.group.isPersonal === true) return null;
  const code = r.group.inviteCode;
  return typeof code === 'string' && code.trim() ? code.trim() : null;
}
