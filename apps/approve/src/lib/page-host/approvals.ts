/**
 * The phone's side of the shared Approvals page (packages/approval-card/src/pages/approvals/host.ts).
 * Reads the Authority Server only, through the session's client (liveBound().api). A part the phone cannot serve is left out.
 */
import type { ApprovalsHost } from '@suveren/approval-card/pages-host/approvals/host';

export const phoneApprovals: ApprovalsHost = {};
