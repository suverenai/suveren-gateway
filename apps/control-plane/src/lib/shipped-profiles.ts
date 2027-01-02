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
import { splitByShipped, type UpdateBy } from '@hap/core/profile-choice';

/** One profile version this gateway ships: its full id and the hash of the gateway's own copy. */
export interface ShippedProfile { id: string; hash: string }

/** The MCP server did not say what this gateway ships. `starting`: it does not listen yet, shortly after this process started. */
export class ShippedUnreadable extends Error {
  constructor(message: string, readonly starting: boolean) { super(message); this.name = 'ShippedUnreadable'; }
}

/** The sentence for it. `give`: something was asked to be given. "Still starting" only where that is the likely truth. */
export function shippedUnreadableText(err: unknown, give: boolean): string {
  const why = err instanceof ShippedUnreadable && err.starting ? 'The gateway is still starting.' : 'The gateway could not read its areas.';
  return `${why}${give ? ' Nothing was given.' : ''} Try again in a moment.`;
}

export const AS_SILENT = 'The Authority Server did not answer. Try again in a moment.';

export async function readShippedList(o: {
  as: (path: string) => Promise<{ status: number; body: any }>;
  shipped: () => Promise<ShippedProfile[]>;
  /** Who updates this installation: the page words "needs a newer gateway" by it. */
  updateBy: UpdateBy;
}): Promise<{ status: number; body: unknown }> {
  const list = await o.as('/api/profiles');
  if (list.status !== 200 || !Array.isArray(list.body?.profiles)) return { status: list.status === 200 ? 502 : list.status, body: list.body };
  let shipped: ShippedProfile[];
  try { shipped = await o.shipped(); } catch (err) {
    console.error('[Control Plane] the MCP server did not say which profiles this gateway ships:', err instanceof Error ? err.message : err);
    return { status: 503, body: { error: 'shipped_profiles_unreadable', code: 'shipped_profiles_unreadable', message: shippedUnreadableText(err, false) } };
  }
  return { status: 200, body: { ...splitByShipped(list.body.profiles as Array<{ id: string }>, shipped.map(p => p.id)), updateBy: o.updateBy } };
}
