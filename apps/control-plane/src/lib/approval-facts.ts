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
 * Limits: classified by the SAME rule as hap-core `checkGroupCeilings` (an approval cap on a field that is not per_transaction, or that the
 * gatekeeper enforces, is a hard cap), and only fields the profile defines are named. Strings from the Authority Server (team and profile
 * names, cap keys) are passed through an allowlist (lib/safe-text.ts) here and the AI-facing side takes labels from its own verified copy of the profile.
 *
 * Names: only those the team's admin signed in the member list this gateway verified (never the Authority Server's own records, never
 * an id or an email); control characters are removed and the length is capped. A colleague without a verified name has none.
 */
import { checkGroupCeilings, HapError, type AgentProfile } from '@hap/core';
import { allowlisted, safeId } from './safe-text';
import { MandateRefused, resolveWorkspaceAndRight, type CeremonyDeps, type MandateRequest } from './mandate-ceremony';

export interface ApprovalColleague {
  /** The name the admin signed in the verified member list; absent when there is none (then the colleague is spoken of generically). */
  name?: string;
  ready: boolean;
  /**
   * `no_device`: no device chain (or none that can be read). `not_listed`: the verified member list does not hold them.
   * `list_unavailable`: the list could not be verified now (see `listCause`). `unresolved`: the Authority Server named someone it cannot
   * account for (the give refuses it). `chain_problem`: their chain differs from what was verified before, or does not verify.
   * `own_no_device`: the person's own entry has no device chain.
   */
  why?: 'no_device' | 'not_listed' | 'list_unavailable' | 'unresolved' | 'chain_problem' | 'own_no_device';
}

export interface ApprovalLimit { field: string; value: number | string }

export interface ApprovalFacts {
  /** Sanitised. */
  team: string;
  /** The profile's id as the Authority Server served it (sanitised); the AI side looks up its OWN copy and takes every label from that. */
  profileId: string;
  /** Limits above which a colleague must approve: caps that really allow approval above them (checkGroupCeilings' rule). */
  limits: ApprovalLimit[];
  /** Limits nobody can lift (hard caps, and approval caps hap-core treats as hard). */
  hardLimits: ApprovalLimit[];
  /** A cap of the team could not be read (a value that is neither a number nor a string): the give cannot be trusted to hold it. */
  limitsUnreadable: boolean;
  /** How many different colleagues must approve one action. */
  approvals: number;
  /** The team's approvers other than the person. */
  colleagues: ApprovalColleague[];
  /** Why no member list is in force, when a colleague is `list_unavailable`. */
  listCause?: 'locked' | 'offline' | 'blocked' | 'team_list_missing' | 'team_anchor_missing' | 'stale';
  /** A give in this team and area can be made now: every colleague is ready and, where a limit needs them, there are as many as approvals. */
  ready: boolean;
}

type Resolved = Awaited<ReturnType<typeof resolveWorkspaceAndRight>>;
type Deps = Pick<CeremonyDeps, 'as' | 'user' | 'grants'>;

const DID = /^did:key:z[1-9A-HJ-NP-Za-km-z]{20,128}$/;   // as lib/mandate-grants.ts
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A string from outside, made safe to hand to an AI: the allowlist of lib/safe-text.ts, at most 40 code points. */
export function safeName(raw: unknown): string | undefined { return allowlisted(raw, 40); }

/**
 * The team's caps for a profile, classified as `teamFields` (lib/mandate-grants.ts) and hap-core `checkGroupCeilings` do: an `approval` cap
 * stays one only on a numeric per_transaction field the gatekeeper does not enforce and only where the team has approvers; every other
 * cap is hard. A cap on a field the profile does not define is ignored (checkGroupCeilings ignores it too). `unreadable`: a cap on a
 * defined field whose value is neither a number nor a string.
 */
export function classifyCaps(team: { approvers: string[]; caps: Record<string, unknown> }, profile: AgentProfile): { approval: Record<string, number>; hard: Record<string, number | string>; unreadable: string[] } {
  const defs = (profile.boundsSchema?.fields ?? {}) as unknown as Record<string, { enforcedBy?: string; boundType?: { kind?: string } } | undefined>;
  const approval: Record<string, number> = {};
  const hard: Record<string, number | string> = {};
  const unreadable: string[] = [];
  for (const [field, raw] of Object.entries(team.caps ?? {})) {
    const def = defs[field];
    if (field === 'profile' || !def || !def.boundType) continue;
    const cfg = isObj(raw) ? raw : { value: raw };
    const value = cfg.value;
    if (typeof value !== 'number' && typeof value !== 'string') { unreadable.push(field); continue; }
    const stored = cfg.kind === 'hard' ? 'hard' : 'approval';
    const first = team.approvers.length === 0 || def.enforcedBy === 'gatekeeper' || def.boundType.kind === 'enum' ? 'hard' : stored;
    const really = first === 'approval' && typeof value === 'number' && def.boundType.kind === 'per_transaction' && def.enforcedBy !== 'gatekeeper';
    if (really) approval[field] = value as number; else hard[field] = value;
  }
  return { approval, hard, unreadable };
}

const limitsOf = (caps: Record<string, number | string>): ApprovalLimit[] =>
  Object.entries(caps).sort(([a], [b]) => (a < b ? -1 : 1)).map(([field, value]) => ({ field: safeId(field) ?? '', value: typeof value === 'string' ? (allowlisted(value, 40) ?? '') : value })).filter(l => l.field);

/**
 * The facts for a resolved workspace; null when there is nothing to say: Personal, device keys not on here, no `eligible_approvers`
 * from the Authority Server, a number of approvals that is not an integer of at least 1, or no limit to state and everyone ready.
 * Where the give would refuse, the facts say "not ready" (an entry the Authority Server cannot account for, the person's own entry without
 * a chain, a chain that cannot be verified, a cap that cannot be read).
 */
export async function approvalFactsFrom(r: Pick<Resolved, 'group' | 'isPersonal' | 'profile' | 'approvers' | 'teamCaps' | 'teamApprovals' | 'teamEligible'>, deps: Deps): Promise<ApprovalFacts | null> {
  if (r.isPersonal || !deps.grants?.active() || !Array.isArray(r.teamEligible)) return null;
  if (r.teamApprovals !== undefined && !(Number.isInteger(r.teamApprovals) && r.teamApprovals >= 1)) return null;
  const { approval, hard, unreadable } = classifyCaps({ approvers: r.approvers, caps: r.teamCaps }, r.profile);
  const me = deps.user;
  const approvals = r.teamApprovals ?? 1;

  // As teamFields reads it. An entry it cannot account for (not an approver of this team, a malformed DID, not an object) is a refusal
  // there, so it is a colleague who is not ready here; the same DID counts once; the person's own entry without a chain is a refusal too.
  const colleagues: ApprovalColleague[] = [];
  const seenUser = new Set<string>();
  const seenDid = new Set<string>();
  let listUnavailable = false;
  for (const e of r.teamEligible as unknown[]) {
    if (!isObj(e) || typeof e.user_id !== 'string' || !r.approvers.includes(e.user_id) || (e.did !== null && (typeof e.did !== 'string' || !DID.test(e.did)))) {
      colleagues.push({ ready: false, why: 'unresolved' });
      continue;
    }
    if (e.user_id === me?.id || (typeof e.did === 'string' && e.did === me?.did)) {
      if (e.did === null) colleagues.push({ ready: false, why: 'own_no_device' });
      continue;
    }
    if (seenUser.has(e.user_id) || (typeof e.did === 'string' && seenDid.has(e.did))) continue;
    seenUser.add(e.user_id);
    if (e.did === null) { colleagues.push({ ready: false, why: 'no_device' }); continue; }
    const did = e.did as string;
    seenDid.add(did);
    let listed: boolean;
    try { listed = await deps.grants.ownerKnownFresh(did); } catch { listed = deps.grants.ownerKnown(did); }
    if (!listed) {
      if (deps.grants.listVerified()) colleagues.push({ ready: false, why: 'not_listed' });
      else { listUnavailable = true; colleagues.push({ ready: false, why: 'list_unavailable' }); }
      continue;
    }
    const chain = await deps.grants.approverChain(did);
    if (chain === 'no_device') { colleagues.push({ ready: false, why: 'no_device' }); continue; }
    if (chain !== 'ok') { colleagues.push({ ready: false, why: 'chain_problem' }); continue; }
    const name = safeName(deps.grants.verifiedName(did));
    colleagues.push({ ...(name ? { name } : {}), ready: true });
  }
  const limited = Object.keys(approval).length > 0;
  const ready = unreadable.length === 0 && colleagues.every(c => c.ready) && (!limited || colleagues.length >= approvals);
  // Nothing to say: no limit needs a colleague, none is held back, and no hard limit is stated.
  if (!limited && ready && Object.keys(hard).length === 0) return null;
  return {
    team: safeName(r.group.name) ?? 'the team', profileId: safeId(r.profile.id) ?? '',
    limits: limitsOf(approval), hardLimits: limitsOf(hard), limitsUnreadable: unreadable.length > 0, approvals, colleagues,
    ...(listUnavailable ? { listCause: deps.grants.listCause() } : {}), ready,
  };
}

/** The facts for a profile, before any limits exist (what `list-authorizations` tells the AI). */
export async function approvalFactsFor(req: Pick<MandateRequest, 'team' | 'profile' | 'workspaceOf'>, deps: CeremonyDeps): Promise<ApprovalFacts | null> {
  return approvalFactsFrom(await resolveWorkspaceAndRight(req, deps), deps);
}

/** Which of these caps does the proposal exceed, by hap-core's own rule (including an omitted optional bound under a ceiling)? One field at a time. */
function exceeded(bounds: Record<string, string | number>, profile: AgentProfile, caps: Record<string, number | string>): string[] {
  return Object.entries(caps).filter(([field, cap]) => {
    try { checkGroupCeilings(bounds as never, profile, { hard: { [field]: cap } }); return false; } catch (e) {
      if (e instanceof HapError && e.code === 'GROUP_CAP_EXCEEDED') return true;
      throw e;
    }
  }).map(([field]) => field);
}

/**
 * The AI's proposal is checked against the same rule the give will meet, so nobody is asked to approve a mandate that cannot
 * be given. Refuses with `approval_not_ready` (a colleague cannot take part, or too few for a limit above a cap) or
 * `team_limit_exceeded` (above a limit nobody can lift, a required limit left out, or a team limit that cannot be read), with the facts.
 * `exceeds` names only the fields really exceeded; `omitted` those among them the proposal left out. Nothing is refused where the facts
 * say nothing (see the module comment).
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
  if (!facts) return;
  const { approval, hard } = classifyCaps({ approvers: plan.approvers, caps: plan.team.caps }, plan.profile);
  const omittedOf = (fields: string[]) => fields.filter(f => plan.bounds[f] === undefined || plan.bounds[f] === null);
  // A limit nobody can lift, or one that cannot be read: refused whoever is ready.
  const overHard = exceeded(plan.bounds, plan.profile, hard);
  if (overHard.length > 0 || facts.limitsUnreadable) {
    throw new MandateRefused(`The proposal is above a limit "${facts.team}" does not allow.`, 'team_limit_exceeded', { approval: facts, exceeds: overHard, omitted: omittedOf(overHard) });
  }
  if (facts.ready) return;
  // A colleague who is not ready blocks every give in this team and area; too few colleagues only blocks a limit above a cap
  // (then the approval caps count as hard, as `teamFields` does).
  const blocking = facts.colleagues.some(c => !c.ready);
  let exceeds: string[] = [];
  if (!blocking) {
    exceeds = exceeded(plan.bounds, plan.profile, approval);
    if (exceeds.length === 0) return;
  }
  throw new MandateRefused(
    `A colleague has to approve in "${facts.team}", and that cannot be given yet.`,
    'approval_not_ready',
    { approval: facts, ...(exceeds.length > 0 ? { exceeds, omitted: omittedOf(exceeds) } : {}) },
  );
}
