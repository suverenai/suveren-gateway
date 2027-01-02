/**
 * Which version of a profile a mandate is given under: the newest one that BOTH the Authority Server lists and this gateway ships.
 *
 * The Authority Server can list a version that came out after this gateway. The MCP server checks every mandate against the profiles
 * in its own package, so a mandate under a version it does not ship is revoked right after the person signed it. What the gateway ships
 * is known in one place only, the MCP server's profile loader (`GET /internal/profiles`); the control plane asks it, chooses with this
 * rule and serves the page a list of versions that already passed it. Nothing here names a profile.
 *
 * Pure and without node imports: the browser bundle imports this file directly (`@hap/core/profile-choice`).
 */

/** `.../delegation@0.3` -> `delegation`. */
export function profileShortName(id: string): string {
  return id.replace(/@.*$/, '').split('/').pop() ?? id;
}

/** `.../delegation@0.3` -> `0.3`; `''` when `id` carries no version. */
export function profileVersion(id: string): string {
  return id.split('@')[1] ?? '';
}

/** Above 0 when `a`'s version is newer than `b`'s (numeric: "0.10" > "0.9"). */
export function compareProfileVersions(a: string, b: string): number {
  return profileVersion(a).localeCompare(profileVersion(b), undefined, { numeric: true });
}

/** The code of every refusal below: the person has to update the gateway, nothing else helps. */
export const GATEWAY_OUTDATED = 'gateway_outdated';

/** What needs a newer gateway: an area as such, one version asked for, the version of an existing mandate, or the version a team uses. */
export interface Outdated { what: 'area' | 'version' | 'mandate' | 'team'; area: string; version: string }
/** Who updates this installation: the person, or their administrator (IT manages it). */
export type UpdateBy = 'person' | 'administrator';

/** For the person, on the page and the card. */
export function gatewayOutdatedText(o: Outdated, by: UpdateBy): string {
  const why = o.what === 'area' ? `${o.area} needs a newer gateway.`
    : o.what === 'version' ? `${o.area} ${o.version} needs a newer gateway.`
    : o.what === 'mandate' ? `This mandate uses ${o.area} ${o.version}, which needs a newer gateway.`
    : `Your team uses ${o.area} ${o.version}, which needs a newer gateway.`;
  return `${why} ${by === 'administrator' ? 'Ask your administrator to update the gateway.' : 'Update the gateway, then try again.'}`;
}

/** For the AI: the fact and the one next step. */
export function gatewayOutdatedForAi(o: Pick<Outdated, 'area' | 'version'>): string {
  return `Blocked: this gateway is too old for ${o.area} ${o.version}. Tell the person the Suveren Gateway has to be updated first. Nothing else helps until then.`;
}

/** A newer version exists and waits for the team's admin; an older one is used meanwhile. */
export const newerWaitsText = (area: string, version: string, team: string): string => `${area} ${version} is available. An admin of "${team}" has to enable it first.`;

/** What the Authority Server lists, split by what this gateway ships. */
export function splitByShipped<P extends { id: string }>(listed: readonly P[], shipped: readonly string[]): { profiles: P[]; notShipped: P[] } {
  const own = new Set(shipped);
  return { profiles: listed.filter(p => own.has(p.id)), notShipped: listed.filter(p => !own.has(p.id)) };
}

/** The newest entry with `profileId`'s short name, or undefined when there is none. */
export function newestOfArea<P extends { id: string }>(profileId: string, list: readonly P[]): P | undefined {
  const short = profileShortName(profileId);
  let best: P | undefined;
  for (const p of list) {
    if (profileShortName(p.id) === short && (!best || compareProfileVersions(p.id, best.id) > 0)) best = p;
  }
  return best;
}

export type VersionChoice<P> =
  | { profile: P }
  /** `gateway_outdated`: `why` says what needs a newer gateway. `unknown_area`: the Authority Server lists no version of it at all. */
  | { refused: typeof GATEWAY_OUTDATED; why: Outdated }
  | { refused: 'unknown_area' };

/**
 * The version a new or changed mandate for `requested` (a short name, or the full id an existing mandate is on) is given under.
 * A mandate on a version newer than the newest one shipped is never moved back to an older version: that is refused too.
 */
export function chooseVersion<P extends { id: string; name?: string }>(requested: string, lists: { profiles: readonly P[]; notShipped: readonly P[] }): VersionChoice<P> {
  const newest = newestOfArea(requested, lists.profiles);
  const other = newestOfArea(requested, lists.notShipped);
  const area = newest?.name ?? other?.name ?? profileShortName(requested);
  if (!newest) return other ? { refused: GATEWAY_OUTDATED, why: { what: 'area', area, version: profileVersion(other.id) } } : { refused: 'unknown_area' };
  const version = profileVersion(requested);
  if (version && compareProfileVersions(requested, newest.id) > 0) return { refused: GATEWAY_OUTDATED, why: { what: 'mandate', area, version } };
  return { profile: newest };
}

/** The newest version of every area, keyed by short name. */
export function newestPerArea<P extends { id: string }>(list: readonly P[]): Map<string, P> {
  const out = new Map<string, P>();
  for (const p of list) {
    const held = out.get(profileShortName(p.id));
    if (!held || compareProfileVersions(p.id, held.id) > 0) out.set(profileShortName(p.id), p);
  }
  return out;
}
