/**
 * A limit the Mandates page shows on the phone is shown only when it matches what the owner signed: the area's definition must hash to
 * the signed mandate's `profile_hash`, and hap-core's `computeBoundsHash` over the shown bounds must equal its signed `bounds_hash`.
 * The list the Authority Server serves is not signed; this check is what makes a number on the screen the number the owner granted.
 */
import { computeBoundsHash, computeProfileHash, type AgentProfile } from '@hap/core';

/** The keys of a list row's bounds that are not limits (the row names its area and path beside them). */
const NOT_LIMITS = new Set(['profile', 'path']);

export function limitsMatchSigned(frame: Record<string, string | number>, profile: unknown, signed: { profileHash?: string; boundsHash?: string }): boolean {
  if (!signed.profileHash || !signed.boundsHash || typeof profile !== 'object' || profile === null) return false;
  try {
    if (computeProfileHash(profile as AgentProfile) !== signed.profileHash) return false;
    const shown = Object.fromEntries(Object.entries(frame).filter(([k]) => !NOT_LIMITS.has(k)));
    return computeBoundsHash(shown as never, profile as AgentProfile) === signed.boundsHash;
  } catch { return false; }
}
