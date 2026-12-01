/**
 * What the shared Approvals page needs from whoever renders it (the gateway page or the phone app).
 *
 * Rules (same as host.ts):
 *   - the page never calls fetch itself; every read and action is a member here;
 *   - a member the host cannot serve is OPTIONAL and left out: the page then hides that part, or shows a plain line saying
 *     where it is (e.g. "on the computer that did this") — never a guess, never stale data;
 *   - the gateway's implementation lives in apps/ui/src/lib/page-host/approvals.ts and must keep the gateway page exactly as it was;
 *     the phone's lives in apps/approve/src/lib/page-host/approvals.ts and reads the Authority Server only.
 *   - hook members are stable module-level functions (called during render, always in the same order).
 *
 * The page owns what is the same everywhere: the title, the "Show" menu (For me / Others / All), the count line, the rows, the
 * "Others" cards with Cancel / Withdraw, the All view's filters. The decisions themselves are never here: a card is decided
 * where the host decides (the gateway's slide-in panel, the phone's signed device decision).
 */
import type { ComponentType, ReactNode } from 'react';
import type { ExecutionReceipt, IntegrationManifest, Proposal } from '../../types';
import type { ThreadItem } from './thread';

/** One approval waiting for this person. */
export interface ApprovalsQueueEntry {
  id: string;
  proposal: Proposal;
  /** 'queue' = decided through the workspace queue; 'approver' = above-limit approver route (the row says other people are involved). */
  route: 'queue' | 'approver';
}

/** The host's own parts of the "For me" view (the phone: gives to sign, change requests, the person's mandates, notices). */
export interface ApprovalsMeExtras {
  /** Under the header, before the list: notices, offers, items that wait besides the requests. */
  top?: ReactNode;
  /** Rows drawn first inside the list (the phone: a computer's change requests). */
  firstRows?: ReactNode;
  /** Something besides the requests waits, or a read failed: the page does not say "Nothing waiting for you.". */
  hideEmpty?: boolean;
  /** Below the list. */
  bottom?: ReactNode;
}

export interface ApprovalsQueueState {
  /** Oldest first. */
  entries: ApprovalsQueueEntry[];
  /** The lists have answered at least once; until then the list is drawn greyed out at its real place. */
  loaded: boolean;
  /** The signed-in account id. */
  userId: string;
  /** Connector manifests (for the row's summary). Empty where the host has none. */
  manifests: IntegrationManifest[];
  /** Mandate titles by authorization id (the row's mandate line). */
  titles: Record<string, string>;
  /** The accessible name of the greyed-out list while it loads (default "Loading"). */
  loadingLabel?: string;
  /** The person clicked a row: the host shows that approval's card. */
  open(id: string): void;
  /** Read the lists again (after a decision somewhere else on the page). */
  refresh(): void | Promise<void>;
  extras?: ApprovalsMeExtras;
}

/** Proposals waiting on other people (the proposer's own, and ones this person approved that need more approvals). */
export interface ApprovalsOthersState {
  proposals: Proposal[];
  /** The last read failed: the page shows this line instead of a list (never an older list as if current). Absent: no such state. */
  error?: string | null;
  refresh(): void | Promise<void>;
}

/** The recent thread: proposals, and (status "all") tickets. */
export interface ApprovalsThreadState {
  proposals: Proposal[];
  receipts: ExecutionReceipt[];
  /** The first read is still out. */
  loading: boolean;
  /** The last read failed: the page shows this line instead of a list (never an older list as if current). Absent: no such state. */
  error?: string | null;
  refresh(): void | Promise<void>;
}

/** Who has to approve an above-limit action, by name, and why it is above the limit. */
export interface ApprovalsTeamInfo {
  requiredApprovals: number;
  /** userId -> display name. */
  nameOf(userId: string): string;
  /** Why this proposal is above the limit — null when it cannot be read from real data. */
  aboveCapReason: { fieldLabel: string; cap: number | string; value?: number | string } | null;
}

export interface ApprovalsHost {
  /** The approvals waiting for this person ("For me"). */
  useQueue(): ApprovalsQueueState;
  /**
   * The host's own deep link to one approval (the gateway: `?open=<id>`): once the queue is loaded, opens it. Absent on a host
   * that has none.
   */
  useOpenLink?(queue: { loaded: boolean; ids: string[]; open(id: string): void }): void;
  /** "Others". `enabled` is true while that view is on screen (a host that reads on demand reads only then). */
  useOthers(enabled: boolean): ApprovalsOthersState;
  /** "All". `status` is the page's Pending / All chip. */
  useThread(status: 'pending' | 'all', enabled: boolean): ApprovalsThreadState;
  /** One entry of the thread: a waiting proposal is a card, the rest are records. `onDecided` re-reads everything. */
  ThreadItemView: ComponentType<{ item: ThreadItem; onDecided: () => void }>;
  /**
   * Who must approve, by name — for the "Others" cards. Absent where the host cannot read the team (the phone): the card then
   * shows the action and its age only, never a raw id.
   */
  useTeamInfo?(proposal: Proposal): ApprovalsTeamInfo;
  /** The proposal's creator ends it where it is still pending (the approvers' route). Absent: the card has no Cancel button. */
  cancel?(proposal: Proposal): Promise<void>;
  /** The proposer withdraws their own above-limit proposal. Absent: the card has no Withdraw button. */
  withdraw?(proposal: Proposal): Promise<void>;
}
