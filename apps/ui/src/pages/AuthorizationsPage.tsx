/**
 * The Mandates page moved into the shared package (packages/approval-card/src/pages/mandates): the gateway page and the phone
 * app now render the same one. This file stays so the router and the tests keep their import.
 */
import { MandatesPage } from '@suveren/approval-card/pages/mandates/MandatesPage';

export { approverListDrifted } from '@suveren/approval-card/pages/mandates/MandatesPage';

export function AuthorizationsPage() {
  return <MandatesPage />;
}
