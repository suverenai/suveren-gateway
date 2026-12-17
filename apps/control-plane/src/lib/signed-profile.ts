/**
 * The profile id the touch prompt's area is built from (B3): the one in the SIGNED mandate, as the MCP server read and verified it.
 * `null` only when this gateway holds no mandate with that id at all (an approver's gateway: the area then rests on the Authority Server's
 * word). A mandate this gateway holds but cannot read or verify throws: no prompt, nothing is asked of the person.
 */
export async function signedProfileIdFor(
  authorizationId: string,
  d: {
    held: () => Promise<unknown>;
    signed: (authorizationId: string) => Promise<{ old: { profileId: string } } | { refusal: string; code: string }>;
  },
): Promise<string | null> {
  const list = (await d.held() as { authorizations?: Array<{ authorizationId?: unknown }> } | null)?.authorizations;
  if (!Array.isArray(list)) throw new Error('authorizations unreadable');
  if (!list.some(a => a.authorizationId === authorizationId)) return null;
  const r = await d.signed(authorizationId);
  if (!('old' in r)) throw new Error(`signed mandate unreadable: ${r.code}`);
  return r.old.profileId;
}
