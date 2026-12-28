/**
 * Text that comes from outside (a team's or a person's name, a profile's name, an id) and may reach an AI: an ALLOWLIST, never a
 * blocklist. NFKC first; then only Unicode letters, combining marks (at most 2 after a base), digits, one space and `. , - ' ( ) & /`
 * survive. Quotes, line breaks, brackets other than round ones, and every invisible, format, filler or direction character are
 * dropped. A result with no letter is no name at all (undefined). The same rule is applied again on the AI side
 * (mcp-server lib/approval-guidance.ts `safeLabel`), which cannot import this file.
 */

// Letters that draw nothing (Hangul fillers), combining marks that hide or select (variation selectors, grapheme joiner, Mongolian free variation).
const BLANK = /[ᅟᅠㅤﾠ឴឵]/u;
const INVISIBLE_MARK = /[͏᠋-᠏︀-️\u{e0100}-\u{e01ef}]/u;
const PUNCT = new Set(['.', ',', '-', "'", '(', ')', '&', '/']);

export function allowlisted(raw: unknown, max = 40): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let out = '';
  let marks = 0;
  let hasBase = false;
  for (const ch of raw.normalize('NFKC')) {
    if (BLANK.test(ch) || INVISIBLE_MARK.test(ch)) continue;
    if (/\p{L}/u.test(ch) || /\p{Nd}/u.test(ch)) { out += ch; marks = 0; hasBase = true; continue; }
    if (/\p{M}/u.test(ch)) { if (hasBase && marks < 2) { out += ch; marks++; } continue; }
    if (/[\p{Z}\t\n\r\f\v]/u.test(ch)) { if (!out.endsWith(' ')) out += ' '; hasBase = false; marks = 0; continue; }
    if (PUNCT.has(ch)) { out += ch; hasBase = false; marks = 0; continue; }
  }
  const cut = Array.from(out.replace(/ +/g, ' ').trim()).slice(0, max).join('').trim();
  return /\p{L}/u.test(cut) ? cut : undefined;
}

/** A profile or area id (`host/org/name@1.2`): ids carry `@`, `:` and `/`, so they have their own allowlist. */
export function safeId(raw: unknown, max = 120): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const t = raw.normalize('NFKC').replace(/[^A-Za-z0-9._@/:-]/g, '').slice(0, max);
  return t || undefined;
}
