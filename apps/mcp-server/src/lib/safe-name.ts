/**
 * A person's name from a record the gateway did not write itself (a signed disclosure the Authority Server relays, a member
 * list), made safe to put into a sentence the AI reads: letters, marks, digits, spaces and . ' ’ - only (control, format and
 * bidi characters, line breaks, quotes, brackets and colons never pass), spaces collapsed, at most 40 characters. Undefined
 * when nothing usable is left: the caller counts the person instead of naming them.
 *
 * The same rule as the approval card's `sanitizeAdminName` (packages/approval-card/src/lib/tell-admin.ts).
 */
export const SAFE_NAME_MAX = 40;

export function safeName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const kept = Array.from(raw.normalize('NFC').replace(/\s/g, ' ')).filter((c) => /^[\p{L}\p{M}\p{N} .'’-]$/u.test(c)).join('');
  const name = Array.from(kept.replace(/\s+/g, ' ').trim()).slice(0, SAFE_NAME_MAX).join('').trim();
  return name || undefined;
}

/**
 * "Ben", "Ben and 1 other person", "2 people": the usable names, then the rest counted. Never an id.
 */
export function whoPhrase(names: ReadonlyArray<string | undefined>): string {
  const named = [...new Set(names.map(safeName).filter((n): n is string => !!n))];
  const unnamed = names.length - names.map(safeName).filter((n) => !!n).length;
  const parts = [...named, ...(unnamed > 0 ? [unnamed === 1 ? (named.length ? '1 other person' : '1 person') : `${unnamed} ${named.length ? 'other people' : 'people'}`] : [])];
  return parts.length <= 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}
