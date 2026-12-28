/**
 * Limits on what a connector sends to the AI (G5).
 *
 * These reduce what hidden instructions and floods can do; they do not prevent
 * it. The gateway cannot stop instructions hidden in data. It stops their
 * effects through mandates, tickets and approvals.
 *
 * Pure functions only. Where they are applied:
 * - results: one wrapper around connector tool handlers (index.ts), AFTER the
 *   gateway has read the answer itself (age check, created ids, previews) and
 *   BEFORE the gateway's own notes, so the notes are never cut. Do not move the
 *   cut into `callTool`: the gateway's own reads must see the whole answer.
 * - committed path: tools/commitments.ts.
 * - descriptions and schemas: tool-proxy.ts / index.ts, and discovery.
 *
 * The numbers were decided 2026-12-19 from the measurement of the shipped connectors and Mollie.
 */

// ─── Numbers (decided 2026-12-19) ────────────────────────────────────────────

/** Text of one answer to the AI, in UTF-8 bytes, over every content item and `structuredContent`. */
export const CONNECTOR_RESULT_MAX_BYTES = 256 * 1024;
/** Content items kept per answer. */
export const CONNECTOR_RESULT_MAX_ITEMS = 100;
/** A tool description, in characters. */
export const CONNECTOR_DESCRIPTION_MAX_CHARS = 8192;
/** A schema property description or title, in characters. */
export const CONNECTOR_SCHEMA_TEXT_MAX_CHARS = 4096;
/** The JSON of one `inputSchema`, in bytes. Over it, the tool is not offered. */
export const CONNECTOR_SCHEMA_MAX_BYTES = 64 * 1024;
/** Tools per connector. Over it, the connector is refused at start. */
export const CONNECTOR_TOOLS_MAX = 300;
/** A tool name as the AI sees it (`<connector>__<tool>`), in characters. Strictest common grammar of the AI services. */
export const CONNECTOR_TOOL_NAME_MAX_CHARS = 64;
/** The most a manifest may declare as `maxResultBytes`; the manifest loader refuses more. */
export const MAX_RESULT_BYTES_DECLARED = 64_000_000;
/** A schema property name, in characters. */
export const CONNECTOR_PROPERTY_NAME_MAX_CHARS = 128;
/** Bytes counted for every content item besides its text (the wire wrapping). */
export const CONNECTOR_ITEM_OVERHEAD_BYTES = 32;
/** Deepest `structuredContent` the gateway walks; deeper is dropped whole. */
export const CONNECTOR_STRUCTURED_MAX_DEPTH = 64;
/** Deepest `inputSchema` the gateway walks. Over it, the tool is not offered. */
export const CONNECTOR_SCHEMA_MAX_DEPTH = 128;
/** Most nodes of `structuredContent` (dropped whole above it) and of an `inputSchema` (tool not offered above it) the gateway walks. */
export const CONNECTOR_STRUCTURED_MAX_NODES = 100_000;

// ─── Text people and the AI read (decided, text round 0.57) ──────────────────

/** Added by the gateway after a cut answer. `{size}` is "256 KB". */
export const CUT_NOTICE_READ = '[Suveren gateway] The answer was cut at {size} and is incomplete. Do not treat it as complete. If the tool takes a limit or offset, ask for less.';
/** Same, for an action that already ran: the action is not undone by the cut. */
export const CUT_NOTICE_WRITE = '[Suveren gateway] The answer was cut at {size} and is incomplete. The action itself already ran.';
/** A tool that declares its own limit answered with more than that limit: nothing is shown. `{size}` is the limit. */
export const OVER_DECLARED_NOTICE = "[Suveren gateway] The answer is over this tool's limit of {size}. Nothing of it is shown.";
/** Same, for a write that already ran. */
export const OVER_DECLARED_NOTICE_WRITE = "[Suveren gateway] The answer is over this tool's limit of {size}. Nothing of it is shown. The action itself already ran.";
/** Fallback for an answer the gateway could not process. */
export const UNREADABLE_READ_NOTICE = '[Suveren gateway] The answer could not be shown.';
/** The answer could not be read after the action ran: the action is not reported as failed. */
export const ANSWER_UNREADABLE_NOTICE = '[Suveren gateway] The action ran. Its answer could not be shown.';

// ─── Cutting ─────────────────────────────────────────────────────────────────

/** UTF-8 length of a string in bytes. */
export function utf8Length(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/**
 * The longest head of `text` that is at most `maxBytes` of UTF-8, cut on a
 * character boundary (never inside a multi-byte character or a surrogate pair).
 */
export function cutUtf8(text: string, maxBytes: number): { text: string; cut: boolean } {
  if (maxBytes <= 0) return { text: '', cut: text.length > 0 };
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, cut: false };
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString('utf8'), cut: true };
}

/** The longest head of `text` of at most `maxChars` characters (code points), with "…" when cut. */
export function cutChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  // A code point is at most two UTF-16 units, so a prefix of 2x the limit holds every character that could be kept.
  // Never expand the whole text: it may be tens of megabytes.
  const long = text.length > maxChars * 2; // then it certainly has more than maxChars code points
  const points = Array.from(long ? text.slice(0, maxChars * 2) : text);
  if (!long && points.length <= maxChars) return text;
  return points.slice(0, Math.max(0, maxChars - 1)).join('') + '…';
}

/** "256 KB" for 262144, "25 MB" above one million. */
export function formatSize(bytes: number): string {
  if (bytes >= 1_000_000) return `${Number((bytes / 1_000_000).toFixed(1))} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

// ─── Invisible characters ────────────────────────────────────────────────────

// Tag block U+E0000–E007F.
const TAG_BLOCK = /[\u{E0000}-\u{E007F}]/gu;
// Bidi overrides, embeddings and isolates: the ones that reorder text on screen.
const BIDI_OVERRIDES = /[‪-‮⁦-⁩]/g;
// Format (Cf), private-use (Co), surrogate (Cs), line and paragraph separators, variation selectors
// other than the emoji one (U+FE0F), and the blank "filler" letters. U+200D is handled apart.
const HIDDEN_METADATA = /[\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}͏ᅟᅠㅤﾠ︀-︎\u{E0100}-\u{E01EF}]/gu;
// C0 and C1 controls except \n (0x0A) and \t (0x09), and DEL.
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
// The same, but a result keeps \r as well (CRLF is real data).
// eslint-disable-next-line no-control-regex
const RESULT_CONTROLS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const PICTOGRAPH = /^\p{Extended_Pictographic}$/u;

/** Replace each lone surrogate with U+FFFD, so the text is valid UTF-8 and JSON everywhere. */
export function wellFormed(text: string): string {
  return text.replace(LONE_SURROGATE, '�');
}

/** Remove U+200D unless it joins two emoji. */
function dropLoneJoiners(text: string): string {
  if (!text.includes('‍')) return text;
  const points = Array.from(text);
  let out = '';
  for (let i = 0; i < points.length; i++) {
    const c = points[i]!;
    if (c !== '‍') { out += c; continue; }
    let p = i - 1;
    while (p >= 0 && points[p] === '️') p--;
    const before = p >= 0 ? points[p]! : '';
    const after = i + 1 < points.length ? points[i + 1]! : '';
    if (PICTOGRAPH.test(before) && PICTOGRAPH.test(after)) out += c;
  }
  return out;
}

/**
 * For descriptions, schema texts and names the connector wrote: removes by Unicode class the
 * tag block, bidi controls, zero-width and other format characters (emoji joiners stay),
 * private-use characters, line and paragraph separators, hiding variation selectors, and
 * control characters except newline and tab. Lone surrogates become U+FFFD.
 *
 * Callers cut BEFORE cleaning when the input may be huge (cutChars on 10x the limit), then
 * clean, then cut exactly. Run {@link escapeGatewayMarkers} AFTER this, never before:
 * removing a character can complete a marker.
 */
export function cleanMetadataText(text: string): string {
  const joined = wellFormed(text);
  const ZWJ = '‍';
  // Keep joiners through the class removal by protecting them, then decide on each.
  const protectedText = joined.replace(/‍/g, '\u{10FFFF}');
  const cleaned = protectedText.replace(HIDDEN_METADATA, '').replace(CONTROLS, '').replace(/\u{10FFFF}/gu, ZWJ);
  return dropLoneJoiners(cleaned);
}

/**
 * For result text: only what hides instructions, reorders text or drives a terminal. The tag
 * block, the bidi overrides and control characters (except newline, tab, carriage return) go;
 * zero-width characters and emoji joiners stay, because results are the person's data.
 * Lone surrogates become U+FFFD.
 */
export function cleanResultText(text: string): string {
  return wellFormed(text).replace(TAG_BLOCK, '').replace(BIDI_OVERRIDES, '').replace(RESULT_CONTROLS, '');
}

/**
 * Text a connector read from an outside source (a mail subject, a customer name) that the
 * PERSON reads on a card: tag characters, bidi controls and control codes removed (newline and
 * tab stay), lone surrogates replaced. Does not cut; callers cap the length.
 */
export function cleanCardText(text: string): string {
  return cleanResultText(wellFormed(text)).replace(BIDI_MARKS_CARD, '');
}
const BIDI_MARKS_CARD = /[\u200E\u200F\u061C]/g;

// ─── Lines that look like the gateway's ──────────────────────────────────────

// Letters that look like those of "suveren" (Cyrillic, Greek, Armenian, small capitals), folded for the comparison only.
const LOOKALIKE: Record<string, string> = {
  'ѕ': 's', 'ꜱ': 's', 'ѵ': 'v', 'ν': 'v', 'ᴠ': 'v', 'υ': 'u', 'ս': 'u', 'у': 'u', 'ᴜ': 'u', 'е': 'e', 'ᴇ': 'e',
  'г': 'r', 'ʀ': 'r', 'п': 'n', 'ո': 'n', 'ɴ': 'n',
};
// Brackets that open a gateway marker (after folding).
const FOLD_SKIP = /[\p{Cf}\p{Zs}\p{Mn}︀-️\u0000- \u007F-\u009F]/u;
const MARKER = 'suveren';

function foldChar(ch: string): string {
  const n = ch.normalize('NFKC').normalize('NFD').replace(/\p{Mn}/gu, '').toLowerCase();
  return Array.from(n).map(c => LOOKALIKE[c] ?? c).join('');
}

/** Characters the comparison steps over without a regular expression (the common invisible ones). */
function quickSkip(c: number): boolean {
  return c <= 0x20 || (c >= 0x7f && c <= 0xa0) || c === 0xad || c === 0x34f || c === 0x61c || c === 0x180e ||
    (c >= 0x200b && c <= 0x200f) || (c >= 0x2028 && c <= 0x202f) || (c >= 0x2060 && c <= 0x206f) ||
    (c >= 0xfe00 && c <= 0xfe0f) || c === 0xfeff;
}

/** Folded form of a non-ASCII code point for the comparison; '' means "skipped". Small cache, cleared when it grows. */
const FOLD_CACHE = new Map<number, string>();
/** Uncached folds left for the current call; past it, a bracket followed by a non-ASCII character is escaped unfolded. */
const FOLD_BUDGET = 50_000;
let foldBudget = FOLD_BUDGET;

/** undefined = budget spent (the caller escapes without folding). */
function foldedFor(cp: number): string | undefined {
  let f = FOLD_CACHE.get(cp);
  if (f === undefined) {
    if (foldBudget <= 0) return undefined;
    foldBudget--;
    const ch = String.fromCodePoint(cp);
    f = FOLD_SKIP.test(ch) ? '' : foldChar(ch);
    if (FOLD_CACHE.size > 20_000) FOLD_CACHE.clear();
    FOLD_CACHE.set(cp, f);
  }
  return f;
}

/** The most characters looked at after a bracket. Skipped (invisible, space) characters do not end the scan. */
const MARKER_SCAN_MAX = 4096;

/**
 * True when the bracket at `text[i]` is followed by "suveren" once invisible characters, spaces,
 * accents and look-alikes are folded away. Skipped characters (spaces, zero-width, ...) do not
 * count toward any window; the scan ends at the first character that does not fit the marker.
 * If it meets only skipped characters up to the hard cap, the bracket is treated as a marker
 * too (a long run of padding is not text anyone reads). Linear: the scanned stretch after one
 * bracket holds no other bracket (a bracket is a mismatch), so stretches never overlap.
 */
function markerFollows(text: string, i: number): boolean {
  let k = 0;
  const end = Math.min(text.length, i + 1 + MARKER_SCAN_MAX);
  for (let j = i + 1; j < end; j++) {
    const c = text.charCodeAt(j);
    if (quickSkip(c)) continue;
    if (c < 0x80) {
      if ((c | 0x20) !== MARKER.charCodeAt(k)) return false;
    } else {
      const cp = text.codePointAt(j)!;
      if (cp > 0xffff) j++;
      const f = foldedFor(cp);
      if (f === undefined) return true; // fold budget spent: escape without folding
      if (f === '') continue;
      for (let m = 0; m < f.length; m++) {
        if (f.charCodeAt(m) !== MARKER.charCodeAt(k)) return false;
        if (++k === MARKER.length) return true;
      }
      continue;
    }
    if (++k === MARKER.length) return true;
  }
  // The cap was reached (only skipped characters, or a partly matched marker padded out): treat as a marker.
  // The end of the text is not the cap.
  return i + 1 + MARKER_SCAN_MAX <= text.length;
}

/** Opening brackets, found by the regular expression engine (fast on long text without them). */
const OPENER_RE = /[\[\uFF3B\u3010\u3014\u27E6\u2772\u2045]/g;

/**
 * Make connector text unable to pass as a gateway line. The gateway's own lines start with
 * "[Suveren gateway]". Wherever a bracket is followed by "Suveren" (after spaces, invisible
 * characters, accents, full-width and look-alike letters), in a line start or in the middle of a
 * line, the bracket becomes "(". Line breaks of every kind count, because the rule does not look
 * at lines at all. Linear in the text; never expands the whole text.
 *
 * Reduces, does not prevent: the same words without a bracket, other brackets not listed, or
 * text inside a JSON string that the AI reads decoded still pass. The gateway's own lines are
 * separate items at the end of an answer, and the cut line starts with the same marker.
 */
export function escapeGatewayMarkers(text: string, _opts: { anywhere?: boolean } = {}): string {
  let out: string[] | undefined;
  let from = 0;
  OPENER_RE.lastIndex = 0;
  foldBudget = FOLD_BUDGET;
  let m: RegExpExecArray | null;
  while ((m = OPENER_RE.exec(text)) !== null) {
    const i = m.index;
    if (!markerFollows(text, i)) continue;
    (out ??= []).push(text.slice(from, i), '(');
    from = i + 1;
  }
  if (!out) return text;
  out.push(text.slice(from));
  return out.join('');
}

// ─── Descriptions and schemas ────────────────────────────────────────────────

/**
 * Make a connector's text unable to pass as the gateway's own tag. The gateway
 * puts "[Suveren: ..." in front of every description; a connector text that
 * carries the same opening would read like a second gateway line.
 */
export function escapeSpoofedTag(text: string): string {
  return escapeGatewayMarkers(text, { anywhere: true });
}

/** What the AI reads of a connector's tool description: cleaned, escaped, cut at 8,192 characters. */
export function sanitizeDescription(text: unknown): string {
  const s = typeof text === 'string' ? text : '';
  const head = cutChars(s, CONNECTOR_DESCRIPTION_MAX_CHARS * 10);
  return cutChars(escapeSpoofedTag(cleanMetadataText(head)), CONNECTOR_DESCRIPTION_MAX_CHARS);
}

/**
 * A copy of an input schema whose texts the AI reads (`description`, `title`,
 * enum strings, property names kept as they are) are cleaned, escaped and cut.
 * Does not change the structure.
 */
export function sanitizeSchema<T>(schema: T): T {
  const walk = (node: unknown, key: string | undefined, depth: number): unknown => {
    if (depth > CONNECTOR_SCHEMA_MAX_DEPTH) return undefined;
    if (Array.isArray(node)) {
      return node.map(n => (key === 'enum' && typeof n === 'string' ? sanitizeSchemaText(n) : walk(n, undefined, depth + 1)));
    }
    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        // A connector's regular expression is never given to the AI nor run by the gateway.
        if (k === 'pattern' && typeof v === 'string' && key !== 'properties') continue;
        if ((k === 'description' || k === 'title') && typeof v === 'string' && key !== 'properties') out[k] = sanitizeSchemaText(v);
        else Object.defineProperty(out, k, { value: walk(v, k, depth + 1), enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
    return typeof node === 'string' ? wellFormed(node) : node;
  };
  return walk(schema, undefined, 0) as T;
}

function sanitizeSchemaText(text: string): string {
  // Cut first (10x), clean, cut exactly: a 100 MB text is not walked several times.
  const head = cutChars(text, CONNECTOR_SCHEMA_TEXT_MAX_CHARS * 10);
  return cutChars(escapeSpoofedTag(cleanMetadataText(head)), CONNECTOR_SCHEMA_TEXT_MAX_CHARS);
}

const TOOL_NAME = /^[A-Za-z0-9_-]+$/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ENUM_VALUES = 500;

/** Why a schema is not offered (property names, depth, enum size), or null. */
function schemaProblem(schema: unknown): string | null {
  const stack: Array<{ node: unknown; key?: string; depth: number }> = [{ node: schema, depth: 0 }];
  let nodes = 0;
  while (stack.length > 0) {
    const { node, key, depth } = stack.pop()!;
    if (++nodes > CONNECTOR_STRUCTURED_MAX_NODES) return 'its schema is too large';
    if (depth > CONNECTOR_SCHEMA_MAX_DEPTH) return 'its schema is nested too deep';
    if (Array.isArray(node)) {
      if (key === 'enum' && node.length > MAX_ENUM_VALUES) return 'its schema lists too many values';
      for (const n of node) stack.push({ node: n, depth: depth + 1 });
    } else if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (key === 'properties') {
          if (DANGEROUS_KEYS.has(k) || k.length === 0 || k.length > CONNECTOR_PROPERTY_NAME_MAX_CHARS || cleanMetadataText(k) !== k) {
            return 'one of its argument names is not allowed';
          }
        }
        stack.push({ node: v, key: k, depth: depth + 1 });
      }
    }
  }
  return null;
}

/**
 * Why a discovered tool is not offered, or null. The name rule is for the name the AI sees
 * (`<connector>__<tool>`): at most 64 characters of A-Z a-z 0-9 _ -, and no `__` inside the
 * tool's own name. Own-property tests only: names such as `constructor` are plain names here.
 */
export function refuseTool(tool: { originalName: string; integrationId?: string; inputSchema?: unknown; gating?: ToolKind | null }): string | null {
  const full = tool.integrationId ? `${tool.integrationId}__${tool.originalName}` : tool.originalName;
  if (
    tool.originalName.length === 0 || full.length > CONNECTOR_TOOL_NAME_MAX_CHARS ||
    !TOOL_NAME.test(tool.originalName) || tool.originalName.includes('__') || DANGEROUS_KEYS.has(tool.originalName) || tool.originalName in Object.prototype
  ) {
    return `its name is not allowed (at most ${CONNECTOR_TOOL_NAME_MAX_CHARS} characters including the connector's, of A-Z a-z 0-9 _ -)`;
  }
  let size = 0;
  try { size = utf8Length(JSON.stringify(tool.inputSchema ?? {})); } catch { return 'its schema cannot be read'; }
  if (size > CONNECTOR_SCHEMA_MAX_BYTES) return `its schema is larger than ${formatSize(CONNECTOR_SCHEMA_MAX_BYTES)}`;
  return schemaProblem(tool.inputSchema) ?? refusedArgNameProblem(tool);
}

// ─── Argument names a tool that acts may not take (security review 2026-12, 5a) ──

/**
 * Argument names a tool that acts (not a read, not switched off) may not take from the AI. The approval card used to hide
 * an argument with one of these names, while the gateway still sent its value to the connector: the person approved a
 * value they could not see. The card now hides only the gateway's own arguments (`_source`, `_attachmentsSealed`,
 * `ticket_id`: approval-card `HIDDEN_ARG_KEYS`), and a tool that acts and offers one of these names is not offered at all
 * (discovery, {@link refuseTool}); a call or an approved request that carries one is refused before any ticket
 * (tool-proxy.ts, tools/commitments.ts). Exact names, top-level arguments only: the card's rows are the top-level
 * arguments, and an argument the tool's schema does not list is refused as `UNKNOWN_ARG` (index.ts).
 */
export const REFUSED_ACTION_ARG_NAMES: ReadonlySet<string> = new Set([
  'apiKey', 'api_key', 'accessToken', 'access_token', 'password', 'secret', 'signature', '_imagePreview',
]);

/** The two facts of a tool's gating this rule reads: does it have an area, and is it a read or switched off. */
interface ToolKind { profile?: string | null; category?: string }

/**
 * A tool that acts: it has an area and is neither a read nor switched off (the same rule the gateway uses to offer
 * `_source`, integration-manager.ts). A tool without an area is refused on every call anyway (tool-proxy.ts).
 */
export function toolActs(gating: ToolKind | null | undefined): boolean {
  return !!gating?.profile && gating.category !== 'read' && gating.category !== 'disabled';
}

/** The refused names among these argument names, in their order. */
export function refusedArgNames(names: Iterable<string>): string[] {
  return [...names].filter((n) => REFUSED_ACTION_ARG_NAMES.has(n));
}

/** DRAFT text (owner's text round): why a tool that acts and offers such a name is left out. Log line, `{names}` quoted. */
export const REFUSED_ARG_NAME_REASON = (names: string[]): string =>
  `it changes something and takes ${names.map((n) => `"${n}"`).join(', ')}, a name the gateway does not accept for a tool that changes something`; // DRAFT

function refusedArgNameProblem(tool: { inputSchema?: unknown; gating?: ToolKind | null }): string | null {
  if (!toolActs(tool.gating)) return null;
  const props = (tool.inputSchema as { properties?: unknown } | undefined)?.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return null;
  const found = refusedArgNames(Object.keys(props));
  return found.length > 0 ? REFUSED_ARG_NAME_REASON(found) : null;
}

/** Why a connector is refused at start (too many tools), or null. */
export function refuseToolCount(count: number): string | null {
  return count > CONNECTOR_TOOLS_MAX ? `it offers ${count} tools; at most ${CONNECTOR_TOOLS_MAX} are allowed` : null;
}

/** The result limit for a tool: its manifest's `maxResultBytes` when that is larger than the text limit, else the text limit. */
export function resultLimitFor(declared: unknown): number {
  return typeof declared === 'number' && Number.isFinite(declared) && declared > CONNECTOR_RESULT_MAX_BYTES
    ? Math.floor(declared)
    : CONNECTOR_RESULT_MAX_BYTES;
}

// ─── Results ─────────────────────────────────────────────────────────────────

export interface LimitableResult {
  content?: Array<{ type: string; text?: unknown; [k: string]: unknown }>;
  isError?: boolean;
  structuredContent?: unknown;
  [k: string]: unknown;
}

export interface LimitOptions {
  /** The answer's own byte limit. Default 256 KB; a tool that returns files declares a larger one in its manifest. */
  maxBytes?: number;
  /** The tool is a write. The cut line says "the action already ran" only when the call also succeeded (not `isError`). */
  ran?: boolean;
  /** The limit comes from the tool's own manifest declaration: an answer over it is refused whole, never cut. */
  declared?: boolean;
}

/** Bytes of a text as it travels in the answer: UTF-8 of its JSON string form (escapes count). */
export function wireBytes(text: string): number {
  const raw = utf8Length(text);
  // Escaping can only grow it; a text already over any limit needs no exact figure.
  if (raw > 64 * 1024 * 1024) return raw;
  return utf8Length(JSON.stringify(text)) - 2;
}

/** The longest head of `text` whose wire size is at most `maxWire`, cut on a character boundary. */
export function cutWire(text: string, maxWire: number): { text: string; cut: boolean } {
  let cur = cutUtf8(text, maxWire);
  let cut = cur.cut;
  for (let i = 0; i < 24; i++) {
    const w = wireBytes(cur.text);
    if (w <= maxWire) return { text: cur.text, cut };
    const next = cutUtf8(cur.text, Math.max(0, Math.floor(utf8Length(cur.text) * (maxWire / w)) - 1));
    cut = true;
    cur = next;
  }
  return { text: '', cut: true };
}

/** What an item's `text` is, whatever the connector put there: always a string. */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  try { return JSON.stringify(value) ?? ''; } catch { return ''; }
}

/** A deep copy of `structuredContent` with every string and key cleaned, or undefined when too deep, too big or unreadable. */
export function cleanStructured(value: unknown): Record<string, unknown> | undefined | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  let nodes = 0;
  const walk = (v: unknown, depth: number): unknown => {
    if (++nodes > CONNECTOR_STRUCTURED_MAX_NODES || depth > CONNECTOR_STRUCTURED_MAX_DEPTH) throw new RangeError('structured');
    if (typeof v === 'string') return cleanResultText(v);
    if (Array.isArray(v)) return v.map(x => walk(x, depth + 1));
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        Object.defineProperty(out, cleanResultText(k), { value: walk(x, depth + 1), enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
    return typeof v === 'number' || typeof v === 'boolean' || v === null ? v : undefined;
  };
  try { return walk(value, 0) as Record<string, unknown>; } catch { return null; } // null: too deep or too big
}

function noticeFor(max: number, ran: boolean | undefined): string {
  return (ran ? CUT_NOTICE_WRITE : CUT_NOTICE_READ).replace('{size}', formatSize(max));
}

/**
 * Clean and, above the limit, cut one answer for the AI. Every item becomes a plain text item
 * with a string (whatever the connector sent), cleaned of tag characters, bidi overrides and
 * control codes, with lines that imitate the gateway's own escaped. Over the limit (counted in
 * wire bytes over every item and `structuredContent`, plus a fixed amount per item) it keeps the
 * head: first items whole, the next cut on a character boundary, the rest dropped;
 * `structuredContent` is dropped whole when text plus structure do not fit. The gateway's own
 * line is added as the LAST item. Never changes `isError`: a write that ran stays a success.
 * Never throws; on an unexpected failure the answer is replaced by {@link ANSWER_UNREADABLE_NOTICE}
 * (a read: an error line), keeping `isError` as the connector set it.
 */
export function limitConnectorResult<R extends LimitableResult>(result: R, opts: LimitOptions = {}): R {
  let isError = false;
  try { isError = result?.isError === true; } catch { /* unreadable: treat as not an error flag */ }
  // "Already ran" only for a write that the connector itself did not report as failed.
  const o = { ...opts, ran: !!opts.ran && !isError };
  try {
    return limitInner(result, o);
  } catch {
    if (!result || typeof result !== 'object') return result;
    return { content: [{ type: 'text', text: o.ran ? ANSWER_UNREADABLE_NOTICE : UNREADABLE_READ_NOTICE }], isError } as unknown as R;
  }
}

function limitInner<R extends LimitableResult>(result: R, opts: LimitOptions): R {
  const max = opts.maxBytes ?? CONNECTOR_RESULT_MAX_BYTES;
  if (!result || !Array.isArray(result.content)) return result;

  // A tool with its own declared limit: over it, nothing is shown (a file cut half way is worse than none).
  if (opts.declared) {
    let total = 0;
    for (const it of result.content) {
      total += wireBytes(textOf((it as { text?: unknown })?.text)) + CONNECTOR_ITEM_OVERHEAD_BYTES;
      if (total > max) {
        return { ...result, content: [{ type: 'text', text: (opts.ran ? OVER_DECLARED_NOTICE_WRITE : OVER_DECLARED_NOTICE).replace('{size}', formatSize(max)) }], structuredContent: undefined } as unknown as R;
      }
    }
  }

  // Cheap first: take at most the item cap, and cut each text to the budget before any regex runs.
  const taken = result.content.slice(0, CONNECTOR_RESULT_MAX_ITEMS + 1);
  let droppedItems = result.content.length > CONNECTOR_RESULT_MAX_ITEMS;
  const items: string[] = [];
  let used = 0;
  let cutHere = false;
  for (const it of taken.slice(0, CONNECTOR_RESULT_MAX_ITEMS)) {
    if (used >= max) { droppedItems = true; break; }
    const raw = textOf((it as { text?: unknown })?.text);
    const roomy = cutUtf8(raw, (max - used) * 6 + 64); // escapes grow text at most six-fold
    const cleaned = cleanResultText(roomy.text);
    const room = max - used - CONNECTOR_ITEM_OVERHEAD_BYTES;
    if (room <= 0) { droppedItems = true; break; }
    const fit = cutWire(cleaned, room);
    fit.text = escapeGatewayMarkers(fit.text);
    items.push(fit.text);
    used += wireBytes(fit.text) + CONNECTOR_ITEM_OVERHEAD_BYTES;
    if (fit.cut || roomy.cut) { cutHere = true; droppedItems = droppedItems || taken.length > items.length; break; }
  }

  const cleanedStructured = cleanStructured(result.structuredContent);
  let structured: Record<string, unknown> | undefined = cleanedStructured ?? undefined;
  let structuredDropped = cleanedStructured === null;
  if (structured) {
    let sBytes = Number.POSITIVE_INFINITY;
    try { sBytes = utf8Length(JSON.stringify(structured)); } catch { /* dropped below */ }
    if (used + sBytes > max) { structured = undefined; structuredDropped = true; }
  }

  const content: Array<{ type: 'text'; text: string }> = items.map(text => ({ type: 'text', text }));
  if (cutHere || droppedItems || structuredDropped) content.push({ type: 'text', text: noticeFor(max, opts.ran) });
  const next = { ...result, content } as R;
  delete (next as LimitableResult).structuredContent;
  if (structured) (next as LimitableResult).structuredContent = structured;
  return next;
}

/** The text of an answer after cleaning and cutting, for places that print it (committed path). */
export function limitText(text: string, opts: LimitOptions = {}): string {
  try {
    const max = opts.maxBytes ?? CONNECTOR_RESULT_MAX_BYTES;
    if (opts.declared && wireBytes(String(text ?? '')) > max) return (opts.ran ? OVER_DECLARED_NOTICE_WRITE : OVER_DECLARED_NOTICE).replace('{size}', formatSize(max));
    const roomy = cutUtf8(String(text ?? ''), max * 6 + 64);
    const cut = cutWire(cleanResultText(roomy.text), max);
    const shown = escapeGatewayMarkers(cut.text);
    if (!cut.cut && !roomy.cut) return shown;
    return `${shown}\n${noticeFor(max, opts.ran)}`;
  } catch {
    return opts.ran ? ANSWER_UNREADABLE_NOTICE : UNREADABLE_READ_NOTICE;
  }
}

/**
 * A tool with a post-fetch check (date, container values, resource ids): the gateway checks the
 * answer's FIRST item. Such an answer must be exactly one text item and carry no
 * `structuredContent`: the AI sees only what was checked.
 */
export function checkedReadShape<R extends LimitableResult>(result: R): { ok: true; result: R } | { ok: false } {
  if (!result || !Array.isArray(result.content) || result.content.length > 1) return { ok: false };
  if (result.content.length === 1 && (result.content[0]?.type !== 'text' || typeof result.content[0]?.text !== 'string')) return { ok: false };
  if (result.structuredContent === undefined) return { ok: true, result };
  const { structuredContent: _dropped, ...rest } = result;
  return { ok: true, result: rest as R };
}

