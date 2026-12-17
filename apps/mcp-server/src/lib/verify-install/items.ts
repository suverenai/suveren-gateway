/**
 * verify-install: the item list, the result type, the output cleaning and the exit-code rule.
 *
 * Every line a person reads comes from words.ts. Anything that came from outside (a server answer, the IT policy,
 * a path, an error message) is cleaned in `item()`, the one place an item is made, so no terminal escape code and no
 * line break from a server or a policy reaches the screen or the result file.
 */
import { SIGNED_IDS, SIGNED_LABELS, signedNotRun } from './words';

export type ItemStatus = 'passed' | 'failed' | 'not-checked' | 'note';
export type ItemPart = 'read-only' | 'signed';

export interface ItemResult {
  id: string;
  status: ItemStatus;
  text: string;
}

/** The list of items, in the order they are printed. */
export const READ_ONLY_IDS = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'R12', 'R13', 'R14', 'R15', 'R16', 'R17'] as const;
export const ITEMS: ReadonlyArray<{ id: string; part: ItemPart }> = [
  ...READ_ONLY_IDS.map((id) => ({ id, part: 'read-only' as const })),
  ...SIGNED_IDS.map((id) => ({ id, part: 'signed' as const })),
];

const MAX_TEXT = 600;

/**
 * One line of plain text: every control character (escape, bell, carriage return, line break, tab, the C1 range), the
 * Unicode line separators, the bidirectional marks and overrides, zero-width and invisible format characters and tag
 * characters are replaced by "?" (a run of them by one). A user and password in a web address are dropped. The cut at
 * the length limit never splits a character.
 */
const INVISIBLE = new RegExp(
  '[\\u0000-\\u001f\\u007f-\\u009f\\u061c\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff\\u{e0000}-\\u{e007f}]+',
  'gu',
);
export function clean(value: unknown): string {
  const out = String(value).replace(/(:\/\/)[^\s/@]*@/g, '$1').replace(INVISIBLE, '?');
  const chars = Array.from(out);
  return chars.length > MAX_TEXT ? `${chars.slice(0, MAX_TEXT).join('')}...` : out;
}

/** A server address without anything that could be a secret: no user, password, query or fragment. */
export function plainUrl(url: string): string {
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return clean(u.toString().replace(/\/$/, ''));
  } catch {
    return '';
  }
}

export function item(id: string, status: ItemStatus, text: string): ItemResult {
  return { id, status, text: clean(text) };
}

/** 0 everything passed, 1 something failed, 3 nothing failed but something was not checked. (2 is "could not run": the caller.) */
export function exitCodeFor(items: ReadonlyArray<ItemResult>): 0 | 1 | 3 {
  if (items.some((i) => i.status === 'failed')) return 1;
  if (items.some((i) => i.status === 'not-checked')) return 3;
  return 0;
}

export function counts(items: ReadonlyArray<ItemResult>): { passed: number; failed: number; notChecked: number } {
  return {
    passed: items.filter((i) => i.status === 'passed').length,
    failed: items.filter((i) => i.status === 'failed').length,
    notChecked: items.filter((i) => i.status === 'not-checked').length,
  };
}

/** The signed items. In this version none of them runs: each is listed as not checked, so the exit code is never 0. */
export function signedPlaceholders(readOnly: boolean): ItemResult[] {
  return SIGNED_IDS.map((id) => item(id, 'not-checked', signedNotRun(SIGNED_LABELS[id], readOnly)));
}
