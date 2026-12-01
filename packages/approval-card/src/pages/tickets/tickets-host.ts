import { pageHost } from '../../host';
import type { TicketsHost } from './host';

/** The configured Tickets host. Throws when none was set: fail visibly. */
export function ticketsHost(): TicketsHost {
  return pageHost().tickets;
}

/** The Tickets host, or null when no host is configured at all (a bare render in a test): such a render never reads the host. */
export function ticketsHostIfConfigured(): TicketsHost | null {
  try { return pageHost().tickets; } catch { return null; }
}

/** Where a part that lives only on the computer's archive shows this instead (wording approved by the owner 2026-12-01). */
export const TICKET_TEXTS = {
  detailsOnComputer: 'The details are on the computer that did this.', // approved 2026-12-01
  /** "What you saw" on the computer for an approval made on the phone (the phone showed only the request: "What was sent"). */
  approvedOnPhone: 'Approved on your phone. The phone showed exactly what is under "What was sent".', // approved 2026-12-01
} as const;
