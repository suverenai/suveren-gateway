/**
 * The give page's sentences about who approves above the team's cap, true for the mode chosen.
 *
 * What is true (Group roles rules 4 and 7; the AS signs `automatic` as review_above_cap):
 *  - automatic + cap: within the cap the AI acts alone; above it the approvers decide and the owner does not.
 *  - review + cap:    the owner decides every action; above the cap the approvers decide too.
 *  - no cap:          the approvers read the intent but gate nothing; the mode alone decides.
 *
 * Everything comes from the data (the cap as the page formats it, the approvers as the page names them). Only
 * automatic + cap is new wording (owner decision 2026-12-31, option b); the other rows keep the page's earlier text.
 */
export type OverCapInput = {
  /** The protocol mode chosen on the page. */
  mode: 'review' | 'automatic';
  /** The team set at least one cap, of any kind. */
  anyCap: boolean;
  /** The caps an approver clears (kind "approval"), in words as the page formats them ("100 EUR"); null when there is none. */
  approvalCapText: string | null;
  /** The approvers by the page's names, the person giving not among them. */
  otherApprovers: string[];
  /** All approvers by the page's names (the no-cap text lists these). */
  allApprovers: string;
  /** How many approvals above the cap. */
  approvals: number;
};

export type OverCapText = { subLine: string; bottomNote: string };

/** Who must approve each action above the cap. Automatic: they alone; review: the person too. */
export function aboveCapAutomatic(capText: string, otherApprovers: string[], approvals: number): string {
  if (otherApprovers.length === 1) return `Above ${capText}, ${otherApprovers[0]} must approve each action before it runs.`; // owner 2026-12-31 (b)
  return `Above ${capText}, ${approvals} of ${otherApprovers.join(', ')} must approve each action before it runs.`; // DRAFT: several approvers
}

export function overCapText(i: OverCapInput): OverCapText {
  if (!i.anyCap) {
    // DRAFT (unchanged): no cap
    return {
      subLine: `No caps set — they won't gate any action, but your intent is encrypted and shared with them as an accountability record.`,
      bottomNote: `Approvers ${i.allApprovers} can read your intent but won't gate any action — no caps configured on this profile.`,
    };
  }
  // Nothing an approver can clear: only hard caps, or fewer other approvers than approvals (rule 5: every cap is then hard,
  // the action above it is refused, not routed). The page says nothing about approving rather than something false.
  // DRAFT: what to say instead is the owner's wording.
  if (i.approvalCapText === null || i.otherApprovers.length === 0 || i.otherApprovers.length < i.approvals) {
    return { subLine: '', bottomNote: '' };
  }
  const within = 'Within-cap actions run per the mode you chose above.';
  if (i.mode === 'automatic') {
    const s = aboveCapAutomatic(i.approvalCapText, i.otherApprovers, i.approvals);
    return { subLine: `Within-cap actions run per the mode you choose above. ${s}`, bottomNote: `${s} ${within}` };
  }
  // DRAFT (earlier text, true under review: the person decides every action, above the cap the approvers too;
  // "regardless of your mode" dropped, it is not true under Automatic)
  const who = i.otherApprovers.length === 1 ? i.otherApprovers[0] : `${i.approvals} of ${i.otherApprovers.join(', ')}`;
  return {
    subLine: `Within-cap actions run per the mode you choose above. Over-cap actions will require approval from you and ${who}.`,
    bottomNote: `Over-cap actions will be reviewed by you and ${who}. ${within}`,
  };
}
