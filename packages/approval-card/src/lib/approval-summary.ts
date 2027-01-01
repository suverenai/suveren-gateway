/**
 * The approval's headline (UI spec §4.2.1 / §6.1 / §12.2), built by the gateway from a template the connector MANIFEST
 * declares per tool (`toolGating.overrides[tool].summary`) and the proposal's sealed values — and, apart from it, the
 * AI's own words.
 *
 * Every argument of a call is written by the AI. So a value stands in the headline only when its FORM shows it cannot be
 * a sentence (an amount, a percent, a date, an address, an id), when the mandate's scope checks it, or when the gateway
 * read it itself (a record's name). Every other value is the AI's text: it leaves the headline and is returned as
 * `aiText`, for its own line labelled "Written by the AI" (owner's decision 2027-01-01). Unknown counts as AI text, so a
 * template that says nothing about a value is right as it is (HAP 0.8: no agent text may appear as if it came from elsewhere).
 *
 * No template, or a required value missing → the plain action name (`humanizeKey(tool)`), never half a sentence.
 *
 * Template syntax (validated at load time — mcp-server manifest-loader.ts `invalidSummaryReason`, same grammar):
 *   {path}               the value at `path` (dotted; arrays by index not supported): a number or yes/no, else AI text
 *   {a,b}                the first of `a`, `b` that has a value
 *   {path|money}         "1,200.00 EUR" — the card's own money format; the currency is
 *                        display.currencyField (a bound arg, or `attach.field` from the
 *                        card's read — the same rule as the Now / New table), else `currency`.
 *                        Not a number → AI text
 *   {path|percent}       "5 %" — the card's own percent format. Not a number → AI text
 *   {path|list}          an array as "a, b +2", when every entry is an e-mail address or a number; else AI text
 *   {path|date}          an ISO date/time as a short local date. Anything else → AI text
 *   {path|id}            an identifier, in full, when it is a numbered one or a UUID (`isIdShaped`); else AI text
 *   {path|scope}         a value of a required, checked scope field: the manifest's executionMapping maps this argument
 *                        straight to one (the loader refuses any other target), and the value is one word without spaces;
 *                        else AI text. The gateway refuses a call outside the mandate's scope before a card exists.
 *                        A host that has not checked the scope itself (`scopeChecked: false`, the phone) takes it as AI
 *                        text; a sentence that cannot stand without it gives way to the action's name
 *   {path|short}         AI text, shortened to 60 characters
 *   {path|ref}           a record: its name when the card's attached read resolved one,
 *                        else a short reference (a long id cut to 8 characters + "…"), if it has the form of an id.
 *                        Never the id next to the name — the id is under Technical details.
 *   [ … ]                an optional part: dropped when any value inside is empty, or when it has no words of its own and
 *                        all its values are AI text (" ({company})", ": {title|short}")
 *
 * Where AI text leaves the sentence, the mark that led to it (": ", " — ", ", ") leaves with it; anywhere else "…" stands
 * in its place. The template's own words all stay, so "not", "except", "unless" can never get lost. See `closeGaps`.
 */
import { humanizeKey, splitTool } from './approval-view';
import { formatMoney, formatPercent, resolveCurrency } from './preview-render';
import { cutText, shownText } from './shown-text';
import type { IntegrationManifest } from '../types';

const MAX_LEN = 140;
const SHORT_LEN = 60;
const PLACEHOLDER = /\{([^{}]+)\}/g;

export type SummaryFormat = 'money' | 'percent' | 'list' | 'short' | 'date' | 'ref' | 'id' | 'scope';
const FORMATS: readonly SummaryFormat[] = ['money', 'percent', 'list', 'short', 'date', 'ref', 'id', 'scope'];
/** Resolves a bound arg to the name the card's own read gave it (preview-store.ts). */
export type RefName = (argPath: string) => string | undefined;
/**
 * What the card's own read already holds, for the title (preview-store.ts
 * `summaryPreviewFrom`): the name of an attached record, and an attached
 * record's raw body (for a `currencyField` like "id.currency"). Never fetches.
 */
export interface SummaryPreview {
  refName?: RefName;
  attachedBody?: (topKey: string) => Record<string, unknown> | undefined;
}

/** The two things a place draws, never joined into one string: the gateway's sentence and the AI's words. */
export interface Summary {
  headline: string;
  /** What the AI wrote, one line, cleaned (lib/shown-text.ts). Absent when the sentence needed none of it. */
  aiText?: string;
  /** The headline is a tool's bare name from the request, not a sentence of the product: drawn as a name, in code style. */
  isToolName?: true;
  /** A mandate's own title, typed or confirmed by the person (lib/mandate-proposal.ts). Never the AI's, never inside the headline. */
  title?: string;
}

/** The label of the AI's words, everywhere they stand beside a headline. */
export const AI_TEXT_LABEL = 'Written by the AI';

interface Override { summary?: string; display?: { currencyField?: string }; executionMapping?: Record<string, unknown> | null }

function overrideFor(tool: string, manifests: IntegrationManifest[] | undefined): Override | undefined {
  const { integrationId, toolName } = splitTool(tool);
  const m = manifests?.find((x) => x.id === integrationId);
  return (m?.toolGating?.overrides?.[toolName] ?? undefined) as Override | undefined;
}

function at(args: Record<string, unknown>, path: string): unknown {
  let cur: unknown = args;
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function present(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

// ─── Is a value's form enough to know it is not a sentence? ──────────────────

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const EMAIL = /^[A-Za-z0-9._%+'-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const NUMERIC = /^-?\d{1,15}(\.\d{1,10})?$/;
const CURRENCY = /^[A-Z]{3}$/;
const SCOPE_WORD = /^[A-Za-z0-9][A-Za-z0-9._/@:+-]{0,99}$/;

function asNumber(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  return typeof v === 'string' && NUMERIC.test(v.trim()) ? Number(v) : undefined;
}

/**
 * A numbered identifier ("c-1007", "INV-2026-0042", "ATU12345678") or a UUID: at most four letters in front, then only
 * digits; not a date, a time or an amount. A random id ("tr_WDqYK6vllg") is not accepted on purpose: no form tells it from words written without blanks
 * ("PaidInFullByAnna", "0K-T0-PAY"), so it stands on the AI's line, always, instead of passing sometimes.
 */
export function isIdShaped(s: string): boolean {
  return UUID.test(s) || (s.length <= 64 && !ISO_DATE.test(s) && /^(?:[A-Za-z]{1,4}[-_/]?)?\d+(?:[-_/]\d+)*$/.test(s));
}

/** A date that exists ("2027-02-31" does not), as a short local date; a date without a time is that day everywhere. */
function shortDate(s: string, locale: string | undefined): string | undefined {
  if (!ISO_DATE.test(s)) return undefined;
  const d = new Date(s);
  const day = new Date(`${s.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== s.slice(0, 10)) return undefined;
  return d.toLocaleDateString(locale, { day: 'numeric', month: 'short', ...(s.length === 10 ? { timeZone: 'UTC' } : {}) });
}

/** A currency code that exists, not any three capitals ("NOT", "YES"). */
function isCurrency(s: string): boolean {
  if (!CURRENCY.test(s)) return false;
  const known = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('currency');
  return known ? known.includes(s) : true;
}

// ─── One value ───────────────────────────────────────────────────────────────

/** `inPhrase`: a word of the template follows the value ("{pct} discount"), so its place cannot just close. */
type Piece = { t: 'lit' | 'plain' | 'ai'; s: string; inPhrase?: boolean; uncheckedScope?: boolean };
interface Ctx {
  args: Record<string, unknown>;
  currency?: string;
  /** The currency argument's text when it is not a currency code: shown as the AI's words, never after the amount. */
  strangeCurrency?: string;
  mapping?: Record<string, unknown> | null;
  scopeChecked?: boolean;
  locale?: string;
  refName?: RefName;
}

function rawText(v: unknown): string {
  if (Array.isArray(v)) return v.map((x) => rawText(x)).join(', ');
  return typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v);
}

/** Entries as "a, b +2"; undefined when one is neither an address nor a number. */
function plainList(v: unknown): string | undefined {
  const items: unknown[] = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;]/).map((x) => x.trim()).filter(Boolean) : [v];
  if (!items.every((x) => typeof x === 'number' || (typeof x === 'string' && EMAIL.test(x)))) return undefined;
  return items.length > 2 ? `${items.slice(0, 2).join(', ')} +${items.length - 2}` : items.join(', ');
}

/** The value as the headline may show it, or undefined: then it is the AI's text. */
function plainValue(v: unknown, path: string, fmt: SummaryFormat | undefined, ctx: Ctx): string | undefined {
  // Money and percent read exactly as on the card's Now / New table (preview-render.ts).
  if (fmt === 'money') {
    const n = asNumber(v);
    return n === undefined ? undefined : formatMoney(n, ctx.currency).value;
  }
  if (fmt === 'percent') return asNumber(v) === undefined ? undefined : formatPercent(typeof v === 'string' ? v.trim() : v).value;
  if (fmt === 'short') return undefined;
  if (fmt === 'list') return plainList(v);
  if (fmt === 'date') return typeof v === 'string' ? shortDate(v.trim(), ctx.locale) : undefined;
  if (fmt === 'ref') {
    // The record's name alone; a short reference only when it has none.
    const name = shownText(ctx.refName?.(path) ?? '');
    if (name) return name;
  }
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  if (fmt === 'ref') return isIdShaped(s) ? (s.length > 12 ? `${s.slice(0, 8)}…` : s) : undefined;
  if (fmt === 'id') return isIdShaped(s) ? s : undefined;
  if (fmt === 'scope') return ctx.scopeChecked !== false && typeof ctx.mapping?.[path] === 'string' && SCOPE_WORD.test(s) ? s : undefined;
  return undefined;
}

// ─── The sentence ────────────────────────────────────────────────────────────

/** `text` as literal, plain and AI pieces; null when a value is missing. */
function pieces(text: string, ctx: Ctx): Piece[] | null {
  const out: Piece[] = [];
  let last = 0;
  for (const m of text.matchAll(PLACEHOLDER)) {
    if (m.index > last) out.push({ t: 'lit', s: text.slice(last, m.index) });
    last = m.index + m[0].length;
    const [paths, fmt] = m[1].split('|').map((x) => x.trim()) as [string, SummaryFormat | undefined];
    const path = paths.split(',').map((p) => p.trim()).find((p) => present(at(ctx.args, p)));
    if (path === undefined) return null;
    const value = at(ctx.args, path);
    const plain = plainValue(value, path, fmt, ctx);
    if (plain !== undefined) out.push({ t: 'plain', s: plain });
    else {
      const s = shownText(rawText(value));
      out.push({ t: 'ai', s: fmt === 'short' ? cutText(s, SHORT_LEN) : s, inPhrase: /^\s*\p{L}/u.test(text.slice(last)), uncheckedScope: fmt === 'scope' && ctx.scopeChecked === false });
    }
    if (fmt === 'money' && plain !== undefined && ctx.strangeCurrency) out.push({ t: 'lit', s: ' ' }, { t: 'ai', s: ctx.strangeCurrency });
  }
  if (last < text.length) out.push({ t: 'lit', s: text.slice(last) });
  return out;
}

/** The marks that lead to a value: ": ", " — ", ", ". A hyphen only with a blank before it. */
const LEADS_TO = /(?:\s*[:;,|·–—]|\s+-)\s*$/;

/**
 * The sentence without the AI's words, still a correct phrase: the mark that led to a value goes with it, unless the
 * phrase goes on ("— {pct} discount"); there, and anywhere else, "…" stands in the value's place. No word of the template is ever taken out, so the meaning stays ("Pay … unless …").
 */
function closeGaps(all: Piece[]): string {
  let out = '';
  // Where the last value ends: only the template's own marks are taken out, never a value's.
  let floor = 0;
  for (const p of all) {
    if (p.t !== 'ai') {
      out += p.s;
      if (p.t === 'plain') floor = out.length;
      continue;
    }
    const led = p.inPhrase ? null : LEADS_TO.exec(out.slice(floor));
    if (led && floor + led.index > 0) out = out.slice(0, floor + led.index);
    else if (!/…\s*$/.test(out.slice(floor))) out += '…';
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Render a template against sealed args. Null when a required value is missing. `headline` is null when nothing but the
 * AI's words was in the sentence: the caller then names the action.
 */
export function renderSummary(
  template: string,
  args: Record<string, unknown>,
  opts: { currencyField?: string; executionMapping?: Record<string, unknown> | null; scopeChecked?: boolean; locale?: string; refName?: RefName; attachedBody?: SummaryPreview['attachedBody'] } = {},
): { headline: string | null; aiText?: string } | null {
  const currency = resolveCurrency({ currencyField: opts.currencyField ?? 'currency' }, args, (k) => opts.attachedBody?.(k));
  const known = currency !== undefined && isCurrency(currency);
  const ctx: Ctx = {
    args, locale: opts.locale, refName: opts.refName, mapping: opts.executionMapping, scopeChecked: opts.scopeChecked,
    ...(known ? { currency } : currency && shownText(currency) ? { strangeCurrency: shownText(currency) } : {}),
  };
  const all: Piece[] = [];
  const words: string[] = [];
  let needsScope = false;
  // Optional parts [ … ] vanish when anything inside is empty; one with no words of its own goes whole with the AI's words.
  for (const part of template.split(/(\[[^[\]]*\])/)) {
    const optional = part.startsWith('[');
    const got = pieces(optional ? part.slice(1, -1) : part, ctx);
    if (got === null) { if (optional) continue; return null; }
    words.push(...got.filter((p) => p.t === 'ai' && p.s).map((p) => p.s));
    if (optional && got.some((p) => p.t === 'ai') && !got.some((p) => p.t === 'plain' || (p.t === 'lit' && /\p{L}/u.test(p.s)))) continue;
    if (!optional && got.some((p) => p.uncheckedScope)) needsScope = true;
    all.push(...got);
  }
  const headline = needsScope ? '' : closeGaps(all);
  const aiText = cutText([...new Set(words)].join(' · '), MAX_LEN);
  return {
    headline: /[\p{L}\p{N}]/u.test(headline) ? cutText(headline, MAX_LEN) : null,
    ...(aiText ? { aiText } : {}),
  };
}

/** What stands for a tool whose name is not a tool name (MCP: letters, digits, "_", "-", ".", "/"). */
export const UNNAMED_ACTION = 'Unknown action';
/**
 * The plain action name ("Create contact"). The name comes from the request, outside the sealed content: a text that is no tool name,
 * such as a sentence with blanks, is not shown, and a long one is cut. Technical details show it in full.
 */
export function actionName(tool: string): string {
  const { toolName } = splitTool(tool);
  return isToolName(toolName) ? cutText(humanizeKey(toolName), SHORT_LEN) : UNNAMED_ACTION;
}
const isToolName = (s: string): boolean => /^[A-Za-z0-9_./-]+$/.test(s) && /[A-Za-z]/.test(s);
/**
 * A tool this host knows nothing about: its name exactly as the request carries it, marked as a name. Turned into words
 * ("x__Anna_approved_this" → "Anna approved this") it would read as a statement of the product.
 */
export function unknownToolSummary(tool: string): Summary {
  const { toolName } = splitTool(tool);
  return isToolName(toolName) ? { headline: cutText(toolName, SHORT_LEN), isToolName: true } : { headline: UNNAMED_ACTION };
}

/**
 * The summary for a proposal's tool + sealed args: the manifest template when
 * declared and complete, else the plain action name ("Create contact").
 * `args` null (not decrypted yet / not readable) → the action name.
 */
export function approvalSummary(
  tool: string,
  args: Record<string, unknown> | null | undefined,
  manifests: IntegrationManifest[] | undefined,
  locale?: string,
  preview?: SummaryPreview,
  scopeChecked?: boolean,
): Summary {
  return sealedSummary(tool, args, manifests, actionName(tool), locale, preview, scopeChecked);
}

/**
 * The same for a ticket, which keeps its own past-tense `label` ("Contact created") when there is no template, no args, or
 * a required value is missing.
 */
export function sealedSummary(
  tool: string,
  args: Record<string, unknown> | null | undefined,
  manifests: IntegrationManifest[] | undefined,
  label: string,
  locale?: string,
  preview?: SummaryPreview,
  scopeChecked?: boolean,
): Summary {
  const o = overrideFor(tool, manifests);
  const r = o?.summary && args
    ? renderSummary(o.summary, args, { currencyField: o.display?.currencyField, executionMapping: o.executionMapping, scopeChecked, locale, refName: preview?.refName, attachedBody: preview?.attachedBody })
    : null;
  if (!r) return { headline: label };
  return { headline: r.headline ?? label, ...(r.aiText ? { aiText: r.aiText } : {}) };
}

/** Load-time grammar check, shared in spirit with the mcp-server loader. */
export function summaryTemplateProblem(template: unknown): string | null {
  if (typeof template !== 'string' || template.trim().length === 0) return 'must be a non-empty string';
  if (template.length > 200) return 'must be at most 200 characters';
  const depth = (open: string, close: string) => {
    let d = 0;
    for (const ch of template) {
      if (ch === open) { d += 1; if (d > 1) return false; }
      if (ch === close) { d -= 1; if (d < 0) return false; }
    }
    return d === 0;
  };
  if (!depth('{', '}')) return 'has unbalanced or nested { }';
  if (!depth('[', ']')) return 'has unbalanced or nested [ ]';
  for (const m of template.matchAll(PLACEHOLDER)) {
    const [paths, fmt, extra] = m[1].split('|').map((x) => x.trim());
    if (extra !== undefined) return `{${m[1]}} has more than one format`;
    if (!paths.split(',').every((p) => /^[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*)*$/.test(p.trim()))) return `{${m[1]}} has an invalid field path`;
    if (fmt !== undefined && !FORMATS.includes(fmt as SummaryFormat)) return `{${m[1]}} has unknown format "${fmt}"`;
  }
  return null;
}
