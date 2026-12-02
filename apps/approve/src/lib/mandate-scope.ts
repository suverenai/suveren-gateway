/**
 * The scope of a mandate on the phone (audit 2026-12-02 follow-up). The sealed body holds the scope the person signed; the signed
 * mandate holds only its `scope_hash`. The scope is shown only when
 *
 *   - the area definition hashes to the signed `profile_hash` (the caller hands in `profileMatchingHash`'s result),
 *   - every key of the scope is a field of that area's scope schema and every value a string or a number (nothing hides in a key the
 *     schema does not hash), and
 *   - hap-core's `computeScopeHash(scope, profile)` equals the signed `scope_hash` (the same check the gateway runs, mandate-bodies.ts).
 *
 * Returns the scope to show (possibly `{}`: an area or a mandate without scope fields, for which the page shows no Scope line) or null
 * when it cannot be verified (no body, mismatch): the page then shows nothing of it, never the Authority Server's value.
 */
import { computeScopeHash, type AgentProfile } from '@hap/core';

export function verifiedScope(scope: unknown, profile: AgentProfile | null, signedScopeHash: string | undefined): Record<string, string | number> | null {
  if (!profile || !signedScopeHash || typeof scope !== 'object' || scope === null || Array.isArray(scope)) return null;
  const fields = new Set(Object.keys((profile as { scopeSchema?: { fields?: Record<string, unknown> } }).scopeSchema?.fields ?? {}));
  const entries = Object.entries(scope as Record<string, unknown>);
  if (entries.some(([k, v]) => !fields.has(k) || (typeof v !== 'string' && typeof v !== 'number'))) return null;
  const shown = Object.fromEntries(entries) as Record<string, string | number>;
  try { return computeScopeHash(shown as never, profile) === signedScopeHash ? shown : null; } catch { return null; }
}
