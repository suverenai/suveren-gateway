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

// ─── What the control plane sends (the wire) ────────────────────────────────

/** A colleague as the control plane describes them. `name`: only one the team's admin signed in the member list this gateway verified. */
export interface WireColleague { name?: string; ready: boolean; why?: 'no_device' | 'not_listed' | 'list_unavailable' }
export interface WireLimit { field: string; value: number | string; unit?: string }
export interface WireApproval {
  team: string;
  profileId: string;
  limits: WireLimit[];
  hardLimits: WireLimit[];
  approvals: number;
  colleagues: WireColleague[];
  ready: boolean;
}

// Invisible and direction-changing characters (see control-plane approval-facts.ts: the same rule, applied again here).
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;
/** A string from outside, made safe to hand to an AI: NFKC, no control or hidden characters, one line, at most 40 code points. */
export function safeLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const t = Array.from(raw.normalize('NFKC').replace(HIDDEN, ' ').replace(/\s+/g, ' ').trim()).slice(0, 40).join('').trim();
  return t || undefined;
}

// ─── What the words are made from (labels from THIS gateway's own copy of the profile) ───

export interface ApprovalColleague { name?: string; ready: boolean; why?: 'no_device' | 'not_listed' | 'list_unavailable' }
export interface ApprovalLimit { field: string; label: string; value: number | string; unit?: string }
export interface ApprovalFacts {
  team: string;
  area: string;
  /** Empty: the team names approvers but no limit needs them; a colleague who is not ready still blocks the area. */
  limits: ApprovalLimit[];
  /** Limits nobody can lift. */
  hardLimits: ApprovalLimit[];
  approvals: number;
  colleagues: ApprovalColleague[];
  ready: boolean;
}

/**
 * The wire facts, relabelled from the profile this gateway loaded for that area. A limit the profile does not define is NOT printed
 * (a cap key from the Authority Server is never taken as a label): it is dropped, so the AI is told less, never something unchecked.
 * A profile this gateway does not know: nothing at all (null), since nothing can be checked. Names pass the sanitiser again.
 */
export function localiseApproval(w: WireApproval, profileOf: (id: string) => { name?: string; boundsSchema?: { fields?: Record<string, { displayName?: string; unit?: string }> } } | undefined): ApprovalFacts | null {
  const profile = profileOf(w.profileId);
  if (!profile) return null;
  const fields = profile.boundsSchema?.fields ?? {};
  const relabel = (ls: WireLimit[]): ApprovalLimit[] => ls.filter(l => !!fields[l.field] && (typeof l.value === 'number' || typeof l.value === 'string'))
    .map(l => ({ field: l.field, label: safeLabel(fields[l.field].displayName) ?? l.field.replace(/[^A-Za-z0-9_ -]/g, ''), value: typeof l.value === 'string' ? (safeLabel(l.value) ?? '') : l.value, ...(safeLabel(fields[l.field].unit) ? { unit: safeLabel(fields[l.field].unit) } : {}) }));
  const area = safeLabel(profile.name) ?? safeLabel(w.profileId.replace(/@.*$/, '').split('/').pop()) ?? 'this area';
  return {
    team: safeLabel(w.team) ?? 'the team', area,
    limits: relabel(w.limits ?? []), hardLimits: relabel(w.hardLimits ?? []), approvals: Number.isInteger(w.approvals) && w.approvals >= 1 ? w.approvals : 1,
    colleagues: (w.colleagues ?? []).filter(c => c && typeof c.ready === 'boolean').map(c => ({ ready: c.ready, ...(c.why ? { why: c.why } : {}), ...(safeLabel(c.name) ? { name: safeLabel(c.name) } : {}) })),
    ready: w.ready === true,
  };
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

/** Colleagues by their verified names, in quotes; those without one by number ("\"Ben\" and 1 other colleague", "2 colleagues"). */
function who(cs: ApprovalColleague[]): string {
  const named = cs.filter(c => c.name).map(c => `"${c.name}"`);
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
  const unavailable = f.colleagues.filter(c => c.why === 'list_unavailable');
  if (noDevice.length > 0) parts.push(`${who(noDevice)} ${noDevice.length === 1 ? 'has' : 'have'} not set up device keys yet`);
  if (notListed.length > 0) parts.push(`${who(notListed)} ${notListed.length === 1 ? 'is' : 'are'} not on the team's member list`);
  if (unavailable.length > 0) parts.push(`the team's member list could not be checked, so ${who(unavailable)} cannot take part yet`);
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
  if (f.colleagues.some(c => c.why === 'list_unavailable')) return 'A team admin checks the team\'s member list: it could not be checked from this computer.';
  const notListed = f.colleagues.filter(c => c.why === 'not_listed');
  if (notListed.length > 0) return `A team admin puts ${who(notListed)} on the team's member list.`;
  return 'A team admin adds another approver, or lowers the number of approvals, under **Team → Manage this team in your Authority Server**.';
}

/** For `list-authorizations(domain)`: the rule of the team for this area, as lines of facts under the area's mandate line. */
export function approvalLine(f: ApprovalFacts): string {
  const lines: string[] = [];
  if (f.limits.length > 0 || blocks(f)) {
    const rule = f.limits.length > 0
      ? `in "${f.team}", an action above ${limitText(f.limits)} waits for ${people(f.approvals)} to approve (${f.colleagues.length > 0 ? who(f.colleagues) : 'nobody is named yet'})`
      : `in "${f.team}", the team names approvers (${who(f.colleagues)})`;
    if (f.ready) {
      lines.push(`    team approval: ${rule}. All of them can approve now. The team sets this, not you: never name or promise an approver. A limit above that is fine to propose.`);
    } else if (blocks(f)) {
      lines.push(`    team approval: ${rule}, but that cannot be given yet: ${problems(f)}. No mandate for ${f.area} can be given in this team until then, so do not propose one. Tell the person the one next step: ${approvalNextStep(f)}`);
    } else {
      lines.push(`    team approval: ${rule}, but that cannot be given yet: ${problems(f)}. Do not propose a limit above ${limitText(f.limits)} for ${f.area}; propose up to it, or tell the person the one next step: ${approvalNextStep(f)}`);
    }
  }
  if (f.hardLimits.length > 0) {
    lines.push(`    team limits nobody can lift (no colleague can approve above them): ${limitText(f.hardLimits)}. Propose only within them.`);
  }
  return lines.join('\n');
}

/**
 * The refusal of a proposal before it exists (create/change a mandate): the facts and the one next step. `exceeds` names the
 * limits (by field name, as the profile defines it) the proposal puts above what one person may give alone; without it, no mandate of this area can be given in this team yet.
 */
export function approvalNotReadyText(f: ApprovalFacts, exceeds?: string[]): string {
  const over = exceeds && exceeds.length > 0 ? exceeds : undefined;
  const capsOver = over ? f.limits.filter(l => over.includes(l.field)) : [];
  const scope = over && capsOver.length > 0
    ? `The limit you proposed for ${joined(capsOver.map(l => l.label))} is above ${limitText(capsOver)}, and above that a colleague has to approve.`
    : `In "${f.team}" ${f.limits.length > 0 ? `an action above ${limitText(f.limits)} needs a colleague to approve, and ` : 'the team names approvers, and '}no mandate for ${f.area} can be given there until that works.`;
  const fix = over && capsOver.length > 0 ? ` You may propose a limit up to ${limitText(capsOver)} instead.` : '';
  return `Not proposed: ${scope} It cannot work yet: ${problems(f)}.${fix} Tell the person the one next step: ${approvalNextStep(f)}`;
}

/** Above a limit nobody can lift: no colleague and no step helps; the way is a lower limit. */
export function teamLimitText(f: ApprovalFacts, exceeds: string[]): string {
  const hit = f.hardLimits.filter(l => exceeds.includes(l.field));
  const named = hit.length > 0 ? hit : f.hardLimits;
  return `Not proposed: The limit you proposed for ${joined(named.map(l => l.label))} is above ${limitText(named)}, the most "${f.team}" allows for ${f.area}. No colleague can approve above it. Propose a limit within ${limitText(named)}.`;
}
