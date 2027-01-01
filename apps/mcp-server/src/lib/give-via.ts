/**
 * What the person gave a mandate with, as the AI is told it. The method comes from the gateway's own signing path
 * (control plane: the Touch ID helper, Windows Hello standing in for the password, the typed unlock password, or the phone),
 * never from a guess about the operating system. Owner-approved wording, 2026-12-31.
 */
/** Mirrors `GiveVia` of the control plane (lib/mandate-grants.ts): the two sides cannot import each other; a new method needs both and a line in give-via.test.ts. */
export type GiveVia = 'touch-id' | 'windows-hello' | 'password' | 'phone';

const VIAS: readonly string[] = ['touch-id', 'windows-hello', 'password', 'phone'];

/** A value from the control plane's answer: a known method, or undefined. (A stored outbox entry is not checked on load; `givenWith` is a closed switch, so any other value reads as unknown.) */
export function giveViaOf(v: unknown): GiveVia | undefined {
  return typeof v === 'string' && VIAS.includes(v) ? (v as GiveVia) : undefined;
}

/** The phrase that follows "gave the mandate you proposed"; empty when the method is not known. */
export function givenWith(via: GiveVia | undefined): string {
  switch (via) {
    case 'touch-id': return 'with Touch ID';
    case 'windows-hello': return 'with Windows Hello';
    case 'password': return 'with their unlock password';
    // The phone flow's own words ("GIVEN on the person's phone"), reused.
    case 'phone': return 'on their phone';
    // The method is not known here (an entry stored before this was recorded, a gateway without a device chain): the AI is
    // told nothing about it rather than a method that may be untrue (text round 2027-01-01).
    default: return '';
  }
}

/** `givenWith` with the space before it, or nothing: "the person gave the mandate you proposed{this}, exactly as proposed". */
export function givenWithPhrase(via: GiveVia | undefined): string {
  const w = givenWith(via);
  return w ? ` ${w}` : '';
}
