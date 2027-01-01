/**
 * One line of text that came from outside (the AI, a connected system), made safe to draw inside the card's own words:
 * line breaks and every blank become one space; control, format (zero-width, direction), private-use and unassigned
 * characters, letters that draw nothing and variation selectors are dropped; at most two combining marks stay on a letter,
 * so none can climb into the line above. For DISPLAY in a headline or beside it only: the sealed box shows the value itself.
 * The same classes as mcp-server's connector-limits.ts / receipt-footer.ts and control-plane's safe-text.ts, which a
 * browser package cannot import.
 */
const DROPPED = /[\p{Cf}\p{Co}\p{Cs}\p{Cn}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFE00-\uFE0F\uFFA0\uFFFC\u{1D159}\u{E0100}-\u{E01EF}]/gu;

export function shownText(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(DROPPED, '')
    .replace(/[\s\p{Z}\p{Cc}]+/gu, ' ')
    .replace(/(\p{M}{2})\p{M}+/gu, '$1')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** At most `max` characters (whole code points), cut with "…". */
export function cutText(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : s;
}
