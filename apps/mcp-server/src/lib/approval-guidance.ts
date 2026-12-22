/**
 * What the AI is told about colleague approval in a team — the facts and the one next step, never a text to recite.
 *
 * In a team the approvers are not named per mandate: the team's settings for a profile (above which limit, who, how many) are
 * copied into every mandate given under it. So the AI never names an approver and never promises one. It needs the rule, and
 * whether the rule can be met today, so that it proposes only a mandate the person can actually give.
 *
 * The facts come from the control plane (control-plane lib/approval-facts.ts); this file only words them. No profile, field or
 * person is named here: labels, limits and names are the team's and the profile's own.
 *
 * DRAFT (all wordings below): to be signed off by the owner. The options are in temp/team-approval-guide-proposal.md.
 */

export interface ApprovalColleague { name: string; ready: boolean; why?: 'no_device' | 'not_listed' }
export interface ApprovalLimit { field: string; label: string; value: number; unit?: string }
export interface ApprovalFacts {
  team: string;
  area: string;
  limits: ApprovalLimit[];
  approvals: number;
  colleagues: ApprovalColleague[];
  ready: boolean;
}

/** A limit's value as the person reads it ("500 EUR", "20 %", "30 min"). */
function valueOf(l: ApprovalLimit): string {
  const u = l.unit;
  if (!u || u === 'count') return String(l.value);
  if (u === 'percent') return `${l.value} %`;
  if (u === 'minutes') return `${l.value} min`;
  if (u === 'hours') return `${l.value} h`;
  if (u.startsWith('currency:')) return `${l.value} ${u.slice('currency:'.length)}`;
  return `${l.value} ${u}`;
}

const limitText = (limits: ApprovalLimit[]): string => limits.map(l => `${l.label} ${valueOf(l)}`).join(', ');
const people = (n: number): string => (n === 1 ? '1 colleague' : `${n} colleagues`);

function joined(names: string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** What is missing, one clause per colleague who cannot approve yet, then the shortfall in numbers. */
function problems(f: ApprovalFacts): string {
  const parts: string[] = [];
  for (const c of f.colleagues) {
    if (c.why === 'no_device') parts.push(`${c.name} has not set up device keys yet`);
    else if (c.why === 'not_listed') parts.push(`${c.name} is not on the team's member list`);
  }
  if (f.colleagues.length < f.approvals) parts.push(`the team names ${people(f.colleagues.length)} to approve but needs ${f.approvals}`);
  return parts.join('; ');
}

/**
 * The ONE next step for the person (the AI says it in its own words, short). The first that applies, in the order the person can
 * act on it: their colleague first (nobody else can do it), then the team admin.
 */
export function approvalNextStep(f: ApprovalFacts): string {
  const noDevice = f.colleagues.filter(c => c.why === 'no_device').map(c => c.name);
  if (noDevice.length > 0) return `${joined(noDevice)} ${noDevice.length === 1 ? 'sets' : 'set'} up device keys on a computer or the phone.`;
  const notListed = f.colleagues.filter(c => c.why === 'not_listed').map(c => c.name);
  if (notListed.length > 0) return `A team admin puts ${joined(notListed)} on the team's member list.`;
  return 'A team admin adds another approver, or lowers the number of approvals, under **Team → Manage this team in your Authority Server**.';
}

/** For `list-authorizations(domain)`: the rule of the team for this area, as a line of facts under the area's mandate line. */
export function approvalLine(f: ApprovalFacts): string {
  const rule = `in "${f.team}", an action above ${limitText(f.limits)} waits for ${people(f.approvals)} to approve (${f.colleagues.length > 0 ? joined(f.colleagues.map(c => c.name)) : 'nobody is named yet'})`;
  if (f.ready) {
    return `    team approval: ${rule}. All of them can approve now. The team sets this, not you: never name or promise an approver. A limit above that is fine to propose.`;
  }
  return `    team approval: ${rule}, but that cannot be given yet: ${problems(f)}. Do not propose a limit above ${limitText(f.limits)} for ${f.area}; propose up to it, or tell the person the one next step: ${approvalNextStep(f)}`;
}

/**
 * The refusal of a proposal before it exists (create/change a mandate): the facts and the one next step. `exceeds` names the
 * limits the proposal puts above what one person may give alone; without it, no mandate of this area can be given in this team yet.
 */
export function approvalNotReadyText(f: ApprovalFacts, exceeds?: string[]): string {
  const scope = exceeds && exceeds.length > 0
    ? `The limit you proposed for ${joined(exceeds)} is above ${limitText(f.limits)}, and above that a colleague has to approve.`
    : `In "${f.team}" an action above ${limitText(f.limits)} needs a colleague to approve, and no mandate for ${f.area} can be given there until that works.`;
  const fix = exceeds && exceeds.length > 0 ? ` You may propose a limit up to ${limitText(f.limits)} instead.` : '';
  return `Not proposed: ${scope} It cannot work yet: ${problems(f)}.${fix} Tell the person the one next step: ${approvalNextStep(f)}`;
}
