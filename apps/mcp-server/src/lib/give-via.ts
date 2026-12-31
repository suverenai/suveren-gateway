/**
 * What the person gave a mandate with, as the AI is told it. The method comes from the gateway's own signing path
 * (control plane: the Touch ID helper, Windows Hello standing in for the password, the typed unlock password, or the phone),
 * never from a guess about the operating system. Owner-approved wording, 2026-12-31.
 */
export type GiveVia = 'touch-id' | 'windows-hello' | 'password' | 'phone';

const VIAS: readonly string[] = ['touch-id', 'windows-hello', 'password', 'phone'];

/** An untrusted value from the control plane's answer or a stored entry: a known method, or undefined. */
export function giveViaOf(v: unknown): GiveVia | undefined {
  return typeof v === 'string' && VIAS.includes(v) ? (v as GiveVia) : undefined;
}

/** The phrase that follows "gave the mandate you proposed". */
export function givenWith(via: GiveVia | undefined): string {
  switch (via) {
    case 'touch-id': return 'with Touch ID';
    case 'windows-hello': return 'with Windows Hello';
    case 'password': return 'with their unlock password';
    // The phone flow's own words ("GIVEN on the person's phone"), reused.
    case 'phone': return 'on their phone';
    // DRAFT: the method is not known here (an entry stored before this was recorded, a gateway without a device chain). The old
    // sentence stays until the owner words this case.
    default: return 'with their touch';
  }
}
