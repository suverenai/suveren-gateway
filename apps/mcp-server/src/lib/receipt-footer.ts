/**
 * Verification footer — appends a "Verified by Suveren · <link>" line to the
 * content of communicative agent actions, so a recipient can confirm on
 * the Authority Server that the action was authorized (link-only / Level 1).
 *
 * Design (see doc/receipt-verification-implementation-plan.md):
 *  - Applies to a tool IFF it declares `gating.message` (tool-gating-
 *    types.ts's `MessageGatingDeclaration`) — a manifest declaration, not a
 *    hardcoded profile allowlist. A tool with no human-readable text (a
 *    delete, a read) simply omits `message` and gets no footer.
 *  - The content field and the presentation verb ("Sent"/"Published") come
 *    straight from that declaration (`message.text`/`message.verb`) —
 *    nothing guessed from a fixed prose vocabulary, nothing hardcoded per
 *    connector/profile in this file.
 *  - The gateway's own trailing footer is removed when a call ARRIVES (an
 *    edit carrying the old one, e.g. a calendar description), before the
 *    card and the content hash; at send the footer is only appended. Any
 *    other line that looks like the mark is refused (markLikeLine).
 */

import { deriveIdentityLine, type Subject } from '@hap/core';
import type { DiscoveredTool } from './integration-manager';

// Env only, so this module stays disk-free and independently testable (see
// receipt-footer.test.ts, which never sets SUVEREN_DATA_DIR and must not go
// looking for a real ~/.suveren/config.json). The real process (bin/http.ts)
// resolves the full precedence chain — policy > env > saved config — via
// as-config.ts ONCE at startup and injects it here with setAsBaseUrl, so the
// footer's link and the resolver never disagree. There is no default: with no
// Authority Server set, no ticket link can be made (receiptUrl throws).
let AS_BASE: string | undefined = process.env.SUVEREN_AS_URL ? process.env.SUVEREN_AS_URL.replace(/\/$/, '') : undefined;

/** Set once at process startup (bin/http.ts) to the fully-resolved AS URL. Undefined: none is set (tests). */
export function setAsBaseUrl(url: string | undefined): void {
  AS_BASE = url ? url.replace(/\/$/, '') : undefined;
}

/** The Authority Server this process uses, as set at startup; undefined when none is set. */
export function asBaseUrl(): string | undefined {
  return AS_BASE;
}

// TODO(public-verification): once suveren.ai's public check page ships (see
// doc/self-hosted-as.md §9), the footer's link should switch from
// `<AS>/t/<id>` to the public-stamp form (`https://suveren.ai/v#<stamp>`) so
// a self-hosted customer's internal AS URL is never handed to an outside
// recipient who can't reach it. That is a separate, later step — not this
// one — and needs the AS to seal a redacted "public stamp" alongside the
// receipt (§9.1). Leaving today's `<AS>/t/<id>` link in place until then.
//
// v0.7 wire switch: the public page moved from /r/:id to /t/:id. /r/:id
// still answers (a permanent 308 redirect, for links already sent/published
// before this switch — unlike the internal API's hard 410), but a NEW
// footer links straight to the canonical path.

/** Operator display name for the footer ("verified by «operator»"). */
const OPERATOR_NAME = process.env.SUVEREN_OPERATOR_NAME ?? 'Suveren';

/**
 * The gateway's OWN footer, exactly as it writes it (and has written it), at
 * the very end of a text — nothing else. Line-anchored: it starts on a line
 * of its own, after the text.
 *
 *   now:        "\n\n-- <identity>. Ticket: <AS>/t/<id>"
 *   before:     the same with "Receipt:" and /r/<id>, followed by a second
 *               line "\n\n-- <operator> … Human Agency Protocol …" (two
 *               wordings of that line were shipped)
 *   first:      "\n\n— Sent by an AI agent via <operator>. Verify: <AS>/r/<id>"
 *
 * <identity> is hap-core's deriveIdentityLine ("Sent by an AI agent via X",
 * "Sent by N's AI agent, verified by X", older "…an AI agent of N…") with the
 * verb swapped to "Published" on publishing tools — always one line. Group 1
 * is the ticket id the footer names.
 *
 * Replaces the earlier greedy anchor that removed everything from the first
 * footer-like text to the end, including approved text after it.
 *
 * Linear by construction: the text is never scanned by a regex. The end is
 * walked back by hand (trailing whitespace, then at most two LINES), and each
 * line is matched alone, bounded in length. (A leading `(?:^|\n+)` in a regex
 * over the whole text was quadratic on a long run of newlines.)
 */
const FOOTER_LINE_RE =
  /^(?:—|--) (?:Sent|Published) by [^\n]+?\. (?:Ticket|Receipt|Verify): https?:\/\/[^\s]{1,2048}?\/[rt]\/([A-Za-z0-9_-]{1,128})[ \t]*$/;
/** The second line of the pre-one-line footer ("-- <operator> implements HAP …"). */
const HAP_LINE_RE = /^-- [^\n]*Human Agency Protocol[^\n]*$/;
/** A footer line is one short line; anything longer is not the gateway's. */
const MAX_FOOTER_LINE = 4096;

function isSpace(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r';
}

/** End of `value` with trailing spaces, tabs and newlines walked back. */
function endWithoutTrailingSpace(value: string, end = value.length): number {
  while (end > 0 && isSpace(value[end - 1])) end--;
  return end;
}

/** End of `value` with trailing newlines walked back (the blank lines before a footer). */
function endWithoutTrailingNewlines(value: string, end: number): number {
  while (end > 0 && (value[end - 1] === '\n' || value[end - 1] === '\r')) end--;
  return end;
}

/** The last line of value[0..end): its start index and text, or null when too long to be a footer. */
function lastLine(value: string, end: number): { start: number; text: string } | null {
  const start = value.lastIndexOf('\n', end - 1) + 1;
  if (end - start > MAX_FOOTER_LINE) return null;
  return { start, text: value.slice(start, end) };
}

/**
 * Where the gateway's own trailing footer starts in `value` (the index of its
 * first footer line) and the ticket id it names — or null when the text does
 * not end with one.
 */
export function findOwnTrailingFooter(value: string): { start: number; ticketId: string } | null {
  let end = endWithoutTrailingSpace(value);
  if (end === 0) return null;
  let line = lastLine(value, end);
  if (!line) return null;
  if (HAP_LINE_RE.test(line.text)) {
    end = endWithoutTrailingNewlines(value, line.start);
    if (end === 0 || end === line.start) return null; // the HAP line follows a footer line after a line break
    line = lastLine(value, end);
    if (!line) return null;
  }
  const m = FOOTER_LINE_RE.exec(line.text);
  return m ? { start: line.start, ticketId: m[1] } : null;
}

/**
 * Look-alike Latin letters the mark's phrase could be spelt with (Cyrillic, Greek, small
 * capitals), folded to the Latin letter. Not a full confusables table: it covers the letters
 * of "sent", "published", "by", "AI", "agent". Compatibility forms (full-width letters) and
 * combining marks are folded before this map is read (foldForMark).
 */
const MARK_LOOKALIKE_LETTERS: Record<string, string> = {
  // Cyrillic
  '\u0430': 'a', '\u0410': 'a', '\u0432': 'b', '\u0412': 'b', '\u0435': 'e', '\u0415': 'e', '\u0451': 'e', '\u0401': 'e',
  '\u0456': 'i', '\u0406': 'i', '\u04CF': 'i', '\u04C0': 'i', '\u0458': 'j', '\u043A': 'k', '\u041A': 'k', '\u043C': 'm',
  '\u041C': 'm', '\u043D': 'h', '\u041D': 'h', '\u043E': 'o', '\u041E': 'o', '\u0440': 'p', '\u0420': 'p', '\u0441': 'c',
  '\u0421': 'c', '\u0455': 's', '\u0405': 's', '\u0442': 't', '\u0422': 't', '\u0443': 'y', '\u0423': 'y', '\u0445': 'x',
  '\u0425': 'x', '\u0501': 'd', '\u050C': 'g', '\u0578': 'n', '\u057C': 'n', '\u0574': 'u', '\u057D': 'u',
  // Greek
  '\u0391': 'a', '\u03B1': 'a', '\u0392': 'b', '\u0395': 'e', '\u03B5': 'e', '\u0397': 'h', '\u0399': 'i', '\u03B9': 'i',
  '\u039A': 'k', '\u039C': 'm', '\u039D': 'n', '\u039F': 'o', '\u03BF': 'o', '\u03A1': 'p', '\u03C1': 'p', '\u03A4': 't',
  '\u03C4': 't', '\u03A5': 'y', '\u03C5': 'u', '\u03A7': 'x', '\u0396': 'z',
  // Latin small capitals and other look-alikes NFKC leaves alone
  '\u1D00': 'a', '\u0299': 'b', '\u1D05': 'd', '\u1D07': 'e', '\u0262': 'g', '\u029C': 'h', '\u026A': 'i', '\u029F': 'l',
  '\u0274': 'n', '\u1D18': 'p', '\uA731': 's', '\u1D1B': 't', '\u1D1C': 'u', '\u028F': 'y', '\u0131': 'i', '\u0261': 'g',
  '\u0269': 'i',
  // found by the independent review of this fix
  '\u04BB': 'h', '\u044C': 'b', '\u0251': 'a', '\u04AF': 'y', '\u0581': 'g', '\u04BD': 'e', '\u01C0': 'l', '\u0167': 't',
  '\u13AA': 'a', '\u03B7': 'n', '|': 'l',
};

/** The most visible characters of a line read for the mark's phrase: the phrase is near the start of a line. */
const MARK_LINE_HEAD = 512;

/**
 * Characters that draw nothing. They are deleted (not made a space) before a line is read, so
 * they can neither split a word ("S\u200Bent", "S\u0001ent") nor push the phrase past
 * MARK_LINE_HEAD: format characters (zero-width, soft hyphen, tag characters, bidi controls),
 * control characters (line breaks were split off before), combining marks and variation
 * selectors (the fold drops them anyway), unassigned code points, lone surrogates, and the
 * letters and symbols drawn empty.
 */
const INVISIBLE_RE = /[\p{Cf}\p{Cc}\p{M}\p{Cn}\p{Cs}\u17B4\u17B5\u180E]/gu;
/**
 * Characters drawn empty but with a width (braille blank, the Hangul fillers, the object
 * replacement character, a musical null, hair and six-per-em spaces): between two words they read
 * as a space, inside a word as nothing. A line is read both ways.
 */
const WIDE_BLANK_RE = /[\u2800\u3164\uFFA0\u115F\u1160\uFFFC\u{1D159}\u200A\u2006]/gu;
const HAS_WIDE_BLANK_RE = new RegExp(WIDE_BLANK_RE.source, 'u');
/** A bidi control can make a reversed text display as the mark. */
const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069]/u;
/** Every character after which a client starts a new displayed line, not only "\n". */
const LINE_BREAK_RE = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/g;

/** A text folded for the mark test: compatibility forms (NFKC), no combining marks, look-alike letters Latin, lower case. */
function foldChars(text: string): string {
  const base = text.normalize('NFKC').normalize('NFD').replace(/\p{M}+/gu, '');
  let out = '';
  for (const c of base) out += MARK_LOOKALIKE_LETTERS[c] ?? c;
  return out.toLowerCase();
}

/**
 * A copy of a line as the eye reads it, for the mark test only (the text itself is never
 * changed): folded (foldChars) and every run of anything that is not a Latin letter or a digit
 * made one space.
 */
function foldForMark(visible: string): string {
  return foldChars(visible).replace(/[^a-z0-9]+/g, ' ').trim();
}

/** The mark's phrase on a folded line: "sent by" or "published by" and, later, "AI agent" ("A.I.", "AI-agent" fold the same). */
const MARK_PHRASE_RE = /^(?:\d+ )*(?:sent|published) by\b.*\ba ?i agent\b/;
/** The same with "Al" or "A1" for "AI" (same glyphs in many fonts): counted only together with the mark's wording. */
const MARK_PHRASE_LOOSE_RE = /^(?:\d+ )*(?:sent|published) by\b.*\ba ?[il1] agent\b/;
/** A link or a ticket path on the line ("Ticket: https://…/t/…"). */
const LINK_RE = /https?:|\/[tr]\//i;

/** The operator's name, folded, as it appears in the mark ("via <operator>"). */
const OPERATOR_FOLDED = foldForMark(process.env.SUVEREN_OPERATOR_NAME ?? 'Suveren');

/**
 * The mark's own wording on a folded line: "via <operator>", "verified by <operator>", or
 * "Ticket:" / "Receipt:" / "Verify:" together with a link. The bare words "via" and "ticket" are
 * too common ("sent by our AI agent via email", "your support ticket").
 */
function hasMarkWording(folded: string, raw: string): boolean {
  if (OPERATOR_FOLDED !== '' && (folded.includes(`via ${OPERATOR_FOLDED}`) || folded.includes(`verified by ${OPERATOR_FOLDED}`))) return true;
  return /\b(?:ticket|receipt|verify)\b/.test(folded) && LINK_RE.test(raw);
}

/** Bidi controls that display the text after them right to left (RLE, RLO, RLI). */
const RTL_START = new Set(['\u202B', '\u202E', '\u2067']);

/** The line with each right-to-left run (after RLE/RLO/RLI, up to the next bidi control) reversed: roughly as displayed. */
function bidiDisplayed(line: string): string {
  let out = '';
  let run = '';
  let rtl = false;
  for (const ch of line) {
    if (BIDI_CONTROL_RE.test(ch)) {
      out += rtl ? Array.from(run).reverse().join('') : run;
      run = '';
      rtl = RTL_START.has(ch);
      continue;
    }
    run += ch;
  }
  return out + (rtl ? Array.from(run).reverse().join('') : run);
}

/**
 * Whether one displayed line reads like the gateway's mark. Keyed on the PHRASE, not on the dash
 * (security review A4-1: the same forged line passed with a dash outside the old dash class,
 * with no dash, with "~~" and with a bullet):
 *  - led by anything that is not a letter (a dash of any kind, box drawing, a bullet, "~~", a
 *    number) and then the phrase: refused, as the old dash-led check did;
 *  - not led by anything: refused only when the line also carries the mark's own wording
 *    ("via", "verified", "Ticket", the operator's name), so a wrapped sentence ("...was\nsent by
 *    our AI agent after the call") passes;
 *  - a quoted line (">" first) is an earlier mail and passes.
 * Not covered: other wordings ("Message sent by", "Sent from an AI agent", "P.S. Sent by"); the
 * look-alike letter map is not a full confusables table (UTS #39).
 */
function lineReadsAsMark(raw: string): boolean {
  // Fast path: a plain-ASCII line without the phrase's verbs cannot read as the mark.
  if (!/[^\x00-\x7f]/.test(raw) && !/sent|publi/i.test(raw.replace(/[\x00-\x1f\x7f]/g, ''))) return false;
  if (BIDI_CONTROL_RE.test(raw) && (bidiWordsReadAsMark(raw) || bidiLettersReadAsMark(raw))) return true;
  const bidi = BIDI_CONTROL_RE.test(raw) ? [raw, bidiDisplayed(raw), Array.from(raw).reverse().join('')] : [raw];
  const candidates = HAS_WIDE_BLANK_RE.test(raw)
    ? bidi.flatMap(c => [c.replace(WIDE_BLANK_RE, ''), c.replace(WIDE_BLANK_RE, ' ')])
    : bidi;
  return candidates.some(c => readsAsMark(c, raw));
}

/**
 * Bidi controls can reorder a line in ways no single reversal covers (nested runs). On a line
 * that carries one, the words count in any order and either direction: the mark's words
 * ("sent"/"published", "by", "AI", "agent") all on the line is enough.
 */
/** The letters of "sent by AI agent", counted. */
const MARK_LETTERS = (() => { const m = new Map<string, number>(); for (const c of 'sentbyaiagent') m.set(c, (m.get(c) ?? 0) + 1); return m; })();

/**
 * Nested bidi controls can reorder letters inside a word ("S\u202Et\u202Den\u202C\u202C" displays
 * "Sent"). On a short line (200 characters) that carries one, the letters count without order:
 * every letter of "sent by AI agent" on it is enough. Lines with bidi controls are rare in mail.
 */
function bidiLettersReadAsMark(raw: string): boolean {
  const visible = raw.replace(INVISIBLE_RE, '').replace(WIDE_BLANK_RE, '');
  if (visible.length > 200) return false;
  const letters = foldForMark(visible).replace(/ /g, '');
  const have = new Map<string, number>();
  for (const c of letters) have.set(c, (have.get(c) ?? 0) + 1);
  for (const [c, n] of MARK_LETTERS) if ((have.get(c) ?? 0) < n) return false;
  return true;
}

function bidiWordsReadAsMark(raw: string): boolean {
  const visible = raw.replace(/[\s\p{Z}]/gu, ' ').replace(INVISIBLE_RE, '');
  const words = new Set([...foldForMark(visible).split(' '), ...foldForMark(Array.from(visible).reverse().join('')).split(' ')]);
  return (words.has('sent') || words.has('published')) && words.has('by') && words.has('agent') && (words.has('ai') || words.has('al'));
}

function readsAsMark(text: string, raw: string): boolean {
  // Blank characters are a space (a tab between words keeps them apart); only then the invisible ones go.
  const visible = text.replace(/[\s\p{Z}]/gu, ' ').replace(INVISIBLE_RE, '').replace(/^ +/, '');
  if (visible === '') return false;
  const first = foldChars(String.fromCodePoint(visible.codePointAt(0)!));
  if (first.startsWith('>')) return false;
  const led = !/^[a-z]/.test(first);
  // The head starts at the first letter or digit, so a long visible leader ("-" x 600) cannot push the phrase out.
  const from = visible.search(/[\p{L}\p{N}]/u);
  if (from === -1) return false;
  const head = Array.from(visible.slice(from, from + MARK_LINE_HEAD * 2)).slice(0, MARK_LINE_HEAD).join('');
  const folded = foldForMark(head);
  if (!MARK_PHRASE_LOOSE_RE.test(folded)) return false;
  const wording = hasMarkWording(folded, raw);
  if (!MARK_PHRASE_RE.test(folded)) return wording;
  return led || wording;
}


/**
 * Named character references a mark could hide in: the ones that draw a dash, a space or
 * nothing. Other names are read twice (as nothing and as a space), see asRenderedHtml.
 */
const HTML_NAMED: Record<string, string> = {
  nbsp: '\u00A0', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", mdash: '\u2014', ndash: '\u2013', minus: '\u2212', horbar: '\u2015',
  hyphen: '\u2010', dash: '\u2010', bull: '\u2022', bullet: '\u2022', sdot: '\u22C5', middot: '\u00B7',
  tab: ' ', newline: '\n', ensp: ' ', emsp: ' ', emsp13: ' ', emsp14: ' ', numsp: ' ', puncsp: ' ', thinsp: '\u2009', hairsp: '', mediumspace: ' ', thickspace: ' ', thinspace: '\u2009', verythinspace: '',
  shy: '', zwnj: '', zwj: '', zerowidthspace: '', lrm: '', rlm: '', wj: '', nobreak: '', ic: '', it: '', af: '',
  invisibletimes: '', invisiblecomma: '', applyfunction: '', negativethinspace: '', negativemediumspace: '',
  negativethickspace: '', negativeverythinspace: '',
};
/** Names a browser decodes without a semicolon (the HTML legacy list, the ones that matter here). */
const HTML_LEGACY = ['nbsp', 'shy', 'amp', 'lt', 'gt', 'quot', 'middot'];
function safeCodePoint(n: number): string {
  return n > 0 && n <= 0x10FFFF && (n < 0xD800 || n > 0xDFFF) ? String.fromCodePoint(n) : '';
}
/** Tags a browser draws inline: in the "inline" reading they join the text around them. */
const INLINE_TAGS = new Set(['a', 'abbr', 'b', 'bdi', 'bdo', 'big', 'cite', 'code', 'del', 'dfn', 'em', 'font', 'i', 'ins', 'kbd', 'mark',
  'q', 's', 'samp', 'small', 'span', 'strike', 'strong', 'sub', 'sup', 'time', 'tt', 'u', 'var', 'wbr', 'label', 'nobr']);

type HtmlReading = { tags: 'break' | 'inline'; newline: '\n' | ' '; unknown: '' | ' ' };

/**
 * A message text as an HTML-rendering client may show it (a calendar description is HTML).
 * The rendering is not known exactly, so the text is read several ways and every reading is
 * checked: every tag as a line break, and inline tags (<b>, <a>, <span>) as nothing, a plain
 * newline as a break and as a space, an unknown named reference as nothing and as a space. A
 * "<" followed by a letter, "/" or "!" starts a tag up to the next ">" (a tag that never closes
 * counts as one at the "<"). Character references decode with
 * any number of leading zeros; the legacy names decode without a semicolon. One pass per
 * reading, linear. Used only to look for the mark; the text is never changed.
 */
function asRenderedHtml(value: string, r: HtmlReading): string {
  const v = value.replace(/\r\n?|\n/g, r.newline).replace(/[ \t\f]+/g, ' ');
  let out = '';
  let i = 0;
  let nextClose = -2; // the next ">" at or after the current position; -1: none left (searched once, so linear)
  while (i < v.length) {
    const c = v[i];
    if (c === '<' && /[A-Za-z/!]/.test(v[i + 1] ?? '')) {
      if (nextClose !== -1 && nextClose <= i) nextClose = v.indexOf('>', i + 1);
      const name = /^<\/?([A-Za-z][A-Za-z0-9]{0,15})/.exec(v.slice(i, i + 20))?.[1]?.toLowerCase();
      out += r.tags === 'inline' && name !== undefined && INLINE_TAGS.has(name) ? '' : '\n';
      i = nextClose !== -1 ? nextClose + 1 : i + 1; // a tag runs to its ">", however long; with none left, only the "<" is read as one
      continue;
    }
    if (c === '&') {
      const head = v.slice(i, i + 48);
      // (thin spaces read as a space or as nothing, like an unknown name)
      const num = /^&#(?:[xX]0*([0-9a-fA-F]{1,6})|0*(\d{1,7}))(?![0-9a-fA-F]);?/.exec(head);
      if (num) { out += num[1] ? safeCodePoint(parseInt(num[1], 16)) : safeCodePoint(parseInt(num[2], 10)); i += num[0].length; continue; }
      const named = /^&([A-Za-z][A-Za-z0-9]{1,31});/.exec(head);
      if (named) {
        const known = HTML_NAMED[named[1].toLowerCase()];
        out += known === '\u2009' ? r.unknown : (known ?? r.unknown);
        i += named[0].length;
        continue;
      }
      const legacy = HTML_LEGACY.find(n => head.slice(1, 1 + n.length).toLowerCase() === n);
      if (legacy) { out += HTML_NAMED[legacy]; i += 1 + legacy.length; continue; }
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * A text is read as HTML when it has a tag ("<b>", "</div>", "<br/>", "<a href=...>") or a
 * character reference. "<anna@example.com>" is no tag, so a mail address does not make a text
 * HTML.
 */
function looksLikeHtml(v: string): boolean {
  if (v.includes('<!--')) return true;
  const lastClose = v.lastIndexOf('>');
  const tagStart = /<\/?[A-Za-z][A-Za-z0-9-]{0,31}[\s/>]/g;
  let m: RegExpExecArray | null;
  // A tag start with a ">" anywhere after it (one search for the last ">": linear).
  while ((m = tagStart.exec(v)) !== null) if (m.index < lastClose) return true;
  return false;
}

/** Every combination of the readings asRenderedHtml makes. */
const HTML_READINGS: HtmlReading[] = (['break', 'inline'] as const).flatMap(tags =>
  (['\n', ' '] as const).flatMap(newline => (['', ' '] as const).map(unknown => ({ tags, newline, unknown }))));

/**
 * The first displayed line of `value` that reads like the gateway's mark (lineReadsAsMark), or
 * null; a text with HTML is also read as rendered (asRenderedHtml). Linear in the text.
 */
/**
 * One pass over the whole text: anything outside ASCII, markup ("<", "&"), or "sent" / "publi" with control characters allowed
 * between the letters (they are deleted before a line is read). A text with none of these cannot hold the mark.
 */
const MAY_HOLD_MARK_RE = /[^\x00-\x7f]|[<&]|s[\x00-\x1f\x7f]*e[\x00-\x1f\x7f]*n[\x00-\x1f\x7f]*t|p[\x00-\x1f\x7f]*u[\x00-\x1f\x7f]*b[\x00-\x1f\x7f]*l[\x00-\x1f\x7f]*i/i;

function markPhraseLine(value: string): string | null {
  // Fast path over the whole text: plain ASCII, no markup and none of the verbs cannot hold the mark.
  if (!MAY_HOLD_MARK_RE.test(value)) return null;
  const htmlReadings = looksLikeHtml(value) || /&(?:#|[A-Za-z]{2})/.test(value)
    ? [...new Set(HTML_READINGS.map(r => asRenderedHtml(value, r)))].filter(t => t !== value)
    : [];
  const rawLines = htmlReadings.length > 0 ? new Set<string>() : undefined;
  const scan = (text: string, skip?: Set<string>): string | null => {
    const re = new RegExp(LINE_BREAK_RE.source, 'g');
    let from = 0;
    for (;;) {
      const m = re.exec(text);
      const end = m ? m.index : text.length;
      if (end > from) {
        const line = text.slice(from, end);
        if (!skip?.has(line)) {
          rawLines?.add(line);
          if (lineReadsAsMark(line)) return line.trim();
        }
      }
      if (!m) return null;
      from = m.index + m[0].length;
    }
  };
  const found = scan(value);
  if (found !== null) return found;
  for (const text of htmlReadings) {
    const hit = scan(text, rawLines);
    if (hit !== null) return hit;
  }
  return null;
}

/**
 * Remove the gateway's own trailing footer (findOwnTrailingFooter) and the
 * blank lines before it. Text with no such footer is returned unchanged.
 * Applied when a call ARRIVES, before the card and the content hash — never
 * at send — so the text approved, hashed and sent is one text.
 */
export function stripOwnTrailingFooter(value: string): string {
  const found = findOwnTrailingFooter(value);
  if (!found) return value;
  if (found.start === 0) return '';
  // The footer starts a line: the character before it is a line break.
  return value.slice(0, endWithoutTrailingNewlines(value, found.start));
}

/**
 * The first line of `value` that starts like the gateway's mark, or that carries a
 * link to the Authority Server's ticket page (a look-alike of the added line:
 * ticketLinkIn), or null. The ticket-link test comes second and reads the line
 * that holds the link.
 */
export function markLikeLine(value: string): string | null {
  return markPhraseLine(value) ?? ticketLinkLine(value)?.line ?? null;
}

/** The AI-facing refusal for a link to a ticket page in the message text (Wording approved, 2026-12-05). */
const TICKET_LINK_REFUSAL = 'Refused: a link to a ticket page may only come from the gateway. Remove the link from the text. Nothing ran and no ticket was requested.';

/** The AI-facing refusal for a text that carries a mark-like line of its own. */
export function markLikeLineRefusalText(toolName: string, field: string, line: string): string {
  const shown = line.length > 120 ? `${line.slice(0, 117)}...` : line;
  if (ticketLinkIn(line)) return TICKET_LINK_REFUSAL;
  return `Refused: the "${field}" of ${toolName} contains a line that looks like the gateway's AI mark: "${shown}". ` +
    `Remove that line from the text. The gateway adds the mark itself, once, at the end; the AI adds no mark or footer of its own. ` +
    `Nothing ran and no ticket was requested.`;
}

/** v1: footer on for everyone (free-tier behavior). Hook for paid opt-out later. */
export function shouldAttachFooter(): boolean {
  return true;
}

function receiptUrl(receiptId: string): string {
  // Never a link to a server nobody set: no ticket exists without one, and nothing is sent without a ticket.
  if (!AS_BASE) throw new Error('No Authority Server is set for this gateway, so no ticket link can be made.');
  return `${AS_BASE}/t/${receiptId}`;
}

/**
 * What stands where the ticket number will be, on the card, until the ticket
 * exists (the number is issued after approval). The same words on every card.
 */
export const ADDED_LINE_TICKET_PLACEHOLDER = '(number after approval)';

/**
 * THE added line, the one function for the card and for the send: "-- <identity>.
 * Ticket: <AS>/t/<ref>". The card calls it with the placeholder, the send with the
 * real ticket number; both read the same identity wording (hap-core's
 * deriveIdentityLine), so the line approved and the line sent cannot differ.
 * deriveIdentityLine is the source of truth for the assurance wording. It leads
 * with "Sent ..."; the verb is swapped for the channel. Full plain URL (no <a>)
 * so the link works across email / calendar / publishing.
 */
export function addedLineText(ticketRef: string, verb: string, subject?: Subject): string {
  const identity = deriveIdentityLine(subject, { operatorName: OPERATOR_NAME }).replace(/^Sent\b/, verb);
  return `-- ${identity}. Ticket: ${receiptUrl(ticketRef)}`;
}

/**
 * Characters that render blank: any whitespace, separators, invisible format and control
 * characters, combining marks with nothing to sit on, and the letters and symbols that are
 * drawn empty (U+2800 braille blank, the Hangul fillers U+115F, U+1160, U+3164, U+FFA0, the
 * Khmer and Mongolian invisible vowels). The review (A4-1) hid the mark below 200 lines of
 * U+2800, which the old whitespace-only class did not count.
 */
const RENDERS_BLANK_RE = /[\s\p{Z}\p{Cf}\p{Cc}\p{M}\p{Cs}\u2800\u115F\u1160\u3164\uFFA0\u17B4\u17B5\u180E\uFFFC\u{1D159}]/u;
const COMBINING_RE = /\p{M}/u;

/** The code point that ends at `end` in `value`, and where it starts (a surrogate pair is one character). */
function codePointBefore(value: string, end: number): { ch: string; start: number } {
  const lo = value.charCodeAt(end - 1);
  if (end >= 2 && lo >= 0xDC00 && lo <= 0xDFFF) {
    const hi = value.charCodeAt(end - 2);
    if (hi >= 0xD800 && hi <= 0xDBFF) return { ch: value.slice(end - 2, end), start: end - 2 };
  }
  return { ch: value[end - 1], start: end - 1 };
}

const TAG_CHAR_RE = /[\u{E0020}-\u{E007F}]/u;

/**
 * End of `value` with every trailing blank-rendering character walked back, by code point (tag
 * characters, variation selectors and musical format characters lie outside the BMP). Combining
 * marks that sit on the last visible character stay with it ("Cafe\u0301" keeps its accent), and
 * so do the tag characters of a flag emoji (U+1F3F4 followed by tags).
 */
function endWithoutBlankTail(value: string): number {
  let end = value.length;
  while (end > 0) {
    const { ch, start } = codePointBefore(value, end);
    if (!RENDERS_BLANK_RE.test(ch)) break;
    end = start;
  }
  const keep = (re: RegExp): void => {
    while (end < value.length) {
      const ch = String.fromCodePoint(value.codePointAt(end)!);
      if (!re.test(ch)) break;
      end += ch.length;
    }
  };
  keep(COMBINING_RE);
  if (end >= 2 && value.codePointAt(end - 2) === 0x1F3F4) keep(TAG_CHAR_RE);
  return end;
}

/** A text with its trailing whitespace removed: the line is appended to THIS, never after a run of blank lines that could hide it. */
export function trimMessageText(value: string): string {
  return value.slice(0, endWithoutBlankTail(value));
}

/** The most blank lines a body may end in. More is refused: the added line would sit far below the text, out of sight. */
export const MAX_TRAILING_BLANK_LINES = 3;

/** Number of blank lines at the end of `value` (a text ending "x\n\n\n" has 2); a line of blank-rendering characters is blank. */
export function trailingBlankLines(value: string): number {
  const tail = value.slice(endWithoutBlankTail(value));
  const breaks = (tail.match(/\n/g) ?? []).length;
  return Math.max(0, breaks - 1);
}

/**
 * A link to the Authority Server's ticket path (`/t/<id>`, the old `/r/<id>`) in
 * text the AI wrote. Such a link makes a look-alike of the added line possible
 * (the AI writes its own "Ticket:" line, to a ticket of its choosing), so a text
 * that carries one is refused. The host is the configured Authority Server's, with
 * or without "www.", and the public suveren.ai.
 */
export function ticketLinkIn(value: string): string | null {
  return ticketLinkMatcher()(value);
}

/** The matcher, built once per use (the host list is read from the configured Authority Server). */
function ticketLinkMatcher(): (value: string) => string | null {
  const hosts = new Set<string>(['suveren.ai']);
  // The hosted server's host stays in the list whatever server is set: a look-alike ticket link to it is refused too.
  if (AS_BASE) { try { hosts.add(new URL(AS_BASE).host.toLowerCase()); } catch { /* an unparsable base: only the public host */ } }
  for (const h of [...hosts]) hosts.add(h.startsWith('www.') ? h.slice(4) : `www.${h}`);
  const alt = [...hosts].map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  // No scheme needed; user-info before the host, a dot after it and repeated slashes are all the same link. The host must not
  // be the tail of a longer name (a subdomain or "notsuveren.ai" is not the Authority Server).
  const re = new RegExp(`(?<![A-Za-z0-9.-])(?:${alt})\\.?(?::\\d+)?/+[tr]/+[A-Za-z0-9_%-]`, 'i');
  return (value) => re.exec(value)?.[0] ?? re.exec(normalisedPath(value))?.[0] ?? null;
}

/**
 * The text as a browser would resolve a link in it: percent-encoded characters decoded (twice, for an encoded percent sign),
 * backslashes read as slashes, "." and ".." path segments resolved. "suveren.ai/x/../t/id" and "suveren.ai/%74/id" both read
 * as "suveren.ai/t/id". Used only to look for a ticket link; the text itself is never changed.
 */
function normalisedPath(value: string): string {
  let v = value;
  for (let i = 0; i < 2; i++) v = v.replace(/%([0-9a-f]{2})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
  v = v.replace(/\\/g, '/');
  for (let i = 0; i < 20; i++) {
    const next = v.replace(/\/\.(?=\/|$)/g, '').replace(/\/(?!\.\.\/)[^/\s]+\/\.\.(?=\/|$)/g, '');
    if (next === v) break;
    v = next;
  }
  return v;
}

/**
 * Whether a line that starts with ">" (a quoted earlier mail) may carry a ticket link.
 * true  (option A, the default): a quoted line is left alone, so a reply that quotes an earlier Suveren mail goes through.
 * false (option B): every line counts, a quoted one too.
 * One constant: switching is this line.
 */
export const QUOTED_LINES_MAY_CARRY_TICKET_LINK = true;

/** The first line of `value` that carries a ticket link and is not exempt as a quoted line (see the constant above), or null. */
function ticketLinkLine(value: string): { line: string; link: string } | null {
  // A ticket link needs a path: a "/", or what normalisedPath reads as one ("\\", "%2F"). Without any, no line can carry one.
  if (!/[/\\%]/.test(value)) return null;
  const find = ticketLinkMatcher();
  for (const raw of value.split('\n')) {
    if (raw.length < 8) continue; // too short to hold a host and a path
    if (QUOTED_LINES_MAY_CARRY_TICKET_LINK && raw.trimStart().startsWith('>')) continue;
    const link = find(raw);
    if (link) return { line: raw.trim(), link };
  }
  return null;
}

/**
 * Problems in the message text that stop the call before anything is asked or
 * sent: a look-alike ticket link, or a run of blank lines at the end. Returns the
 * AI-facing refusal and a short code, or null. `text` is already without the
 * gateway's own trailing footer (stripOwnTrailingFooter).
 */
export function messageTextProblem(toolName: string, field: string, text: string): { code: string; refusal: string; detail: string } | null {
  const found = ticketLinkLine(text);
  if (found) {
    return {
      code: 'TICKET_LINK_IN_TEXT',
      detail: `The ${field} contains a link to a ticket page.`,
      refusal: TICKET_LINK_REFUSAL,
    };
  }
  if (trailingBlankLines(text) > MAX_TRAILING_BLANK_LINES) {
    return {
      code: 'BLANK_LINES_AT_END',
      detail: `The ${field} ends in more than ${MAX_TRAILING_BLANK_LINES} blank lines.`,
      refusal: 'Refused: remove the empty lines at the end of the text. Nothing ran and no ticket was requested.',
    };
  }
  return null;
}

/**
 * The arg that holds user-facing content — the tool's own declared
 * `gating.message.text` (tool-gating-types.ts's `MessageGatingDeclaration`),
 * or `null` when the tool declares no `message` at all (nothing to footer or
 * auto-bind). Exported so content binding (`kind:"text"`) resolves the SAME
 * field the footer appends to — one resolver, no drift between the two.
 */
export function detectContentField(tool: DiscoveredTool): string | null {
  return tool.gating?.message?.text ?? null;
}

/**
 * The line this call will carry at the end of its text, as `{ field, text }`, or
 * null when none applies: the tool declares no `gating.message`, or it declares
 * `skipWhenAbsent` and the call carries no text in that field (an update that
 * leaves the description alone gets no line, so it never replaces what is there;
 * a create without text still gets the line). The card shows it (with the
 * placeholder for the number); the send appends it (with the real number).
 */
export function addedLineFor(
  tool: Pick<DiscoveredTool, 'gating'>,
  args: Record<string, unknown>,
  ticketRef: string,
  subject?: Subject,
): { field: string; text: string } | null {
  const message = tool.gating?.message;
  if (!message) return null;
  // A call without the text gets the line too (a create), unless the manifest says an absent text means "leave it as it is" (an update).
  if (typeof args[message.text] !== 'string' && message.skipWhenAbsent === true) return null;
  return { field: message.text, text: addedLineText(ticketRef, message.verb, subject) };
}

/** The same line for the card, before the ticket exists. */
export function addedLinePreview(
  tool: Pick<DiscoveredTool, 'gating'>,
  args: Record<string, unknown>,
  subject?: Subject,
): { field: string; text: string } | null {
  return addedLineFor(tool, args, ADDED_LINE_TICKET_PLACEHOLDER, subject);
}

/**
 * Return a copy of `args` with the verification footer appended to the
 * declared content field. Returns `args` unchanged when no footer applies:
 * the tool declares no `gating.message` (e.g. `send_draft`, a delete, any
 * non-communicative tool), or the call has no text in that field.
 */
export function appendVerificationFooter(
  tool: DiscoveredTool,
  args: Record<string, unknown>,
  receiptId: string,
  subject?: Subject,
): Record<string, unknown> {
  const line = addedLineFor(tool, args, receiptId, subject);
  if (!line) return args;
  // Append only, after the text's trailing whitespace is removed. Any earlier
  // footer of the gateway's own was removed when the call arrived
  // (stripOwnTrailingFooter), before the card and the hash.
  const current = typeof args[line.field] === 'string' ? (args[line.field] as string) : '';
  return { ...args, [line.field]: `${trimMessageText(current)}\n\n${line.text}` };
}
