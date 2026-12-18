import { spClient } from './sp-client';
import { buildMemberNameMap } from './member-names';

/** The names this page knows for these approver ids, in order; an id nobody here can name is left out (never shown as a raw id). */
export function knownNames(ids: string[], map: Map<string, string>): string[] {
  return ids.map(id => map.get(id)).filter((n): n is string => !!n);
}

/**
 * Names for the approvers a give refusal names (approver_has_no_chain), from the gateway's own team data: the team's members, then
 * the user list. A failed read gives no names (the sentence then does not name anybody, it never guesses).
 */
export async function approverNamesFor(ids: string[], team: string): Promise<string[]> {
  if (ids.length === 0) return [];
  try {
    const [group, users] = await Promise.all([
      team && team !== 'personal' ? spClient.getGroupById(team).catch(() => null) : Promise.resolve(null),
      spClient.listUsers().catch(() => []),
    ]);
    return knownNames(ids, buildMemberNameMap(users, group?.members ?? []));
  } catch {
    return [];
  }
}
