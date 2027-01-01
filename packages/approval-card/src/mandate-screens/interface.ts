/**
 * What the step-13 screens read from the gateway, as plain data. The pages and the phone app fill these from the gateway's
 * own routes; the components take nothing else, so the AI can never add text that reaches the person here.
 */

/**
 * Why a mandate is held back, as the screens group it (approved On-hold mockup v2, DEC-109/110/111):
 *  - `alarm`: what arrived does not match what the owner confirmed (the security alarm);
 *  - `rules_changed`: the rules (profile) changed after it was given;
 *  - `touch_missing`: it was given without the owner's touch;
 *  - `device_removed`: nothing is wrong with it, but the device it was given on is no longer in the person's account (removed, or a
 *    recovery with the master code); it is given again, as a new mandate;
 *  - `waiting_confirm`: the owner is not yet confirmed by the team's admin (a calm waiting state, not on hold);
 *  - `not_received`: still on its way to this device (never shown on the gateway; the phone says so after 10 minutes);
 *  - `ended`: the owner ended it (not on hold: it belongs with the ended mandates);
 *  - `unknown`: any other code (neutral wording).
 */
export type HeldReason = 'alarm' | 'rules_changed' | 'touch_missing' | 'device_removed' | 'waiting_confirm' | 'not_received' | 'ended' | 'unknown';

export interface HeldBackMandate {
  mandateId: string;
  /** The area's name (the gateway reads it from the profile). */
  profileName: string;
  /** The mandate's own title when the host knows it (the person's own mandates); null otherwise. */
  title?: string | null;
  /** The owner's name as the gateway knows it (team member list); null when it does not know one. */
  ownerName: string | null;
  ownerIsYou: boolean;
  reason: HeldReason;
  /** The admin who confirms colleagues, for `waiting_confirm`; null when unknown. */
  adminName: string | null;
  /** Personal workspace or a team: only a team's alarm says "tell your admin". Unknown counts as a team. */
  workspace?: 'personal' | 'team';
  /** The gateway's own word: it keeps this mandate but does not use it, and the person may remove it from this computer (C4). */
  removable?: boolean;
  /** Never given on this computer: it is only on the Authority Server's list. The card names that server until the person gives it again. */
  listedBy?: string;
}

/**
 * Gateway code (the MCP server's verdict, GET /api/mandate/held-back; the phone's own grant check) -> reason, by the approved
 * mockup's table. An unknown code is neutral, never an alarm (maintainer, 2026-11-24).
 */
export function heldReason(code: string): HeldReason {
  if (code === 'mandate_body_not_received' || code === 'body_not_received' || code === 'no_grant') return 'not_received';
  if (code === 'grant_check_required' || code === 'mandate_not_granted' || code === 'CHECK_REQUIRED' || code === 'check_required') return 'touch_missing';
  if (code === 'given_on_removed_device') return 'device_removed';
  if (code === 'owner_unknown' || code === 'owner_not_this_person') return 'waiting_confirm';
  if (code === 'profile_hash_mismatch') return 'rules_changed';
  // The Authority Server says it ended, without proof the gateway accepts: the gateway keeps it and uses nothing of it (recheck R4 F2).
  if (code === 'mandate_revoked' || code === 'mandate_ended_at_server') return 'ended';
  if (code === 'mandate_body_mismatch' || code === 'grant_mismatch' || code === 'grant_invalid' || code === 'grant_other_authorization'
    || code === 'grant_other_team' || code === 'mandate_body_refused' || code === 'grant_version_refused'
    // the server sent limits or a mandate that are not what was signed (recheck R4 F1)
    || code === 'bounds_mismatch' || code === 'mandate_signature_invalid') return 'alarm';
  return 'unknown';
}

/** The result of ending a mandate, from the device-signed revoke route (POST /api/mandate/revoke). */
export type EndResult =
  | { ok: true }
  | { ok: false; code: 'already_ended' | 'unknown' | 'offline' | 'other' };

/** One term of a team's rules for an area, as the gateway read them. Labels come from the gateway, never from the AI. */
export interface TeamTerms {
  /** Approver labels (name, else the account's email or id). */
  approvers: string[];
  approvals: number;
  /** Team limits per field: label, value and unit text. */
  limits: Array<{ field: string; label: string; value: number; unit?: string }>;
}

/**
 * Identity codes at the join (DEC-73, design 20.21.5). The gateway computes and compares; the screens only show the
 * person's OWN code and send the code they typed. The control plane (apps/control-plane/src/lib/team-join.ts) implements this
 * for the gateway page; the phone app uses the same shapes. A refusal is a neutral `code` the host maps with {@link joinErrorText}.
 */
export type JoinCheck = { match: true } | { match: false; triesLeft: number };
export type JoinResult<T = object> = ({ ok: true } & T) | { ok: false; code: string; triesLeft?: number };

export interface MemberJoinApi {
  /** The member's own code and where this side stands (survives a reload: the gateway remembers). */
  view(teamId: string): Promise<JoinResult<{ yourCode: string; triesLeft: number; compared: boolean; anchored: boolean; list: 'none' | 'listed' | 'unlisted' | 'again' }>>;
  /** The admin's code as typed; compared by the gateway with the one it computes from the admin's DID. */
  check(teamId: string, code: string): Promise<JoinResult<JoinCheck>>;
  /** The touch: signs the anchor. Only after a match. */
  anchor(teamId: string): Promise<JoinResult>;
}

export interface JoinRequestView {
  userId: string;
  /** From the sign-up; not checked. */
  memberName: string;
  hasDid: boolean;
  triesLeft: number;
  compared: boolean;
  anchor: 'none' | 'ok' | 'invalid';
}

export interface AdminJoinApi {
  view(teamId: string): Promise<JoinResult<{ yourCode: string; requests: JoinRequestView[]; list: { version: number } | null; signingDevices: number; yourName: string; existing: JoinRequestView[] }>>;
  /** The touch: signs member list version 1 (the admin alone). Only for a team with no list. */
  start(teamId: string, password?: undefined, name?: string): Promise<JoinResult<{ version: number }>>;
  check(teamId: string, userId: string, code: string): Promise<JoinResult<JoinCheck>>;
  /** The touch: signs member list version n+1. Only after a match and with the member's anchor verified. */
  add(teamId: string, userId: string): Promise<JoinResult<{ version: number }>>;
}

/**
 * Changes of a team's member list after the join (DEC-73 step 5): remove, new identity, re-sign, hand-over, take-over.
 * The control plane (apps/control-plane/src/lib/team-changes.ts) answers these shapes; the phone app can use the same.
 */
export type RemoveReason = 'left' | 'removed' | 'not_member';
export interface RemoveOfferView { did: string; name: string; reason: RemoveReason }
export interface ReplaceOfferView { oldDid: string; newDid: string | null; name: string; userId: string; triesLeft: number; compared: boolean; anchor: 'none' | 'ok' | 'invalid' }
export interface HandoverStateView { you: 'old_admin' | 'new_admin'; stage: 'named' | 'signed'; newAdminName: string | null }
export interface AdminChangesView {
  role: 'admin'; version: number; yourCode: string;
  remove: RemoveOfferView[]; replace: ReplaceOfferView[]; resign: boolean; handover: HandoverStateView | null;
  candidates: Array<{ did: string; name: string }>;
  /** The code of the list this gateway verified (24 digits). */
  listCode?: string;
}
export interface MemberChangesView { role: 'member'; adminChanged: boolean; adminGone: boolean; handover: HandoverStateView | null; /** As for the admin; null without a verified list. */ listCode?: string | null }
/** The admin's computer cannot verify the list, because the device that signed it is gone: to read, compare and sign again. */
export interface RepairChangesView {
  role: 'repair'; version: number; hash: string; changedAt: number;
  members: Array<{ did: string; name: string; since: number; you: boolean }>;
  off: RemoveOfferView[]; codeNeeded: boolean; compared: boolean; triesLeft: number;
}
/** What the page showed, sent back with the code and the signature: the gateway signs only exactly this. */
export interface RepairShown { version: number; hash: string; off: string[] }
export type TeamChangesView = AdminChangesView | MemberChangesView | RepairChangesView;

export interface TeamChangesApi {
  view(teamId: string): Promise<{ ok: true; changes: TeamChangesView } | { ok: false; code: string }>;
  /** The touch: list without that person. */
  remove(teamId: string, did: string): Promise<JoinResult<{ version: number }>>;
  /** The NEW identity's code as typed; compared by the gateway. */
  replaceCheck(teamId: string, userId: string, oldDid: string, code: string): Promise<JoinResult<JoinCheck>>;
  /** The touch: the list with the old DID replaced by the new one. */
  replace(teamId: string, userId: string, oldDid: string): Promise<JoinResult<{ version: number }>>;
  /** The touch: the same members again, signed by a device that stays. */
  resign(teamId: string): Promise<JoinResult<{ version: number }>>;
  /** The list code a member read, as typed; compared by the gateway with the code of the list shown. */
  repairCheck(teamId: string, shown: RepairShown, code: string): Promise<JoinResult<JoinCheck>>;
  /** The touch: the next version on exactly the list shown, without the people who left. */
  repair(teamId: string, shown: RepairShown): Promise<JoinResult<{ version: number }>>;
  /** The old admin names the new admin (no touch). */
  handoverOffer(teamId: string, did: string): Promise<JoinResult>;
  /** The new admin builds and signs the list (touch). */
  handoverBuild(teamId: string): Promise<JoinResult<{ version: number }>>;
  /** The old admin adds her signature (touch). */
  handoverSign(teamId: string): Promise<JoinResult<{ version: number }>>;
  handoverWithdraw(teamId: string): Promise<JoinResult>;
}
