/**
 * Look-alike and invisible characters in an address (audit M14). An address the person approves must be the address that is
 * checked against the scope and sent to: a zero-width character, a full-width "@" or a Cyrillic "а" inside a Latin domain
 * makes one string look like another.
 *
 * Applies to every argument a manifest's executionMapping declares `format: "email"` (generic: the argument names, and the
 * property an object item keeps its address in, come from the manifest). Each address is
 *   1. normalised to NFKC (full-width and compatibility forms become their plain letters);
 *   2. refused if it still holds an invisible, control, format, private-use or unassigned character, or a blank-looking letter;
 *   3. refused if a label of its domain mixes alphabets (Latin with Cyrillic, Greek, ...);
 *   4. given its domain in ASCII (punycode) form, so the form that is shown, checked and sent is the one that cannot hide.
 * A plain ASCII address passes through unchanged.
 */
import { domainToASCII } from 'node:url';
import type { ExecutionMappingValue } from './tool-gating-types';

/** Letters that render as blank or near-blank but are not format characters. */
const BLANK_LOOKING = /[ᅟᅠㅤﾠ⠀᠎឴឵]/u;
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]|[︀-️]|[\u{E0100}-\u{E01EF}]/u;
const SCRIPTS = ['Latin', 'Cyrillic', 'Greek', 'Armenian', 'Hebrew', 'Arabic', 'Han', 'Hiragana', 'Katakana', 'Hangul', 'Thai', 'Devanagari', 'Georgian', 'Cherokee'];
const SCRIPT_RES = SCRIPTS.map(s => [s, new RegExp(`\\p{Script=${s}}`, 'u')] as const);

export type AddressVerdict = { ok: true; address: string } | { ok: false; reason: string };

const codePoint = (ch: string) => `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;

/** Normalise one address and judge it. */
export function checkAddress(raw: string): AddressVerdict {
  const address = raw.normalize('NFKC');
  // Plain ASCII whitespace is the existing one-address check's to refuse (it names the entry); everything else invisible is refused here.
  const bad = [...address].find(ch => !/^[ \t\n\r\f\v]$/.test(ch) && (INVISIBLE.test(ch) || BLANK_LOOKING.test(ch)));
  if (bad !== undefined) return { ok: false, reason: `an invisible or look-alike character (${codePoint(bad)})` };
  const at = address.lastIndexOf('@');
  if (at < 0) return { ok: true, address };
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  for (const label of domain.split('.')) {
    const found = new Set<string>();
    for (const ch of label) for (const [name, re] of SCRIPT_RES) if (re.test(ch)) found.add(name);
    if (found.size > 1) return { ok: false, reason: `a domain label that mixes alphabets (${[...found].join(' and ')})` };
  }
  // ASCII form of the domain (punycode for a non-ASCII one). An empty answer means the domain is not a valid name.
  if (/[^\x00-\x7F]/.test(domain)) {
    const ascii = domainToASCII(domain);
    if (!ascii) return { ok: false, reason: 'a domain that is not a valid name' };
    return { ok: true, address: `${local}@${ascii}` };
  }
  return { ok: true, address };
}

/** The item of a mapped argument (a plain string, or the declared property of an object). */
function mapItem(value: unknown, item: string | undefined, fn: (s: string) => string): unknown {
  if (typeof value === 'string') return fn(value);
  if (value && typeof value === 'object' && !Array.isArray(value) && item && typeof (value as Record<string, unknown>)[item] === 'string') {
    return { ...(value as Record<string, unknown>), [item]: fn((value as Record<string, string>)[item]) };
  }
  return value;
}

export type AddressArgsResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; arg: string; reason: string };

/**
 * The call's arguments with every `format: "email"` argument normalised (see above), or the first refusal. Returns `args`
 * itself when nothing changed.
 */
export function checkAddressArgs(
  executionMapping: Record<string, ExecutionMappingValue> | undefined,
  args: Record<string, unknown>,
): AddressArgsResult {
  let out = args;
  for (const [arg, mapping] of Object.entries(executionMapping ?? {})) {
    const value = args[arg];
    if (value === undefined || value === null || typeof mapping === 'string') continue;
    const entry = (Array.isArray(mapping) ? mapping : [mapping]).find(m => (m as { format?: string }).format === 'email') as { item?: string } | undefined;
    if (!entry) continue;
    let failure: string | null = null;
    const apply = (s: string): string => {
      const v = checkAddress(s);
      if (!v.ok) { failure ??= v.reason; return s; }
      return v.address;
    };
    const next = Array.isArray(value) ? value.map(v => mapItem(v, entry.item, apply)) : mapItem(value, entry.item, apply);
    if (failure) return { ok: false, arg, reason: failure };
    if (JSON.stringify(next) !== JSON.stringify(value)) {
      if (out === args) out = { ...args };
      out[arg] = next;
    }
  }
  return { ok: true, args: out };
}

/** The AI-facing refusal (Wording approved, 2026-12-05). The reason is kept for the blocked record, not shown to the AI. */
export function addressRefusalText(_toolName: string, _arg: string, _reason: string): string {
  return 'An address contains an invisible or look-alike character, so it was not used. Ask the person for the address again. Nothing ran and no ticket was requested.';
}
