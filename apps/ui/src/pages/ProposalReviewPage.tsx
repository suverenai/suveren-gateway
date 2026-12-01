import { ApprovalsPage } from '@suveren/approval-card/pages/approvals/ApprovalsPage';

/**
 * /approvals — the shared Approvals page (packages/approval-card/src/pages/approvals), through the gateway host
 * (lib/page-host/approvals.tsx). The page moved into the package so the phone app shows the same one.
 */
export function ProposalReviewPage() {
  return <ApprovalsPage />;
}
