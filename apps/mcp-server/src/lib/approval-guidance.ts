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
 * All wordings below are approved by the owner (2026-12-23).
 */

// ─── What the control plane sends (the wire) ────────────────────────────────

type Why = 'no_device' | 'not_listed' | 'list_unavailable' | 'unresolved' | 'chain_problem' | 'own_no_device';
/** A colleague as the control plane describes them. `name`: only one the team's admin signed in the member list this gateway verified. */
export interface WireColleague { name?: string; ready: boolean; why?: Why }
export interface WireLimit { field: string; value: number | string }
export interface WireApproval {
  team: string;
  profileId: string;
  limits: WireLimit[];
  hardLimits: WireLimit[];
  limitsUnreadable?: boolean;
  approvals: number;
  colleagues: WireColleague[];
  listCause?: 'locked' | 'offline' | 'blocked' | 'team_list_missing' | 'team_anchor_missing' | 'stale';
  ready: boolean;
}

// The same ALLOWLIST as control-plane lib/safe-text.ts (that package cannot be imported here): NFKC; only Unicode letters, combining
// marks (at most 2 after a base), digits, one space and `. , - ' ( ) & /`; quotes and every invisible, format, filler or direction
// character are dropped; no letter left means no name.
const BLANK = /[\u115f\u1160\u3164\uffa0\u17b4\u17b5]/u;
const INVISIBLE_MARK = /[\u034f\u180b-\u180f\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u;
const PUNCT = new Set(['.', ',', '-', "'", '(', ')', '&', '/']);
/** A string from outside, made safe to hand to an AI (see above); at most 40 code points. */
export function safeLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let out = '';
  let marks = 0;
  let hasBase = false;
  for (const ch of raw.normalize('NFKC')) {
    if (BLANK.test(ch) || INVISIBLE_MARK.test(ch)) continue;
    if (/\p{L}/u.test(ch) || /\p{Nd}/u.test(ch)) { out += ch; marks = 0; hasBase = true; continue; }
    if (/\p{M}/u.test(ch)) { if (hasBase && marks < 2) { out += ch; marks++; } continue; }
    if (/[\p{Z}\t\n\r\f\v]/u.test(ch)) { if (!out.endsWith(' ')) out += ' '; hasBase = false; marks = 0; continue; }
    if (PUNCT.has(ch)) { out += ch; hasBase = false; marks = 0; }
  }
  const cut = Array.from(out.replace(/ +/g, ' ').trim()).slice(0, 40).join('').trim();
  return /\p{L}/u.test(cut) ? cut : undefined;
}

// ─── What the words are made from (labels from THIS gateway's own copy of the profile) ───

export interface ApprovalColleague { name?: string; ready: boolean; why?: Why }
export interface ApprovalLimit { field: string; label: string; value: number | string; unit?: string }
export interface ApprovalFacts {
  team: string;
  area: string;
  /** Empty: the team names approvers but no limit needs them; a colleague who is not ready still blocks the area. */
  limits: ApprovalLimit[];
  /** Limits nobody can lift. */
  hardLimits: ApprovalLimit[];
  /** A team limit could not be read or checked here: nothing can be promised about the limits. */
  limitsUnreadable?: boolean;
  approvals: number;
  colleagues: ApprovalColleague[];
  listCause?: 'locked' | 'offline' | 'blocked' | 'team_list_missing' | 'team_anchor_missing' | 'stale';
  ready: boolean;
}

type LocalProfile = { name?: string; boundsSchema?: { fields?: Record<string, { displayName?: string; unit?: string; boundType?: { kind?: string; values?: unknown } }> } };

/**
 * The wire facts, relabelled from the profile this gateway loaded for that area. A limit the profile does not define is NOT printed
 * (a cap key from the Authority Server is never taken as a label): it is dropped, so the AI is told less, never something unchecked.
 * A text value (an enum cap) is printed only when it is one of the values the profile's own bound type lists, else that limit line is
 * dropped. A profile this gateway does not know: nothing at all (null), since nothing can be checked. Names pass the allowlist again.
 */
export function localiseApproval(w: WireApproval, profileOf: (id: string) => LocalProfile | undefined): ApprovalFacts | null {
  const profile = profileOf(w.profileId);
  if (!profile) return null;
  const fields = profile.boundsSchema?.fields ?? {};
  const relabel = (ls: WireLimit[]): ApprovalLimit[] => (ls ?? []).flatMap(l => {
    const def = fields[l.field];
    if (!def) return [];
    let value: number | string;
    if (typeof l.value === 'number' && Number.isFinite(l.value)) value = l.value;
    else if (typeof l.value === 'string' && Array.isArray(def.boundType?.values) && (def.boundType!.values as unknown[]).includes(l.value)) value = l.value;
    else return [];
    return [{ field: l.field, label: safeLabel(def.displayName) ?? safeLabel(l.field) ?? 'a limit', value, ...(typeof def.unit === 'string' ? { unit: def.unit } : {}) }];
  });
  const area = safeLabel(profile.name) ?? safeLabel(w.profileId.replace(/@.*$/, '').split('/').pop()) ?? 'this area';
  return {
    team: safeLabel(w.team) ?? 'the team', area,
    limits: relabel(w.limits), hardLimits: relabel(w.hardLimits), limitsUnreadable: w.limitsUnreadable === true,
    approvals: Number.isInteger(w.approvals) && w.approvals >= 1 ? w.approvals : 1,
    colleagues: (w.colleagues ?? []).filter(c => c && typeof c.ready === 'boolean').map(c => ({ ready: c.ready, ...(c.why ? { why: c.why } : {}), ...(safeLabel(c.name) ? { name: safeLabel(c.name) } : {}) })),
    ...(w.listCause && LIST_CAUSES.has(w.listCause) ? { listCause: w.listCause } : {}),
    ready: w.ready === true,
  };
}

/** A limit's value as the person reads it ("500 EUR", "20 %", "30 min"). Only units this file knows; any other unit adds nothing. */
function valueOf(l: ApprovalLimit): string {
  const u = l.unit;
  if (!u || u === 'count') return String(l.value);
  if (u === 'percent') return `${l.value} %`;
  if (u === 'minutes') return `${l.value} min`;
  if (u === 'hours') return `${l.value} h`;
  const cur = /^currency:([A-Za-z]{3})$/.exec(u);
  if (cur) return `${l.value} ${cur[1].toUpperCase()}`;
  return String(l.value);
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

/** Something stands in the way of EVERY mandate of the area in this team (the give refuses it); too few colleagues only blocks a limit above a cap. */
const blocks = (f: ApprovalFacts): boolean => f.colleagues.some(c => !c.ready) || f.limitsUnreadable === true;

/** What is missing, per kind of problem, then the shortfall in numbers. */
function problems(f: ApprovalFacts): string {
  const parts: string[] = [];
  const by = (w: Why) => f.colleagues.filter(c => c.why === w);
  const noDevice = by('no_device'), notListed = by('not_listed'), unavailable = by('list_unavailable'), unresolved = by('unresolved'), chain = by('chain_problem'), own = by('own_no_device');
  if (own.length > 0) parts.push('your own account has no device keys');
  if (noDevice.length > 0) parts.push(`${who(noDevice)} ${noDevice.length === 1 ? 'has' : 'have'} not set up device keys yet`);
  if (chain.length > 0) parts.push(`the device keys of ${who(chain)} could not be verified`);
  if (notListed.length > 0) parts.push(`${who(notListed)} ${notListed.length === 1 ? 'is' : 'are'} not on the team's member list`);
  if (unavailable.length > 0) parts.push(`the team's member list could not be checked, so ${who(unavailable)} cannot take part yet`);
  if (unresolved.length > 0) parts.push('the Authority Server named an approver this gateway cannot verify');
  if (f.limitsUnreadable) parts.push('a team limit could not be read');
  if (f.limits.length > 0 && f.colleagues.length < f.approvals) parts.push(`the team names ${people(f.colleagues.length)} to approve but needs ${f.approvals}`);
  return parts.join('; ');
}

const LIST_CAUSES: ReadonlySet<string> = new Set(['locked', 'offline', 'blocked', 'team_list_missing', 'team_anchor_missing', 'stale']);

/** The next step when the member list could not be checked, by cause. */
function listStep(c: ApprovalFacts['listCause']): string {
  if (c === 'locked') return 'The person unlocks the gateway.';
  if (c === 'offline') return 'Try again when the computer is connected.';
  if (c === 'team_list_missing') return 'The team has no member list yet, so no colleague can approve. Tell the person: the team admin starts the list once, on the Team page.'; // approved 2026-12-23
  // this person has not yet confirmed the team's admin (no anchor); its own cause, never "out of date"
  if (c === 'team_anchor_missing') return 'The person has not confirmed their team\'s admin yet. Tell them: compare identity codes with the admin, then confirm on the Team page.'; // approved 2026-12-23
  return 'A team admin checks the team\'s member list: it is out of date or was refused.';
}

/**
 * The ONE next step for the person (the AI says it in its own words, short). The first that applies, in the order the person can
 * act on it: their own gateway or their colleague first, then the team admin.
 */
export function approvalNextStep(f: ApprovalFacts): string {
  const by = (w: Why) => f.colleagues.filter(c => c.why === w);
  if (by('own_no_device').length > 0) return 'The person sets up device keys on this computer.';
  const noDevice = by('no_device');
  if (noDevice.length > 0) return `${who(noDevice)} ${noDevice.length === 1 ? 'sets' : 'set'} up device keys on a computer or the phone.`;
  if (by('list_unavailable').length > 0) return listStep(f.listCause);
  const notListed = by('not_listed');
  if (notListed.length > 0) return `A team admin puts ${who(notListed)} on the team's member list.`;
  if (by('chain_problem').length > 0 || by('unresolved').length > 0 || f.limitsUnreadable) return 'A team admin checks the team\'s approvers and limits under **Team → Manage this team in your Authority Server**.';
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
 * limits (by field name, as the profile defines it) the proposal puts above what one person may give alone. Without it: if a colleague
 * or a limit stands in the way, no mandate of this area can be given in this team yet; if only too few colleagues are named, nothing is
 * said about "no mandate".
 */
export function approvalNotReadyText(f: ApprovalFacts, exceeds?: string[]): string {
  const over = exceeds && exceeds.length > 0 ? exceeds : undefined;
  const capsOver = over ? f.limits.filter(l => over.includes(l.field)) : [];
  let scope: string;
  if (over && capsOver.length > 0) scope = `The limit you proposed for ${joined(capsOver.map(l => l.label))} is above ${limitText(capsOver)}, and above that a colleague has to approve.`;
  else if (blocks(f)) scope = `In "${f.team}" ${f.limits.length > 0 ? `an action above ${limitText(f.limits)} needs a colleague to approve, and ` : 'the team names approvers, and '}no mandate for ${f.area} can be given there until that works.`;
  else scope = `In "${f.team}" an action above ${limitText(f.limits)} needs a colleague to approve, and not enough colleagues are named to do that yet.`;
  const fix = over && capsOver.length > 0 ? ` You may propose a limit up to ${limitText(capsOver)} instead.` : '';
  return `Not proposed: ${scope} It cannot work yet: ${problems(f)}.${fix} Tell the person the one next step: ${approvalNextStep(f)}`;
}

/**
 * Above a limit nobody can lift, or one the proposal left out (`omitted`, by field name): no colleague and no step helps; the way is a
 * limit within it. A limit that could not be read is a team matter.
 */
export function teamLimitText(f: ApprovalFacts, exceeds: string[], omitted: string[] = []): string {
  if (exceeds.length === 0 && f.limitsUnreadable) {
    return `Not proposed: a limit of "${f.team}" for ${f.area} could not be read, so nothing can be promised about it. Tell the person the one next step: ${approvalNextStep(f)}`;
  }
  const hit = f.hardLimits.filter(l => exceeds.includes(l.field));
  const named = hit.length > 0 ? hit : f.hardLimits;
  const missing = named.filter(l => omitted.includes(l.field));
  const above = named.filter(l => !omitted.includes(l.field));
  const parts: string[] = [];
  if (missing.length > 0) parts.push(`You left out a limit for ${joined(missing.map(l => l.label))}: "${f.team}" requires one, at most ${limitText(missing)}.`);
  if (above.length > 0) parts.push(`The limit you proposed for ${joined(above.map(l => l.label))} is above ${limitText(above)}, the most "${f.team}" allows for ${f.area}. No colleague can approve above it.`);
  return `Not proposed: ${parts.join(' ')} Propose a limit within ${limitText(named)}.`;
}
