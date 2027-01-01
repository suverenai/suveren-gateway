/**
 * Where a message sends the person when nothing they can do here helps: the ending of a sentence, in one place.
 *
 * Suveren gives no support and shows no Suveren contact. A text that may need someone else ends with `TELL_ADMIN`; the text is
 * read through `hostText` / `liveTexts` (as-host.ts), which replaces that marker by the sentence for the reader:
 *
 *   own server             "Contact your administrator."  (the company runs the server; whoever the reader is)
 *   alone (personal)       nothing: the text says what the person can do and what is safe, and stops
 *   the team's admin       nothing (there is no one above them to tell)
 *   team member            "Tell {name}, your team admin."  with the name, else "Tell your team admin."
 *   not known yet          "In a company, tell your administrator."  (sign-in failed, or nothing is held yet)
 *
 * The reader is set by each surface (`setReader`) ONLY from what this device already holds verified: never from the Authority
 * Server's answer, least of all in the states where that server is the one not trusted (as_unverified, as_key_mismatch,
 * aud_mismatch, a chain alarm, a content or context mismatch). The name is the one the team's admin signed in the member list this
 * device verified. A surface that holds no verified name passes none and the text says "your team admin".
 *
 * Pure: no React, no network.
 */

/** Put at the END of a text (after its last sentence). Never shown: `hostText` always resolves it. */
export const TELL_ADMIN = ' {{tell-admin}}';
const MARKER = /\s?\{\{tell-admin\}\}/g;

export type Reader =
  | { kind: 'unknown' }
  | { kind: 'personal' }
  | { kind: 'admin' }
  | { kind: 'member'; adminName?: string };

let reader: Reader = { kind: 'unknown' };

/** The longest admin name used in a sentence, in characters. */
export const ADMIN_NAME_MAX = 40;

/**
 * A name from the team's signed member list, made safe for a sentence: letters, marks, digits, spaces and . ' ’ - only (control,
 * format and bidi characters never pass), spaces collapsed, at most 40 characters. Undefined when nothing is left.
 */
export function sanitizeAdminName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const kept = Array.from(raw.normalize('NFC')).filter((c) => /^[\p{L}\p{M}\p{N} .'’-]$/u.test(c)).join('');
  const name = Array.from(kept.replace(/\s+/g, ' ').trim()).slice(0, ADMIN_NAME_MAX).join('').trim();
  return name || undefined;
}

/** Say who reads. Call it only with what this device holds verified (see the top of this file). */
export function setReader(next: Reader): void {
  reader = next.kind === 'member' ? { kind: 'member', adminName: sanitizeAdminName(next.adminName) } : { kind: next.kind } as Reader;
}

export function currentReader(): Reader {
  return reader;
}

/** The sentence that ends a text for the reader; '' when the text ends without one. `ownServer`: a company's own Authority Server. */
export function tellAdminSentence(ownServer: boolean): string {
  if (ownServer) return 'Contact your administrator.';
  switch (reader.kind) {
    case 'personal':
    case 'admin':
      return '';
    case 'member':
      return reader.adminName ? `Tell ${reader.adminName}, your team admin.` : 'Tell your team admin.';
    default:
      return 'In a company, tell your administrator.';
  }
}

/** Replace the marker in a text. A name is inserted as it is (sanitised already), never looked at again. */
export function resolveTellAdmin(text: string, ownServer: boolean): string {
  if (!text.includes('{{tell-admin}}')) return text;
  const sentence = tellAdminSentence(ownServer);
  return text.replace(MARKER, () => (sentence ? ` ${sentence}` : ''));
}
