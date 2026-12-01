/**
 * The phone's Tickets screen: the SAME page the gateway shows (packages/approval-card/src/pages/tickets), fed by the Authority
 * Server only (lib/page-host/tickets.ts). Tab wiring is the app's (App.tsx).
 */
import { TicketsPage as SharedTicketsPage } from '@suveren/approval-card/pages/tickets/TicketsPage';

export function TicketsPage() {
  return <SharedTicketsPage />;
}
