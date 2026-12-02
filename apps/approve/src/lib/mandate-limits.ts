/**
 * A limit the Mandates page shows on the phone is shown only when it matches what the owner signed: the area's definition must hash to
 * the signed mandate's `profile_hash`, and hap-core's `computeBoundsHash` over the shown bounds must equal its signed `bounds_hash`.
 * The list the Authority Server serves is not signed; this check is what makes a number on the screen the number the owner granted.
 */
import { computeBoundsHash, computeProfileHash, type AgentProfile } from '@hap/core';

/** The bound fields the area defines (its schema's `keyOrder` and `fields`): `profile` is one of them and is hashed with the limits. */
function boundKeys(profile: AgentProfile): Set<string> {
  const schema = (profile as { boundsSchema?: { keyOrder?: string[]; fields?: Record<string, unknown> } }).boundsSchema ?? {};
  return new Set([...(schema.keyOrder ?? []), ...Object.keys(schema.fields ?? {})]);
}

/**
 * The area's definition, only when it hashes to the signed mandate's `profile_hash`; else null. Labels and units on the phone come
 * from this copy and from no other download of the area.
 */
export function profileMatchingHash(profile: unknown, profileHash: string | undefined): AgentProfile | null {
  if (!profileHash || typeof profile !== 'object' || profile === null) return null;
  try { return computeProfileHash(profile as AgentProfile) === profileHash ? (profile as AgentProfile) : null; } catch { return null; }
}

/**
 * The limits to show: exactly the keys of the area's bound fields, and only when they hash to the signed `bounds_hash` (as the gateway
 * hashes them when the mandate is given, mandate-ceremony.ts). Any other key the row carries (a path, or one the server made up) is
 * not part of what was signed and is not returned. Null when the check fails.
 */
export function signedLimits(frame: Record<string, string | number>, profile: unknown, signed: { profileHash?: string; boundsHash?: string }): Record<string, string | number> | null {
  if (!signed.boundsHash) return null;
  const checked = profileMatchingHash(profile, signed.profileHash);
  if (!checked) return null;
  try {
    const keys = boundKeys(checked);
    const shown = Object.fromEntries(Object.entries(frame).filter(([k]) => keys.has(k)));
    return computeBoundsHash(shown as never, checked) === signed.boundsHash ? shown : null;
  } catch { return null; }
}

export function limitsMatchSigned(frame: Record<string, string | number>, profile: unknown, signed: { profileHash?: string; boundsHash?: string }): boolean {
  return signedLimits(frame, profile, signed) !== null;
}
