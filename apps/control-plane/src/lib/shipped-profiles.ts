/**
 * `GET /api/profiles` for the page: the Authority Server's list, split by what this gateway ships.
 *
 * `profiles` holds only versions the MCP server can check a mandate against; `notShipped` holds the rest, so that the page can say
 * "update the gateway" where an area has no version in common. Every place on the page that offers, gives, edits, extends or suggests
 * a version reads `profiles`, so none of them can take one this gateway does not know. The choice is made again, with the same rule
 * (`@hap/core/profile-choice`), before a mandate is requested (mandate-ceremony.ts `resolveProfile`).
 *
 * What is shipped is the MCP server's own answer, asked each time: no copy is kept here, and without an answer there is no list.
 */
import { splitByShipped } from '@hap/core/profile-choice';

export const SHIPPED_UNREADABLE = 'The gateway could not read which versions of the areas it knows. Nothing was given. Try again in a moment.';

export async function readShippedList(o: {
  as: (path: string) => Promise<{ status: number; body: any }>;
  shipped: () => Promise<string[]>;
}): Promise<{ status: number; body: unknown }> {
  const list = await o.as('/api/profiles');
  if (list.status !== 200 || !Array.isArray(list.body?.profiles)) return { status: list.status === 200 ? 502 : list.status, body: list.body };
  let shipped: string[];
  try { shipped = await o.shipped(); } catch (err) {
    console.error('[Control Plane] the MCP server did not say which profiles this gateway ships:', err instanceof Error ? err.message : err);
    return { status: 503, body: { error: 'shipped_profiles_unreadable', code: 'shipped_profiles_unreadable', message: SHIPPED_UNREADABLE } };
  }
  return { status: 200, body: splitByShipped(list.body.profiles as Array<{ id: string }>, shipped) };
}
