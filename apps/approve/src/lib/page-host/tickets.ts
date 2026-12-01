/**
 * The phone's side of the shared Tickets page (packages/approval-card/src/pages/tickets/host.ts).
 * Reads the Authority Server only, through the session's client (liveBound().api). A part the phone cannot serve is left out.
 */
import type { TicketsHost } from '@suveren/approval-card/pages-host/tickets/host';

export const phoneTickets: TicketsHost = {};
