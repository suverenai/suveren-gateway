/**
 * What the shared Tickets page needs from whoever renders it (the gateway page or the phone app).
 *
 * Rules (same as host.ts):
 *   - the page never calls fetch itself; every read and action is a member here;
 *   - a member the host cannot serve is OPTIONAL and left out: the page then hides that part, or shows a plain line saying
 *     where it is (e.g. "on the computer that did this") — never a guess, never stale data;
 *   - the gateway's implementation lives in apps/ui/src/lib/page-host/tickets.ts and must keep the gateway page exactly as it was;
 *     the phone's lives in apps/approve/src/lib/page-host/tickets.ts and reads the Authority Server only.
 *
 * Two groups of members. The first group is read from the Authority Server and both hosts have it. The second group
 * (`local*`, evidence, tickets-seen) lives only in the gateway's own archive on the computer; the phone leaves it out.
 */
import type { OutcomeResponse, Proposal, ReceiptPage } from '../../types';
import type { AttachmentPreviewResult } from '../../lib/attachment-sealed';
import type { ToolDisplay } from '../../lib/approval-view';
import type {
  LocalAuthorization,
  LocalReceiptEntry,
  ShownSnapshotResponse,
  SignatureStatus,
  TicketHeadlineMaps,
} from './types';

export type { LocalAuthorization, LocalReceiptEntry, ShownSnapshotResponse, SignatureStatus, TicketHeadlineMaps };

export interface TicketsHost {
  // ─── from the Authority Server: every host has these ─────────────────────────────────────────────────────────────────────

  /** Who is looking: whether the person administers a team (the Team tab), that team's id, and the workspace domain. A hook, called during render. */
  useViewer(): { isAdmin: boolean; groupId: string | null; domain: string };
  /** The person's own tickets, newest first (`GET /api/tickets/mine`); `nextBefore` is the cursor for "Load older". */
  getTicketsPage(o: { before?: string; limit?: number }): Promise<ReceiptPage>;
  /** Actions the person approved and the Authority Server then refused: every proposal of the person's queue, the page keeps the refused ones. */
  getProposalsForRefusals(domain: string): Promise<Proposal[]>;
  /** The mandates' own names, by authorization id (`GET /api/mandates/mine`). */
  getMandateTitles(): Promise<Record<string, string>>;
  /** The Authority Server's address, for a ticket's public link. '' = unknown: no link. */
  getAuthorityServerUrl(): Promise<string>;

  // ─── from the Authority Server, but only where the viewer has them (a team admin on the gateway page) ────────────────────

  /** A team's tickets (the Team tab, admins only). Absent = no Team tab. */
  getTeamTicketsPage?(groupId: string, o: { before?: string; limit?: number }): Promise<ReceiptPage>;
  /** The people of the account, to name the owner of a team ticket. */
  listUsers?(): Promise<Array<{ id: string; name: string; email: string }>>;

  // ─── only on the computer: the gateway's own archive ──────────────────────────────────────────────────────────────────────

  /** "New since your last visit": the previous cutoff (ms) and moving it to now. Absent = no such line. */
  getLastSeenTicketsAt?(): Promise<number>;
  markTicketsSeen?(ts: number): Promise<number>;
  /** The evidence bundle (this computer's archive plus the Authority Server's export). Absent = no "Download evidence". */
  fetchEvidenceBundle?(): Promise<{ bundle: Record<string, unknown>; filename: string }>;
  /** The readable mandate behind each ticket (intent, allowed values) and the signature check, kept on this computer. */
  getLocalAuthorizations?(): Promise<{ authorizations: Record<string, LocalAuthorization>; signatures: Record<string, SignatureStatus> }>;
  /** The values the headlines are built from (what was sent / what was approved), kept on this computer. */
  getTicketHeadlines?(): Promise<TicketHeadlineMaps>;
  /** One ticket's complete archive entry: "What was sent", "Result", the complete record. null = no copy here. */
  getArchivedReceipt?(receiptId: string): Promise<LocalReceiptEntry | null>;
  getReceiptAttachmentPreview?(receiptId: string, sha256: string): Promise<AttachmentPreviewResult>;
  /** How each tool shows its values (connector manifests). */
  getToolDisplay?(): Promise<Record<string, ToolDisplay>>;
  /** What this computer's execution journal says happened to the proposal behind a ticket (a ticket is issued before anything runs;
   *  the gateway may then not run it, or the system may refuse it). Absent = no such box. */
  getProposalOutcome?(proposalId: string): Promise<OutcomeResponse>;
  /** A hook: a number that moves when the journal may have changed (read the outcome again). Absent = read once. */
  useOutcomeRound?(): number;
  /** What the approver saw (the snapshot this computer kept). */
  getShownSnapshot?(proposalId: string): Promise<ShownSnapshotResponse>;
}
