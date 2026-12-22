/**
 * Who has to approve, above what, and can they right now: the facts an AI needs before it proposes a mandate in a team.
 *
 * In a team the approvers are not named per mandate. The team's settings for a profile (the Authority Server's profile-config:
 * caps of the kind "approval", the approvers, the number of approvals) are copied into every mandate given under it
 * (lib/mandate-grants.ts `teamFields`). So the AI never names an approver; it needs to know the rule and whether it can be
 * met today, so that it neither promises an approval nobody can give nor proposes a limit that cannot be given.
 *
 * Readiness mirrors `teamFields` and `planGrant` in lib/mandate-grants.ts, which are the ground truth: a give is refused
 * when ANY approver has no device chain (approver_has_no_chain) or is not on the team's verified member list
 * (team_list_unavailable / approver_not_in_team_list), whatever the limits. When fewer ready colleagues than approvals
 * remain, the approval caps are treated as hard and a limit above one is refused (cap_exceeded). The person who gives the
 * mandate never counts as an approver of their own action (the Authority Server excludes the proposer).
 *
 * Nothing here names a profile or a field: the caps and the labels come from the team settings and the profile.
 *
 * Said only where it is true: on a gateway with device keys set up AND when the Authority Server sends `eligible_approvers`. Otherwise
 * (device keys off, no chain here, an Authority Server without device keys) the gateway holds no one to a member list and the
 * Authority Server alone decides: nothing is said and nothing is refused, exactly as before.
 *
 * Names: only those the team's admin signed in the member list this gateway verified (never the Authority Server's own records, never
 * an id or an email); control characters are removed and the length is capped. A colleague without a verified name has none.
 */
import { exceedsCap, type AgentProfile } from '@hap/core';
import { approvalCapsOf, limitsOf, type TeamTerms } from './mandate-change-view';
import { MandateRefused, resolveWorkspaceAndRight, type CeremonyDeps, type MandateRequest } from './mandate-ceremony';

export interface ApprovalColleague {
  /** The name the admin signed in the verified member list; absent when there is none (then the colleague is spoken of generically). */
  name?: string;
  ready: boolean;
  /** `no_device`: no device keys yet. `not_listed`: not on the team's verified member list. */
  why?: 'no_device' | 'not_listed';
}

export interface ApprovalFacts {
  team: string;
  /** The profile as the person knows it ("Payments"). */
  area: string;
  /** The team's limits above which a colleague must approve, by the profile's own names. Empty: the team names approvers but no limit needs them. */
  limits: TeamTerms['limits'];
  /** How many different colleagues must approve one action. */
  approvals: number;
  /** The team's approvers other than the person. */
  colleagues: ApprovalColleague[];
  /** A give in this team and area can be made now: every colleague is ready and, where a limit needs them, there are as many as approvals. */
  ready: boolean;
}

type Resolved = Awaited<ReturnType<typeof resolveWorkspaceAndRight>>;
type Deps = Pick<CeremonyDeps, 'as' | 'user' | 'grants'>;

const nameOfProfile = (p: AgentProfile): string => p.name ?? p.id.replace(/@.*$/, '').split('/').pop() ?? p.id;

/** A name from the signed list, made safe to hand to an AI: no control characters, one line, at most 40 characters. */
export function safeName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const t = raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40).trim();
  return t || undefined;
}

/**
 * The facts for a resolved workspace; null when there is nothing to say: Personal, device keys not on here, no `eligible_approvers`
 * from the Authority Server, or no colleague takes part and no limit needs one.
 */
export async function approvalFactsFrom(r: Pick<Resolved, 'group' | 'isPersonal' | 'profile' | 'approvers' | 'teamCaps' | 'teamApprovals' | 'teamEligible'>, deps: Deps): Promise<ApprovalFacts | null> {
  if (r.isPersonal || !deps.grants?.active() || !Array.isArray(r.teamEligible)) return null;
  const caps = approvalCapsOf({ approvers: r.approvers, caps: r.teamCaps }, r.profile);
  const me = deps.user?.id;
  const approvals = r.teamApprovals ?? 1;

  const colleagues: ApprovalColleague[] = [];
  const seen = new Set<string>();
  for (const e of r.teamEligible) {
    if (e.user_id === me || seen.has(e.user_id)) continue;
    seen.add(e.user_id);
    if (e.did === null) { colleagues.push({ ready: false, why: 'no_device' }); continue; }
    let listed: boolean;
    try { listed = await deps.grants.ownerKnownFresh(e.did); } catch { listed = deps.grants.ownerKnown(e.did); }
    if (!listed) { colleagues.push({ ready: false, why: 'not_listed' }); continue; }
    const name = safeName(deps.grants.verifiedName(e.did));
    colleagues.push({ ...(name ? { name } : {}), ready: true });
  }
  const limited = Object.keys(caps).length > 0;
  const ready = colleagues.every(c => c.ready) && (!limited || colleagues.length >= approvals);
  // No limit needs a colleague and every colleague is ready: nothing to say. (A colleague who is not ready still blocks the give.)
  if (!limited && ready) return null;
  return { team: r.group.name, area: nameOfProfile(r.profile), limits: limitsOf(caps, r.profile), approvals, colleagues, ready };
}

/** The facts for a profile, before any limits exist (what `list-authorizations` tells the AI). */
export async function approvalFactsFor(req: Pick<MandateRequest, 'team' | 'profile' | 'workspaceOf'>, deps: CeremonyDeps): Promise<ApprovalFacts | null> {
  return approvalFactsFrom(await resolveWorkspaceAndRight(req, deps), deps);
}

/**
 * The AI's proposal is checked against the same rule the give will meet, so nobody is asked to approve a mandate that cannot
 * be given. Refuses with `approval_not_ready` and the facts. `exceeds` names only the limits the proposal really puts above what
 * one person may give alone. Nothing is refused where the facts say nothing (see the module comment).
 */
export async function approvalGate(
  plan: { groupId: string; groupName: string; isPersonal: boolean; profile: AgentProfile; bounds: Record<string, string | number>; approvers: string[]; team: { approvals?: number; caps: Record<string, unknown>; eligible?: Array<{ user_id: string; did: string | null }> } | null },
  deps: Deps,
): Promise<void> {
  if (!plan.team) return;
  const facts = await approvalFactsFrom(
    { group: { id: plan.groupId, name: plan.groupName }, isPersonal: plan.isPersonal, profile: plan.profile, approvers: plan.approvers, teamCaps: plan.team.caps, teamApprovals: plan.team.approvals, teamEligible: plan.team.eligible },
    deps,
  );
  if (!facts || facts.ready) return;
  // A colleague who is not ready blocks every give in this team and area; too few colleagues only blocks a limit above a cap.
  const blocking = facts.colleagues.some(c => !c.ready);
  let exceeds: string[] = [];
  if (!blocking) {
    const caps = approvalCapsOf({ approvers: plan.approvers, caps: plan.team.caps }, plan.profile);
    const defs = (plan.profile.boundsSchema?.fields ?? {}) as Record<string, never>;
    const over = Object.entries(caps).filter(([field, cap]) => {
      const v = plan.bounds[field];
      return v !== undefined && exceedsCap(v, cap, defs[field]);
    }).map(([field]) => field);
    exceeds = facts.limits.filter(l => over.includes(l.field)).map(l => l.label);
    if (exceeds.length === 0) return;
  }
  throw new MandateRefused(
    `A colleague has to approve in "${facts.team}", and that cannot be given yet.`,
    'approval_not_ready',
    { approval: facts, ...(exceeds.length > 0 ? { exceeds } : {}) },
  );
}
