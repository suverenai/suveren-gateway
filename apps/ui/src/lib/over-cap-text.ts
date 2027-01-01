/**
 * The give page's sentences about who approves above the team's cap, true for the mode chosen.
 *
 * What is true (Group roles rules 4, 5 and 7; the AS signs `automatic` as review_above_cap):
 *  - automatic + cap: within the cap the AI acts alone; above it the approvers decide and the owner does not.
 *  - review + cap:    the owner decides every action; above the cap the approvers decide too.
 *  - no cap:          the approvers read the intent but gate nothing; the mode alone decides.
 *  - nothing an approver can clear (only hard caps, or fewer other approvers than approvals): above the cap the action is refused.
 *
 * Everything comes from the data (the caps as the page formats them, the approvers as the page names them). Automatic + one
 * cap + one approver is the owner's wording (2026-12-31, option b); the other cases follow it (text round 2027-01-01).
 */
export type OverCapInput = {
  /** The protocol mode chosen on the page. */
  mode: 'review' | 'automatic';
  /** The team set at least one cap, of any kind. */
  anyCap: boolean;
  /** The caps an approver clears (kind "approval"), in words as the page formats them ("100 EUR"); null when there is none. */
  approvalCapText: string | null;
  /**
   * How `approvalCapText` reads: `amount` (one per-action cap, its value alone: "Above 100 EUR"), `one` (one cap that counts over
   * time, labelled: "When an action goes over the cap (Daily total 500 EUR)"), `several` (labelled list: "… over a cap (…)").
   */
  approvalCapForm?: CapForm;
  /** Every cap the team set, in words as the page formats them; null when there is none. */
  allCapsText: string | null;
  /**
   * The caps nobody can approve past (every kind but "approval": a hard cap, an enum cap, a read limit), labelled
   * ("Daily total 500 EUR"); null when there is none. Named beside the approval caps, so every cap is said truly.
   */
  hardCapsText?: string | null;
  /** How many caps `hardCapsText` names (one reads "the other cap", several "one of the other caps"). */
  hardCapCount?: number;
  /** The approvers by the page's names, the person giving not among them. */
  otherApprovers: string[];
  /** How many approvals above the cap. */
  approvals: number;
};

export type OverCapText = { subLine: string; bottomNote: string };
export type CapForm = 'amount' | 'one' | 'several';

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const numberWord = (n: number): string => NUMBER_WORDS[n] ?? String(n);

/** "Ben", "Ben and Carla", "Ben, Carla and Dan" (joiner "and"), or with "or". */
export function joinNames(names: string[], joiner: 'and' | 'or'): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} ${joiner} ${names[names.length - 1]}`;
}

/** Who must approve, up to and including "must": "Ben must", "Ben or Carla must", "Ben and Carla must both", "two of Ben, Carla and Dan must". */
export function whoMust(approvers: string[], approvals: number): string {
  if (approvers.length === 1) return `${approvers[0]} must`;
  if (approvals >= approvers.length) return `${joinNames(approvers, 'and')} must ${approvers.length === 2 ? 'both' : 'all'}`;
  if (approvals <= 1) return `${joinNames(approvers, 'or')} must`;
  return `${numberWord(approvals)} of ${joinNames(approvers, 'and')} must`;
}

/** Who must approve each action above the cap under Automatic: they alone, the person giving not. */
export function aboveCapAutomatic(capText: string, otherApprovers: string[], approvals: number, form: CapForm = 'amount'): string {
  const who = whoMust(otherApprovers, approvals);
  if (form !== 'amount') return `When an action goes over ${form === 'one' ? 'the cap' : 'a cap'} (${capText}), ${who} approve it before it runs.`;
  return `Above ${capText}, ${who} approve each action before it runs.`; // owner 2026-12-31 (b)
}

/** Under Review: the person approves every action; above the cap the approvers too. */
const REVIEW_FIRST = 'You approve each action before it runs.';

export function aboveCapReview(capText: string, otherApprovers: string[], approvals: number, form: CapForm = 'amount'): string {
  const who = whoMust(otherApprovers, approvals);
  const above = form !== 'amount' ? `When it goes over ${form === 'one' ? 'the cap' : 'a cap'} (${capText}), ${who} approve it too.` : `Above ${capText}, ${who} approve it too.`;
  return `${REVIEW_FIRST} ${above}`;
}

/** The sentence for the caps nobody can approve past, said after the approval-cap sentence (the caps are labelled). */
export function hardCapSentence(capsText: string, count: number): string {
  return `If an action breaks ${count > 1 ? 'one of the other caps' : 'the other cap'} (${capsText}), it is refused. Nobody can approve it.`;
}

/**
 * Nothing an approver can clear: the team set caps, but none an approver clears, or fewer other approvers than approvals, or
 * the giver is the only one. Why an action above such a cap is refused:
 *  - a hard cap is a ceiling on the mandate's own limits, checked when it is given (the Authority Server refuses a higher
 *    limit: GROUP_CAP_EXCEEDED on 0.8, cap_exceeded on 0.7), so an action above it breaks the mandate's own limit;
 *  - too few other approvers: on 0.8 every cap is then hard at the give (Group roles, rule 5); on 0.7 the Authority Server
 *    refuses the action's ticket (APPROVAL_IMPOSSIBLE).
 */
export function noApproverCanClear(i: Pick<OverCapInput, 'anyCap' | 'approvalCapText' | 'otherApprovers' | 'approvals'>): boolean {
  return i.anyCap && (i.approvalCapText === null || i.otherApprovers.length === 0 || i.otherApprovers.length < i.approvals);
}

export function overCapText(i: OverCapInput): OverCapText {
  const same = (s: string): OverCapText => ({ subLine: s, bottomNote: s });
  if (!i.anyCap) {
    // No cap: the approvers read the intent and gate nothing. The person giving is not named as a reader of their own intent.
    if (i.otherApprovers.length === 0) return same('');
    return same(`The team set no caps, so no action needs approval from ${joinNames(i.otherApprovers, 'and')}. They can read your intent.`);
  }
  // Nothing an approver can clear: only hard caps, or fewer other approvers than approvals (rule 5: every cap is then hard,
  // the action above it is refused, not routed). The person must know before giving.
  const approvalCapText = i.approvalCapText;
  if (approvalCapText === null || noApproverCanClear(i)) { // (the null test only narrows the type: noApproverCanClear covers it)
    const caps = i.allCapsText ?? approvalCapText;
    if (!caps) return same('');
    const refused = `If an action breaks a cap (${caps}), it is refused. Nobody can approve it.`;
    return same(i.mode === 'review' ? `${REVIEW_FIRST} ${refused}` : refused);
  }
  const form = i.approvalCapForm ?? 'amount';
  // Mixed caps: the caps nobody can approve past are named too (a sentence after, never folded into the approval cap).
  const hard = i.hardCapsText ? ` ${hardCapSentence(i.hardCapsText, i.hardCapCount ?? 1)}` : '';
  if (i.mode === 'automatic') return same(aboveCapAutomatic(approvalCapText, i.otherApprovers, i.approvals, form) + hard); // owner 2026-12-31: exactly (b), nothing after it when it is the only cap
  return same(aboveCapReview(approvalCapText, i.otherApprovers, i.approvals, form) + hard);
}

/**
 * The approvers' names for these sentences: the name alone (the list above shows each with their email), or "name (email)"
 * where two approvers share a name. `labels` are the page's "Name (email)" labels, in order.
 */
export function shortApproverNames(people: Array<{ name?: string; label: string }>): string[] {
  const count = new Map<string, number>();
  for (const p of people) if (p.name) count.set(p.name, (count.get(p.name) ?? 0) + 1);
  return people.map(p => (p.name && count.get(p.name) === 1 ? p.name : p.label));
}
