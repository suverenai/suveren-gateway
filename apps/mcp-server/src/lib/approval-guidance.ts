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

/** `name` is only ever one the team's admin signed in the verified member list; a colleague without one is spoken of generically. */
export interface ApprovalColleague { name?: string; ready: boolean; why?: 'no_device' | 'not_listed' }
export interface ApprovalLimit { field: string; label: string; value: number; unit?: string }
export interface ApprovalFacts {
  team: string;
  area: string;
  /** Empty: the team names approvers but no limit needs them; a colleague who is not ready still blocks the area. */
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

/** Colleagues by their verified names; those without one by number ("Ben and 1 other colleague", "2 colleagues"). */
function who(cs: ApprovalColleague[]): string {
  const named = cs.filter(c => c.name).map(c => c.name as string);
  const rest = cs.length - named.length;
  if (named.length === 0) return rest === 1 ? 'a colleague' : `${rest} colleagues`;
  if (rest === 0) return joined(named);
  return `${joined(named)} and ${rest} other ${rest === 1 ? 'colleague' : 'colleagues'}`;
}

/** A colleague who is not ready blocks every mandate of the area in this team (the give refuses it); too few colleagues only blocks a limit above a cap. */
const blocks = (f: ApprovalFacts): boolean => f.colleagues.some(c => !c.ready);

/** What is missing, per kind of problem, then the shortfall in numbers. */
function problems(f: ApprovalFacts): string {
  const parts: string[] = [];
  const noDevice = f.colleagues.filter(c => c.why === 'no_device');
  const notListed = f.colleagues.filter(c => c.why === 'not_listed');
  if (noDevice.length > 0) parts.push(`${who(noDevice)} ${noDevice.length === 1 ? 'has' : 'have'} not set up device keys yet`);
  if (notListed.length > 0) parts.push(`${who(notListed)} ${notListed.length === 1 ? 'is' : 'are'} not on the team's member list`);
  if (f.limits.length > 0 && f.colleagues.length < f.approvals) parts.push(`the team names ${people(f.colleagues.length)} to approve but needs ${f.approvals}`);
  return parts.join('; ');
}

/**
 * The ONE next step for the person (the AI says it in its own words, short). The first that applies, in the order the person can
 * act on it: their colleague first (nobody else can do it), then the team admin.
 */
export function approvalNextStep(f: ApprovalFacts): string {
  const noDevice = f.colleagues.filter(c => c.why === 'no_device');
  if (noDevice.length > 0) return `${who(noDevice)} ${noDevice.length === 1 ? 'sets' : 'set'} up device keys on a computer or the phone.`;
  const notListed = f.colleagues.filter(c => c.why === 'not_listed');
  if (notListed.length > 0) return `A team admin puts ${who(notListed)} on the team's member list.`;
  return 'A team admin adds another approver, or lowers the number of approvals, under **Team → Manage this team in your Authority Server**.';
}

/** For `list-authorizations(domain)`: the rule of the team for this area, as a line of facts under the area's mandate line. */
export function approvalLine(f: ApprovalFacts): string {
  const rule = f.limits.length > 0
    ? `in "${f.team}", an action above ${limitText(f.limits)} waits for ${people(f.approvals)} to approve (${f.colleagues.length > 0 ? who(f.colleagues) : 'nobody is named yet'})`
    : `in "${f.team}", the team names approvers (${who(f.colleagues)})`;
  if (f.ready) {
    return `    team approval: ${rule}. All of them can approve now. The team sets this, not you: never name or promise an approver. A limit above that is fine to propose.`;
  }
  if (blocks(f)) {
    return `    team approval: ${rule}, but that cannot be given yet: ${problems(f)}. No mandate for ${f.area} can be given in this team until then, so do not propose one. Tell the person the one next step: ${approvalNextStep(f)}`;
  }
  return `    team approval: ${rule}, but that cannot be given yet: ${problems(f)}. Do not propose a limit above ${limitText(f.limits)} for ${f.area}; propose up to it, or tell the person the one next step: ${approvalNextStep(f)}`;
}

/**
 * The refusal of a proposal before it exists (create/change a mandate): the facts and the one next step. `exceeds` names the
 * limits the proposal puts above what one person may give alone; without it, no mandate of this area can be given in this team yet.
 */
export function approvalNotReadyText(f: ApprovalFacts, exceeds?: string[]): string {
  const over = exceeds && exceeds.length > 0 ? exceeds : undefined;
  const scope = over
    ? `The limit you proposed for ${joined(over)} is above ${limitText(f.limits.filter(l => over.includes(l.label)))}, and above that a colleague has to approve.`
    : `In "${f.team}" ${f.limits.length > 0 ? `an action above ${limitText(f.limits)} needs a colleague to approve, and ` : 'the team names approvers, and '}no mandate for ${f.area} can be given there until that works.`;
  const fix = over ? ` You may propose a limit up to ${limitText(f.limits.filter(l => over.includes(l.label)))} instead.` : '';
  return `Not proposed: ${scope} It cannot work yet: ${problems(f)}.${fix} Tell the person the one next step: ${approvalNextStep(f)}`;
}
