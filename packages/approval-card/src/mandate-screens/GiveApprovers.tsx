import { S13 } from './texts';
import type { ApproverLine } from './give-view';

/**
 * The approvers of a team mandate: who must approve above the limit, and whether the admin confirmed each. Gateway data only.
 *
 * What the header says follows what is true (the page's over-cap-text.ts):
 *  - no cap (`anyCap` false): the approvers read the intent and gate nothing; no "You" row (nothing to approve); with nobody but
 *    the giver listed, one sentence and no (empty) list.
 *  - `cannotClear`: nobody can approve above a cap (only hard caps, too few other approvers, the giver the only one): no
 *    "must approve first" header and no "You" note; `refusedLine` says that the action is refused.
 *  - otherwise: the approval caps (`capText`, read by `capForm`) and, when there are also caps nobody can approve past, `refusedLine`.
 */
export function GiveApprovers({ capText, capForm = 'amount', allCapsText, anyCap, refusedLine, cannotClear = false, count, approvers, adminName, ownId, mode }: {
  /** The caps an approver clears, in words ("500 EUR"), or null when there is none. */
  capText: string | null;
  /** How `capText` reads: one per-action amount, one cap that counts over time, or several (labelled). */
  capForm?: 'amount' | 'one' | 'several';
  /** Every cap the team set, in words, for "Up to … your AI acts alone"; defaults to `capText`. */
  allCapsText?: string | null;
  /** The team set at least one cap of any kind; defaults to "`capText` is set". */
  anyCap?: boolean;
  /** The sentence about caps nobody can approve past (all of them when `cannotClear`). */
  refusedLine?: string;
  cannotClear?: boolean;
  count: number; approvers: ApproverLine[]; adminName: string; ownId?: string; mode?: 'review' | 'automatic';
}) {
  const others = approvers.filter(a => a.userId !== ownId);
  const capped = anyCap ?? capText !== null;
  const within = allCapsText ?? capText;
  // The giver is listed only where the note beside them is true: someone else approves their AI's actions above the cap.
  const you = ownId !== undefined && approvers.some(a => a.userId === ownId) && capped && !cannotClear && capText !== null;
  const blocked = others.filter(a => a.state === 'unconfirmed');
  const header = !capped
    ? (others.length === 0 ? S13.giveApproversNoneOther : S13.giveApproversAll(count))
    : cannotClear || capText === null
      ? null
      : capForm === 'amount' ? S13.giveApproversAbove(capText, count) : S13.giveApproversOver(capText, count, capForm === 'several');
  return (
    <div data-testid="give-approvers">
      {within && capped && mode === 'automatic' && <p style={{ margin: '0 0 0.25rem' }}>{S13.giveWithinCaps(within)}</p>}
      {/* Nobody can approve: the refusal is the statement. Otherwise the caps nobody can approve past ("the other cap") follow the
          approval cap they are set against, after its list. */}
      {refusedLine && cannotClear && <p style={{ margin: '0 0 0.25rem' }} data-testid="give-refused">{refusedLine}</p>}
      {header && <p style={{ margin: '0 0 0.25rem' }}>{header}</p>}
      {others.length > 0 || you ? <ul style={{ margin: 0, paddingLeft: '1.1rem' }}>
        {others.map(a => (
          <li key={a.userId} data-testid="give-approver" data-state={a.state}>
            {a.name}{' '}
            {a.state === 'confirmed' && <small>{S13.giveApproverConfirmed(adminName)}</small>}
            {a.state === 'unconfirmed' && <small className="msg-error">{S13.giveApproverUnconfirmed}</small>}
          </li>
        ))}
        {you && <li data-testid="give-you">{S13.giveYou}: <small>{S13.giveYouNote}</small></li>}
      </ul> : null}
      {refusedLine && !cannotClear && <p style={{ margin: '0.5rem 0 0' }} data-testid="give-refused">{refusedLine}</p>}
      {others.every(a => a.state === 'unknown') && others.length > 0 && <small style={{ color: 'var(--text-tertiary)' }} data-testid="give-interim">{S13.giveApproversChecked}</small>}
      {blocked.map(a => (
        <p key={a.userId} role="alert" data-testid="give-blocked" className="msg-error" style={{ margin: '0.5rem 0 0' }}>
          {S13.giveUnconfirmedReason(a.name, adminName)} {S13.giveUnconfirmedStep(adminName)}
        </p>
      ))}
    </div>
  );
}

/** The button is blocked while an approver is not confirmed. */
export function giveBlocked(approvers: ApproverLine[], ownId?: string): boolean {
  return approvers.some(a => a.userId !== ownId && a.state === 'unconfirmed');
}
