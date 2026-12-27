/**
 * The Team page's member box, from the Authority Server's `GET /api/groups/:id` answer (`{ group, members, isAdmin }`).
 *
 * A membership the Authority Server holds as `status: 'disabled'` (the person left, or the admin removed them) is not a member: the
 * box shows only active ones (a row without `status` is an older, active one). Before this a removed colleague stayed in the box as
 * "member", also after a reload.
 */
export interface TeamMemberRow {
  id: string;
  name: string;
  email: string;
  domains: string[];
  role: string;
  isAdmin: boolean;
}

export function teamMembersOf(raw: unknown): { id: string; name: string; members: TeamMemberRow[] } {
  const r = raw as { group?: { id: string; name: string; createdBy?: string }; members?: Array<Record<string, unknown>>; isAdmin?: boolean };
  const g = r.group ?? (raw as { id: string; name: string; createdBy?: string });
  const isAdminFromSP = r.isAdmin ?? false;
  const members = (r.members ?? [])
    .filter(m => m.status === undefined || m.status === null || m.status === 'active')
    .map(m => {
      const userId = (m.userId as string) || (m.id as string) || '';
      // The admin is the one who created the team, whoever is looking (a member's page names its admin too).
      const role = userId === g.createdBy ? 'admin' : (m.role as string) || (isAdminFromSP && userId === g.createdBy ? 'admin' : 'member');
      return {
        id: userId,
        name: (m.name as string) || userId.slice(0, 8) || 'Member',
        email: (m.email as string) || '',
        domains: (m.domains as string[]) || [],
        role,
        isAdmin: role === 'admin' || userId === g.createdBy,
      };
    });
  return { id: g.id, name: g.name, members };
}
