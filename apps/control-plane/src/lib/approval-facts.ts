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
 */
import { checkGroupCeilings, HapError, type AgentProfile } from '@hap/core';
import { approvalCapsOf, limitsOf, memberLabel, type TeamTerms } from './mandate-change-view';
import { MandateRefused, resolveWorkspaceAndRight, type CeremonyDeps, type MandateRequest } from './mandate-ceremony';

export interface ApprovalColleague {
  name: string;
  ready: boolean;
  /** `no_device`: no device keys yet. `not_listed`: not on the team's verified member list. */
  why?: 'no_device' | 'not_listed';
}

export interface ApprovalFacts {
  team: string;
  /** The profile as the person knows it ("Payments"). */
  area: string;
  /** The team's limits above which a colleague must approve, by the profile's own names. */
  limits: TeamTerms['limits'];
  /** How many different colleagues must approve one action. */
  approvals: number;
  /** The team's approvers other than the person. */
  colleagues: ApprovalColleague[];
  /** Every colleague is ready and there are at least as many as approvals: a mandate with approval can be given now. */
  ready: boolean;
}

type Resolved = Awaited<ReturnType<typeof resolveWorkspaceAndRight>>;
type Deps = Pick<CeremonyDeps, 'as' | 'user' | 'grants'>;

const nameOfProfile = (p: AgentProfile): string => p.name ?? p.id.replace(/@.*$/, '').split('/').pop() ?? p.id;

/** The facts for a resolved workspace; null when nobody has to approve anything (Personal, no approvers, no approval cap). */
export async function approvalFactsFrom(r: Pick<Resolved, 'group' | 'isPersonal' | 'profile' | 'approvers' | 'teamCaps' | 'teamApprovals' | 'teamEligible'>, deps: Deps): Promise<ApprovalFacts | null> {
  if (r.isPersonal) return null;
  const caps = approvalCapsOf({ approvers: r.approvers, caps: r.teamCaps }, r.profile);
  if (Object.keys(caps).length === 0) return null;
  const me = deps.user?.id;
  const approvals = r.teamApprovals ?? 1;

  const g = await deps.as('GET', `/api/groups/${encodeURIComponent(r.group.id)}`);
  const members = (g.status === 200 ? g.body?.members ?? [] : []) as Array<{ id: string; name?: string; email?: string }>;
  const labelOf = (id: string): string => { const m = members.find(x => x.id === id); return m ? memberLabel(m) : 'a colleague'; };

  const colleagues: ApprovalColleague[] = [];
  const seen = new Set<string>();
  for (const e of r.teamEligible ?? []) {
    if (e.user_id === me || seen.has(e.user_id)) continue;
    seen.add(e.user_id);
    const name = labelOf(e.user_id);
    if (e.did === null) { colleagues.push({ name, ready: false, why: 'no_device' }); continue; }
    // Without device keys on this gateway there is no member list to hold anyone to: the Authority Server alone decides.
    let listed = true;
    if (deps.grants?.active()) {
      try { listed = await deps.grants.ownerKnownFresh(e.did); } catch { listed = deps.grants.ownerKnown(e.did); }
    }
    colleagues.push(listed ? { name, ready: true } : { name, ready: false, why: 'not_listed' });
  }
  const ready = colleagues.length >= approvals && colleagues.every(c => c.ready);
  return { team: r.group.name, area: nameOfProfile(r.profile), limits: limitsOf(caps, r.profile), approvals, colleagues, ready };
}

/** The facts for a profile, before any limits exist (what `list-authorizations` tells the AI). */
export async function approvalFactsFor(req: Pick<MandateRequest, 'team' | 'profile' | 'workspaceOf'>, deps: CeremonyDeps): Promise<ApprovalFacts | null> {
  return approvalFactsFrom(await resolveWorkspaceAndRight(req, deps), deps);
}

/**
 * The AI's proposal is checked against the same rule the give will meet, so nobody is asked to approve a mandate that cannot
 * be given. Only on a gateway with device keys (the member list exists only there); elsewhere the Authority Server alone decides.
 * Refuses with `approval_not_ready` and the facts; a mandate whose limits stay within the team's caps and whose colleagues are all
 * ready is not touched.
 */
export async function approvalGate(
  plan: { groupId: string; groupName: string; isPersonal: boolean; profile: AgentProfile; bounds: Record<string, string | number>; approvers: string[]; team: { approvals?: number; caps: Record<string, unknown>; eligible?: Array<{ user_id: string; did: string | null }> } | null },
  deps: Deps,
): Promise<void> {
  if (!plan.team || !deps.grants?.active()) return;
  const facts = await approvalFactsFrom(
    { group: { id: plan.groupId, name: plan.groupName }, isPersonal: plan.isPersonal, profile: plan.profile, approvers: plan.approvers, teamCaps: plan.team.caps, teamApprovals: plan.team.approvals, teamEligible: plan.team.eligible },
    deps,
  );
  if (!facts || facts.ready) return;
  // A colleague who is not ready blocks every give in this team and profile; too few colleagues only blocks a limit above a cap.
  const blocking = facts.colleagues.some(c => !c.ready);
  let exceeds: string[] = [];
  if (!blocking) {
    const caps = approvalCapsOf({ approvers: plan.approvers, caps: plan.team.caps }, plan.profile);
    try {
      checkGroupCeilings(plan.bounds as never, plan.profile, { hard: caps, approval: {} } as never);
    } catch (e) {
      if (!(e instanceof HapError || e instanceof Error)) throw e;
      exceeds = facts.limits.map(l => l.label);
    }
    if (exceeds.length === 0) return;
  }
  throw new MandateRefused(
    `A colleague has to approve above ${facts.limits.map(l => l.label).join(', ')} in "${facts.team}", and that cannot be given yet.`,
    'approval_not_ready',
    { approval: facts, ...(exceeds.length > 0 ? { exceeds } : {}) },
  );
}
