import { gatewayOutdatedText, type UpdateBy } from '@hap/core/profile-choice';

/**
 * Whether the signed-in person can give a mandate for a profile in the active
 * workspace — the Authority Server's rule (mandate/route.ts, team authority
 * gate), checked on the mandate screen BEFORE the person fills anything in:
 *
 * - personal workspace: always (the sole member is the authority);
 * - team: the profile must have GRANTORS configured (else
 *   PROFILE_NOT_ENABLED_FOR_GROUP), and the person must be one of them (else
 *   OWNER_NOT_APPROVER — the wire code name is unchanged by TR5; see
 *   suveren-as's mandate/route.ts doc comment on why).
 *
 * TR5 (work-plan "Added 2026-10-14 — Team: permissions, above-cap approval,
 * read limits"): who may GRANT (sign) a mandate is `grantors`, a role
 * distinct from `approvers` (who may clear an above-cap proposal) — being an
 * approver no longer implies being allowed to grant, and vice versa. Callers
 * pass `effectiveGrantors(config)` (sp-client.ts) — grantors, falling back
 * to approvers for a config saved before TR5 existed, same fallback the AS
 * itself applies.
 *
 * `isPersonal` is the AS's own discriminator — the personal workspace has a
 * groupId like any team. A snapshot without the flag is treated as a team: that
 * can only block a ceremony the AS would refuse anyway. While the config is still
 * loading the answer is "can", so nothing flickers to blocked; the AS still decides.
 */
export type MandateRight =
  | { can: true }
  | { can: false; code: 'PROFILE_NOT_ENABLED_FOR_GROUP' | 'OWNER_NOT_APPROVER' | 'GATEWAY_OUTDATED'; reason: string; fix: string;
      /** The person is an admin of the team and can enable the area themselves (the caller links to the team's settings). */
      adminCanEnable?: true };

export interface MandateRightInput {
  isPersonal?: boolean;
  configLoaded: boolean;
  /** `effectiveGrantors(config)` — `'all'` (every member), an explicit
   *  userId list, or undefined when there is no config at all. */
  grantors: readonly string[] | 'all' | undefined;
  userId: string | undefined;
  profileName: string;
  teamName?: string | null;
  /** The signed-in person is an admin of the active team (their membership's role). */
  isAdmin?: boolean;
  /** The newest OLDER version of this profile the team has enabled (e.g. "0.10"), when this version is not enabled yet. */
  olderEnabledVersion?: string | null;
  /** The newest version the team has enabled that this gateway does not ship (e.g. "0.12"), when this version is not enabled. */
  enabledNotShipped?: string | null;
  /** Who updates this installation (the gateway's answer). */
  updateBy?: UpdateBy;
}

export function mandateRight(i: MandateRightInput): MandateRight {
  if (i.isPersonal) return { can: true };
  if (!i.configLoaded) return { can: true };
  const team = i.teamName ? `"${i.teamName}"` : 'this team';
  const grantorsEmpty = i.grantors !== 'all' && (i.grantors?.length ?? 0) === 0;
  if (grantorsEmpty && i.enabledNotShipped) {
    // The admin did enable the area, in a version newer than this gateway: nothing for an admin to do (the control plane says the same).
    return { can: false, code: 'GATEWAY_OUTDATED', reason: gatewayOutdatedText({ what: 'team', area: i.profileName, version: i.enabledNotShipped }, i.updateBy ?? 'person'), fix: '' };
  }
  if (grantorsEmpty && i.olderEnabledVersion) {
    // A new version of a profile the team already uses (2026-11-24, after email 0.11 / customers 0.12): the team carries it over
    // only when an admin copies the settings (DEC-105). Say that, not "not enabled".
    return i.isAdmin
      ? {
        can: false, code: 'PROFILE_NOT_ENABLED_FOR_GROUP', adminCanEnable: true,
        reason: `A new version of ${i.profileName} is not enabled in ${team} yet.`,
        fix: `You are an admin of ${team}: in the team's settings, copy the settings from ${i.olderEnabledVersion} to the new version.`,
      }
      : {
        can: false, code: 'PROFILE_NOT_ENABLED_FOR_GROUP',
        reason: `A new version of ${i.profileName} is not enabled in ${team} yet.`,
        fix: `Ask an admin of ${team} to copy its settings from ${i.olderEnabledVersion} to the new version.`,
      };
  }
  if (grantorsEmpty) {
    // An admin is never told to ask an admin: they enable the area themselves.
    if (i.isAdmin) {
      return {
        can: false,
        code: 'PROFILE_NOT_ENABLED_FOR_GROUP',
        reason: `Not enabled in ${team} yet.`,
        fix: `You are an admin of ${team}: enable ${i.profileName} in the team's settings and name who may give its mandates.`,
        adminCanEnable: true,
      };
    }
    return {
      can: false,
      code: 'PROFILE_NOT_ENABLED_FOR_GROUP',
      reason: `Not enabled in ${team}.`,
      fix: `Ask an admin of ${team} to enable ${i.profileName} and name who may give its mandates.`,
    };
  }
  const isGrantor = i.grantors === 'all' || (!!i.userId && i.grantors!.includes(i.userId));
  if (!isGrantor) {
    return {
      can: false,
      code: 'OWNER_NOT_APPROVER',
      reason: `Only ${i.profileName}'s grantors in ${team} can give this — you are not one of them.`,
      fix: `Ask one of them, or a team admin to add you.`,
    };
  }
  return { can: true };
}

/**
 * Is the signed-in person an admin of the active team? The Authority Server's rule: the team's creator
 * (`createdBy`), or a membership that says `role: 'admin'` where an Authority Server reports one.
 */
export function isTeamAdmin(team: { createdBy?: string } | null | undefined, membership: { role?: string } | null | undefined, userId: string | undefined): boolean {
  if (membership?.role === 'admin') return true;
  return !!userId && !!team?.createdBy && team.createdBy === userId;
}
