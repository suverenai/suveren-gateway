/**
 * What the shared Mandates page needs from whoever renders it (the gateway page or the phone app).
 *
 * Rules (same as host.ts):
 *   - the page never calls fetch itself; every read and action is a member here, or one of the card host's `data` reads;
 *   - a member the host cannot serve is OPTIONAL and left out: the page then hides that part, or shows a plain line saying
 *     where it is (e.g. "on the computer that did this") — never a guess, never stale data;
 *   - the gateway's implementation lives in apps/ui/src/lib/page-host/mandates.ts and must keep the gateway page exactly as it was;
 *     the phone's lives in apps/approve/src/lib/page-host/mandates.ts and reads the Authority Server only.
 *
 * Reads the page takes from the card host's `data` (host.ts): profiles (`listProfiles`, `getProfile`), connector manifests,
 * the gate content of a mandate (`getGateContent`, computer only), the gateway's enriched list, the team profile config, the
 * tickets (`getMyReceiptsPage`, for "used today" and "Tickets under this mandate"), the team-wide usage, and the mandate's
 * intent on a phone (`getMandateIntent`).
 */
import type { ReactNode } from 'react';

/** One mandate of the list, as `GET /api/mandates/mine` serves it (see lib/mandate-rows.ts). */
export interface MandateRow {
  authorization_id: string;
  profile_id: string;
  path: string;
  title: string | null;
  sp_status: string | null;
  frame: Record<string, string | number>;
  required_domains: string[];
  attested_domains: string[];
  missing_domains: string[];
  deferred_commitment_domains: string[];
  created_at: string;
  earliest_expiry: string | null;
  remaining_seconds: number | null;
  /** Phase 6: frozen approver list at authority creation time. */
  approvers_frozen: string[];
  /** Phase 6: true when authority was created above a team cap. */
  above_cap: boolean;
  /** A host that could not check the limits against what was signed leaves them out: the page then shows a line instead. */
  limits_unverified?: boolean;
  /**
   * The scope of the mandate as a host verified it (a phone: opened from the sealed body and hashed to the signed `scope_hash`). Only a
   * host that checked it sets this; absent = nothing to show from the row (the gateway reads the scope from its own gate content).
   */
  scope_shown?: Record<string, string | number>;
  /**
   * Where the mandate applies, when the host can only say what it verified: 'team' (the signed mandate names other approvers) or
   * 'unknown' (nothing signed says; the page prints no "Applies to" line). Absent = the host's session says (the gateway).
   */
  applies_to?: 'team' | 'unknown';
  /** Listed as revoked only because the Authority Server says so (no revoke verified on the host's device chain): the card states it as reported, and the signed tile shows the signed end date. */
  end_reported_only?: boolean;
}

/** A colleague's mandate in the Team tab. */
export type TeamMandateRow = MandateRow & { owner: { userId: string; name?: string; email?: string } };

/** What the page tells the host's actions, and what the host's actions need from the page. */
export interface MandateActionsContext {
  /** The person's own rows as loaded. */
  items: MandateRow[];
  /** A mandate was ended: the page shows it ended at once (before the next read confirms it). */
  markEnded(authorizationId: string): void;
  /** Read the person's own list again (a change or an extension was signed). */
  reloadMine(): void;
  /** Read the team's list again (an admin revoked a colleague's mandate). */
  reloadTeam(): void;
  /** The gate content the page already holds for a mandate (computer only), undefined when not read yet. */
  gateOf(authorizationId: string): import('../../types').GateContentEntry | null | undefined;
}

/**
 * The actions a host runs on mandates: new, change, extend, copy, end. They need the host's own screens and keys (a computer's
 * wizard and Touch ID; a phone's signed end), so the host brings them. A member left out hides that action.
 * Hook-type: called during render, always in the same order.
 */
export interface MandateActions {
  /** Mandates the host holds back (shown on hold by `nodes`, not in the list). */
  heldIds?: ReadonlySet<string>;
  /** The host ends a mandate with a device-signed end: the button says "End", not "Revoke". */
  endWord?: boolean;
  /** The mandate being ended or revoked right now. */
  revokingId?: string | null;
  /** The mandate being copied right now. */
  copyingId?: string | null;
  /** May the person end/revoke this one of their OWN mandates here? Absent = yes when `onRevoke` exists. */
  canRevoke?(row: MandateRow): boolean;
  /** End/Revoke. `ownerLabel` is set for an admin's revoke of a colleague's mandate. Absent: no such button. */
  onRevoke?(authorizationId: string, ownerLabel?: string, areaName?: string): void;
  /** Extend. Absent: no button. */
  onExtend?(row: MandateRow): void;
  /** Edit / Copy / Sign again (the computer's mandate screen). Absent: no such buttons. */
  onCopy?(row: MandateRow, opts?: { asEdit?: boolean }): void;
  /** In the header, right of the title ("+ New mandate"). */
  headerActions?: ReactNode;
  /** Right under the header (the picker of a new mandate). */
  afterHeader?: ReactNode;
  /** At the end of the page (the on-hold cards and the screens an action opens). */
  nodes?: ReactNode;
}

export interface MandatesHost {
  /** This person's own mandates (the Authority Server's list). */
  listMine(): Promise<MandateRow[]>;
  /** A team's mandates, for an admin. Absent: no Team tab. */
  listTeam?(groupId: string): Promise<TeamMandateRow[]>;
  /** The team's admin: may see the Team tab. A hook. Absent: never. */
  useIsTeamAdmin?(): boolean;
  /** The people who can receive a team mandate's intent (those with a key), to tell if the approver list changed. Absent: no drift note. */
  getApproverKeys?(groupId: string, profileId: string): Promise<Array<{ userId: string }>>;
  /** The mandates the person archived on this computer (a local display flag). Absent: no Archived tab, no Archive button. */
  archive?: {
    list(): Promise<string[]>;
    /** Resolves with the persisted list. */
    set(authorizationId: string, archived: boolean): Promise<string[]>;
  };
  /** The mandates the person replaced whose end on the Authority Server is still open (this computer's own record). Absent: no such line. */
  listReplaced?(): Promise<string[]>;
  /** The host's actions (see {@link MandateActions}). */
  useActions(ctx: MandateActionsContext): MandateActions;
}
