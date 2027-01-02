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

/** The sentences for it, the same on the page, on the card and for the AI. */
export const gatewayOutdatedText = {
  /** The Authority Server lists the area, but no version this gateway ships. */
  noCommonVersion: (area: string): string => `Update the gateway first: the Authority Server offers ${area} only in a version this gateway does not know.`,
  /** One named version (an existing mandate's, or a requested one) is not shipped. */
  unknownVersion: (area: string, version: string): string => `Update the gateway first: it does not know version ${version} of ${area}.`,
  /** The team has settings only for a version this gateway does not ship. */
  teamVersion: (area: string, version: string): string => `Update the gateway first: your team uses version ${version} of ${area}, which this gateway does not know.`,
};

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
  /** `gateway_outdated`: `message` says to update the gateway. `unknown_area`: the Authority Server lists no version of it at all. */
  | { refused: typeof GATEWAY_OUTDATED; message: string }
  | { refused: 'unknown_area' };

/**
 * The version a new or changed mandate for `requested` (a short name, or the full id an existing mandate is on) is given under.
 * A mandate on a version newer than the newest one shipped is never moved back to an older version: that is refused too.
 */
export function chooseVersion<P extends { id: string; name?: string }>(requested: string, lists: { profiles: readonly P[]; notShipped: readonly P[] }): VersionChoice<P> {
  const newest = newestOfArea(requested, lists.profiles);
  const other = newestOfArea(requested, lists.notShipped);
  const area = newest?.name ?? other?.name ?? profileShortName(requested);
  if (!newest) return other ? { refused: GATEWAY_OUTDATED, message: gatewayOutdatedText.noCommonVersion(area) } : { refused: 'unknown_area' };
  const version = profileVersion(requested);
  if (version && compareProfileVersions(requested, newest.id) > 0) return { refused: GATEWAY_OUTDATED, message: gatewayOutdatedText.unknownVersion(area, version) };
  return { profile: newest };
}
