/**
 * Where a message sends the person when nothing they can do here helps: the ending of a sentence, in one place.
 *
 * Suveren gives no support and shows no Suveren contact. A text whose state an admin can fix, or must know about (a security
 * warning, team membership), ends with `TELL_ADMIN`; a state only a company's own server's administrator can change (a suspended
 * account) ends with `OWN_SERVER_ADMIN`. A temporary failure ends with neither ("Try again later." and nothing else). The text is
 * read through `hostText` / `liveTexts` (as-host.ts), which replaces the marker by the sentence for the reader:
 *
 *   TELL_ADMIN:
 *   own server             "Contact your administrator."  (the company runs the server; whoever the reader is)
 *   alone (personal)       nothing: the text says what the person can do and what is safe, and stops
 *   no team checked        "If you are in a team, tell your team admin."  (the phone, signed in, no verified team list names them)
 *   the team's admin       nothing (there is no one above them to tell)
 *   team member            "Tell {name}, your team admin."  with the name, else "Tell your team admin."
 *   not known yet          "In a company, tell your administrator."  (before sign-in: the account is not known)
 *   OWN_SERVER_ADMIN:      "Contact your administrator." on an own server; nothing elsewhere.
 *
 * Who reads, and where it comes from:
 *   - the admin's NAME only from the member list the team's admin signed and this device verified (the gateway's control plane,
 *     the phone's own team check): never from an Authority Server record, so also not in the states where that server is the one
 *     not trusted (as_unverified, as_key_mismatch, aud_mismatch, a chain alarm, a content or context mismatch). Without one:
 *     "your team admin";
 *   - the reader's KIND (alone, admin, member) from that verified list where the device has one, else from the signed-in session
 *     the surface already holds (on the gateway page the account's team as the Authority Server reported it at sign-in). So a
 *     server can at most add or leave out the ending; it can never put a name or words into it.
 *
 * Pure: no React, no network.
 */

/** Put at the END of a text (after its last sentence). Never shown: `hostText` always resolves it. */
export const TELL_ADMIN = ' {{tell-admin}}';
const MARKER = /\s?\{\{tell-admin\}\}/g;
/** Put at the END of a text whose state only an own server's administrator can change. */
export const OWN_SERVER_ADMIN = ' {{own-server-admin}}';
const OWN_MARKER = /\s?\{\{own-server-admin\}\}/g;

export type Reader =
  | { kind: 'unknown' }
  | { kind: 'personal' }
  /** Signed in, and this device has verified no team list that names the person: alone, or in a team it has not checked yet. */
  | { kind: 'no-team-checked' }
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
  const kept = Array.from(raw.normalize('NFC').replace(/\s/g, ' ')).filter((c) => /^[\p{L}\p{M}\p{N} .'’-]$/u.test(c)).join('');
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
    case 'no-team-checked':
      return 'If you are in a team, tell your team admin.';
    case 'member':
      return reader.adminName ? `Tell ${reader.adminName}, your team admin.` : 'Tell your team admin.';
    default:
      return 'In a company, tell your administrator.';
  }
}

/** Replace the marker in a text. A name is inserted as it is (sanitised already), never looked at again. */
export function resolveTellAdmin(text: string, ownServer: boolean): string {
  let out = text;
  if (out.includes('{{own-server-admin}}')) out = out.replace(OWN_MARKER, () => (ownServer ? ' Contact your administrator.' : ''));
  if (!out.includes('{{tell-admin}}')) return out;
  const sentence = tellAdminSentence(ownServer);
  return out.replace(MARKER, () => (sentence ? ` ${sentence}` : ''));
}
