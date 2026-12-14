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
 * A line that starts like the gateway's mark, at the start of a line:
 * optionally any whitespace or invisible format characters (NBSP, ZWSP, BOM,
 * …), then a run of any dash (-, --, ---, hyphen, figure/en/em dash,
 * horizontal bar, minus sign, small and full-width forms), then "Sent by" or
 * "Published by" and, later on that line, "AI agent" — case-insensitive. A
 * quoted line ("> -- Sent by …") does not match. Ordinary text with a dash
 * ("-- see below", "— Anna") does not either.
 *
 * The leading class excludes the line break, so one line is examined at a
 * time (no scan across a run of blank lines).
 */
const MARK_LIKE_LINE_RE =
  /^[\p{Z}\p{Cf}\t\v\f\r]*[-\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]+[\p{Z}\p{Cf}\t\v\f\r]*(?:sent|published)[\p{Z}\p{Cf}\t\v\f\r]+by\b[^\n]*?\bAI[\p{Z}\p{Cf}\t\v\f\r]+agent[^\n]*$/imu;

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
  const m = MARK_LIKE_LINE_RE.exec(value);
  if (m) return m[0].trim();
  return ticketLinkLine(value)?.line ?? null;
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

/** Characters that read as blank at the end of a text: any whitespace, separators, invisible format characters. */
const BLANK_CHAR_RE = /[\s\p{Z}\p{Cf}]/u;

/** End of `value` with every trailing blank character (incl. invisible ones) walked back. */
function endWithoutBlankTail(value: string): number {
  let end = value.length;
  while (end > 0 && BLANK_CHAR_RE.test(value[end - 1])) end--;
  return end;
}

/** A text with its trailing whitespace removed: the line is appended to THIS, never after a run of blank lines that could hide it. */
export function trimMessageText(value: string): string {
  return value.slice(0, endWithoutBlankTail(value));
}

/** The most blank lines a body may end in. More is refused: the added line would sit far below the text, out of sight. */
export const MAX_TRAILING_BLANK_LINES = 3;

/** Number of blank lines at the end of `value` (a text ending "x\n\n\n" has 2). */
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
