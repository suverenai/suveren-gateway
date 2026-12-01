/**
 * What the shared Approvals page needs from whoever renders it (the gateway page or the phone app).
 *
 * Rules (same as host.ts):
 *   - the page never calls fetch itself; every read and action is a member here;
 *   - a member the host cannot serve is OPTIONAL and left out: the page then hides that part, or shows a plain line saying
 *     where it is (e.g. "on the computer that did this") — never a guess, never stale data;
 *   - the gateway's implementation lives in apps/ui/src/lib/page-host/approvals.ts and must keep the gateway page exactly as it was;
 *     the phone's lives in apps/approve/src/lib/page-host/approvals.ts and reads the Authority Server only.
 */
export interface ApprovalsHost {
  /** Filled in by the approvals work stream. */
  readonly _section?: 'approvals';
}
