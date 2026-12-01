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

export function limitsMatchSigned(frame: Record<string, string | number>, profile: unknown, signed: { profileHash?: string; boundsHash?: string }): boolean {
  if (!signed.profileHash || !signed.boundsHash || typeof profile !== 'object' || profile === null) return false;
  try {
    if (computeProfileHash(profile as AgentProfile) !== signed.profileHash) return false;
    // Exactly the area's bound fields, as the gateway hashes them when the mandate is given (mandate-ceremony.ts); anything else
    // the row carries beside them (e.g. a path) is not part of the signed bounds.
    const keys = boundKeys(profile as AgentProfile);
    const shown = Object.fromEntries(Object.entries(frame).filter(([k]) => keys.has(k)));
    return computeBoundsHash(shown as never, profile as AgentProfile) === signed.boundsHash;
  } catch { return false; }
}
