/** The Tickets page lives in the shared package (the phone app renders the same page); this is the gateway's route target. */
import { TicketsPage } from '@suveren/approval-card/pages/tickets/TicketsPage';

export function AuditPage() {
  return <TicketsPage />;
}
