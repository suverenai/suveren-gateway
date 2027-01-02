/**
 * May a mandate still be given (or extended) under an older version of a profile while a newer one waits for a team admin?
 * Only when the newer version adds permission and nothing else. Then the older one is the narrower of the two, and staying on it
 * gives nobody more than the newer one would. In every other case the newer version may close a hole the older one still has.
 *
 * Fail closed: the two must be the same profile, apart from
 *   - the words for the version as a whole (`id`, `version`, `name`, `description`, `whatsNew`), and
 *   - `ttl.max`, which may be longer.
 * Any other difference counts as restricting, also a field's description (the meaning of an empty value is written there), a further
 * choice, a higher maximum, and every key this file does not know. Some of those would only add too; an admin then confirms them.
 *
 * Reads only what the two profiles declare; no profile, action type or field is named here. The Authority Server asks the opposite
 * question of the same pair (its lib/profile-additions.ts: does the newer one allow more?), to decide whether an admin must confirm it.
 */
import { canonicalize } from '@hap/core';

interface Profile { ttl?: { max?: unknown } }

/** Everything that must be the same, in a form that does not depend on the order of keys. */
function rest(profile: object): string {
  const { id: _i, version: _v, name: _n, description: _d, whatsNew: _w, ttl, ...others } = profile as Record<string, unknown>;
  const { max: _m, ...ttlRest } = (ttl ?? {}) as Record<string, unknown>;
  return canonicalize({ ...others, ttl: ttlRest } as never);
}

export function onlyAdds(older: object, newer: object): boolean {
  const was = (older as Profile).ttl?.max;
  const now = (newer as Profile).ttl?.max;
  return typeof was === 'number' && typeof now === 'number' && now >= was && rest(older) === rest(newer);
}
