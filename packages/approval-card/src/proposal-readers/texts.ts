/**
 * Step 8: every word the person reads about WHO CAN OPEN A PROPOSAL (readers whose device chain did not verify,
 * a computer that has not received a proposal's key yet, a card context that could not be opened). ONE module for
 * every device: the gateway page and the later phone app import these same strings.
 *
 * There is no signed-off mockup for these; the wording was settled in the text round of 2027-01-01, with a neutral Fable
 * check. Nothing here is shown until a screen imports it: today no screen does (the card's "cannot read" line is in
 * ApprovalBody, because the card gets the readers' DIDs but not the codes). The codes are what the gateway returns
 * (control-plane lib/device-readers.ts `UnreadableCode`, lib/content-wraps.ts `ContextErrorCode`).
 *
 * Pure: no React, no network.
 */

export const S8 = {
  /** the alarm title when a reader's device chain did not verify. */
  alarmTitle: 'Someone cannot read this request',
  /** shown for the alarm codes (control-plane `ALARM_CODES`: `chain_invalid`, `chain_fork`, `chain_rollback`, `head_mismatch`, `chain_missing`, `not_a_team_member`). {name} is the person as the team list names them. */
  alarmChain: (name: string): string => `The devices of ${name} could not be checked, so ${name} cannot read this request. Nothing was sent to them.`,
  /** `as_unreachable`, `as_answer_invalid`, `not_signed_in`. */
  readerOutage: (name: string): string => `${name} could not be reached right now, so ${name} cannot read this request yet.`,
  /** `no_active_device`, `device_key_invalid`, `no_reading_key`. */
  readerNoDevice: (name: string): string => `${name} has no device that can open this request yet.`,
  /** a computer or phone added after the request was made, before it got its key. */
  notYetOpenable: 'This device cannot open this request yet. Another of your devices will pass on the key it needs.',
  /** Ask for changes went through, but the note could not be sealed for {name} (the person whose AI asked, or the mandate owner). No pronoun for a person: theirs are not known. */
  noteNotReadable: (name: string): string => `Sent back to ${name}. They cannot read your note yet, so tell them yourself what to change.`, // approved 2026-12-23
  /** The same, when no verified name is available. */
  noteNotReadableNoName: 'Sent back. The person who asked cannot read your note yet, so tell them yourself what to change.', // approved 2026-12-23
  /** `context_unreadable`, `context_invalid`: the card is drawn with the arguments only. */
  contextMissing: 'The extra details for this card could not be opened. The request itself is shown in full.',
} as const;

/** The gateway's alarm codes (control-plane lib/device-readers.ts `ALARM_CODES`; a test keeps the two equal). */
export const READER_ALARM_CODES: readonly string[] = ['chain_invalid', 'chain_fork', 'chain_rollback', 'head_mismatch', 'chain_missing', 'not_a_team_member'];

/** Which text group a gateway code belongs to. Unknown codes are an outage, never silence. */
export function readerCodeKind(code: string): 'alarm' | 'outage' | 'no_device' {
  if (READER_ALARM_CODES.includes(code)) return 'alarm';
  if (code === 'no_active_device' || code === 'device_key_invalid' || code === 'no_reading_key') return 'no_device';
  return 'outage';
}
