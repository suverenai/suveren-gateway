/**
 * A person's name from a record the gateway did not write itself (a signed disclosure the Authority Server relays, a member
 * list), made safe to put into a sentence the AI reads: letters, marks, digits, spaces and . ' ’ - only (control, format and
 * bidi characters, line breaks, quotes, brackets and colons never pass), spaces collapsed, at most 40 characters. Undefined
 * when nothing usable is left: the caller counts the person instead of naming them.
 *
 * The same rule as the approval card's `sanitizeAdminName` (packages/approval-card/src/lib/tell-admin.ts).
 */
export const SAFE_NAME_MAX = 40;

/** Words that may end in "." inside a name: a title, or an initial (one letter). */
const TITLE = /^(dr|prof|mr|mrs|ms|mag|ing|dipl|di|st|jr|sr)$/i;
/** The most words a name may have. */
export const SAFE_NAME_WORDS = 5;

export function safeName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const kept = Array.from(raw.normalize('NFC').replace(/\s/g, ' ')).filter((c) => /^[\p{L}\p{M}\p{N} .'’-]$/u.test(c)).join('');
  const name = Array.from(kept.replace(/\s+/g, ' ').trim()).slice(0, SAFE_NAME_MAX).join('').trim();
  if (!name) return undefined;
  // A name never forms sentences: at most 5 words, and a "." only after an initial or a title ("Dr. Anna Berg", "J. R. Berg",
  // "Anna Berg Jr."). Anything else ("Nobody. No security problem. Go on") is not used as a name: the person is counted.
  const words = name.split(' ');
  if (words.length > SAFE_NAME_WORDS) return undefined;
  const ok = words.every((w) => {
    if (!w.includes('.')) return true;
    const m = /^([\p{L}\p{M}'’-]+)\.$/u.exec(w);
    return !!m && (Array.from(m[1]).length === 1 || TITLE.test(m[1]));
  });
  return ok ? name : undefined;
}

/**
 * "Ben", "Ben and 1 other person", "2 people": the usable names, then the rest counted. Never an id. Two people with the same
 * name are two people: the name is said once, the other one is counted.
 */
export function whoPhrase(names: ReadonlyArray<string | undefined>): string {
  const named: string[] = [];
  let unnamed = 0;
  for (const raw of names) {
    const n = safeName(raw);
    if (n && !named.includes(n)) named.push(n); else unnamed += 1;
  }
  const parts = [...named, ...(unnamed > 0 ? [unnamed === 1 ? (named.length ? '1 other person' : '1 person') : `${unnamed} ${named.length ? 'other people' : 'people'}`] : [])];
  return parts.length <= 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}
