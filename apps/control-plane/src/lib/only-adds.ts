/**
 * May a mandate still be given (or extended) under an older version of a profile while a newer one waits for a team admin?
 * Only when the newer version adds permission and nothing else. Then the older one is the narrower of the two, and staying on it
 * gives nobody more than the newer one would. In every other case the newer version may close a hole the older one still has.
 *
 * Fail closed: the two versions are compared value by value, and a difference counts as restricting unless it is one of these:
 *   - a longer maximum duration (`ttl.max`);
 *   - another choice beside the same ones, in the same order (`enum`, `boundType.values`);
 *   - a higher `maximum` of a field both versions have;
 *   - the words for a version as a whole (`id`, `version`, `name`, `description`, `whatsNew`) and a field's `displayName`.
 * So a field's description counts (the meaning of an empty value is written there), and so do a default, `required`, `appliesTo`,
 * `requiredFor`, the action types, the content binding, a field that appears or goes, and every key this file does not know.
 *
 * Reads only what the two profiles declare; no profile, action type or field is named here. The Authority Server asks the opposite
 * question of the same pair (its lib/profile-additions.ts: does the newer one allow more?), to decide whether an admin must confirm it.
 */
const WORDS = new Set(['id', 'version', 'name', 'description', 'whatsNew']);
const SCHEMAS = new Set(['boundsSchema', 'scopeSchema']);

type Json = unknown;
const isObj = (v: Json): v is Record<string, Json> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `now` holds every entry of `was`, in the same order, and more. */
function widened(was: Json, now: Json): boolean {
  if (!Array.isArray(was) || !Array.isArray(now) || was.length === 0) return false;
  if (new Set(now).size !== now.length) return false;
  const kept = now.filter(v => was.includes(v));
  return kept.length === was.length && kept.every((v, i) => v === was[i]);
}

/** Does this one difference, at this path, only add permission (or change only words)? */
function adds(path: string[], was: Json, now: Json): boolean {
  if (path.length === 1) return WORDS.has(path[0]);
  const at = path.join('.');
  if (at === 'ttl.max') return typeof was === 'number' && typeof now === 'number' && now > was;
  // boundsSchema.fields.<field>.… and scopeSchema.fields.<field>.…
  if (SCHEMAS.has(path[0]) && path[1] === 'fields') {
    const rest = path.slice(3).join('.');
    if (rest === 'displayName') return typeof now === 'string';
    if (rest === 'enum' || rest === 'boundType.values') return widened(was, now);
    if (rest === 'maximum') return typeof was === 'number' && typeof now === 'number' && now > was;
  }
  return false;
}

/** Every difference that is not known to only add permission, as the path where it is. Empty: the newer version only adds. */
export function restrictions(older: object, newer: object): string[] {
  const out: string[] = [];
  const walk = (path: string[], was: Json, now: Json): void => {
    if (isObj(was) && isObj(now)) {
      for (const k of new Set([...Object.keys(was), ...Object.keys(now)])) walk([...path, k], was[k], now[k]);
      return;
    }
    if (Array.isArray(was) && Array.isArray(now) && was.length === now.length && JSON.stringify(was) === JSON.stringify(now)) return;
    if (was === now) return;
    if (!adds(path, was, now)) out.push(path.join('.'));
  };
  walk([], older, newer);
  return out;
}

export const onlyAdds = (older: object, newer: object): boolean => restrictions(older, newer).length === 0;
