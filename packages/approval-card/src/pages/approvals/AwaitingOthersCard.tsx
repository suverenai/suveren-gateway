import { useState } from 'react';
import type { Proposal } from '../../types';
import { isTestSetupAction, profileIdentity } from '../../lib/profile-identity';
import { isProposer as isProposerOf, visibleApprovers } from './proposer';
import type { ApprovalsHost, ApprovalsTeamInfo } from './host';

// ─── AwaitingOthersCard ─────────────────────────────────────────────────────

interface AwaitingOthersCardProps {
  proposal: Proposal;
  currentUserId: string;
  /** The host's way to read who must approve; absent = the card names no approvers (never a raw id). */
  useTeamInfo?: ApprovalsHost['useTeamInfo'];
  /** Absent: the host cannot cancel (the phone): no Cancel button. */
  onCancel?: () => void;
  /** suveren-as#89 — the proposer withdraws their own still-pending
   *  above-cap proposal (the Cancel/reject route is closed to them: TR5
   *  excludes the proposer from pendingApprovers). */
  onWithdraw?: () => Promise<void>;
}

function formatAge(unixSeconds: number): string {
  const ageMs = Date.now() - unixSeconds * 1000;
  const mins = Math.floor(ageMs / 60_000);
  if (mins < 60) return `${Math.max(1, mins)}m ago`;
  const hours = Math.floor(ageMs / 3_600_000);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

const noTeamInfo = (): ApprovalsTeamInfo | null => null;

export function AwaitingOthersCard({ proposal, currentUserId, useTeamInfo, onCancel, onWithdraw }: AwaitingOthersCardProps) {
  const [cancelling, setCancelling] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const [withdrawError, setWithdrawError] = useState('');

  // TR5 (real-gateway e2e, 2026-10-15) — the SAME approver roster/name
  // resolution as ApproverProposalCard, so the proposer's own "Awaiting
  // others" view of this proposal reads identically to how an approver
  // sees it: "Needs N approval(s) from: …", never a raw-id tally.
  const team = (useTeamInfo ?? noTeamInfo)(proposal);
  const isProposer = isProposerOf(proposal, currentUserId);
  const approvers = visibleApprovers(proposal);
  const approvedBy = proposal.approvedBy ?? {};
  const approvedCount = Object.keys(approvedBy).length;
  const isAboveCap = approvers.length > 0;

  // Real-gateway e2e (2026-10-15, "Tom withdraws his own over-the-limit
  // action"): `window.confirm()` is a BLOCKING native dialog — Playwright
  // auto-dismisses every dialog it doesn't explicitly handle (returns
  // `false`, as if Cancel was clicked, which is its documented default),
  // so `if (!confirm(...)) return;` silently aborted before any network
  // call: no error (the catch was never reached), the card never changed.
  // Reproduced live and confirmed: the AS never saw a request at all.
  // Root fix: no native confirm for either terminal action here, matching
  // the "one click, no reason" decision this card family already applies
  // to Approve/Reject/Change-needed (ApproverProposalCard; RJ2 decision
  // 1) — Cancel/Withdraw were the only two outliers.
  const handleCancel = async () => {
    setCancelling(true);
    try {
      await onCancel?.();
    } finally {
      setCancelling(false);
    }
  };

  // suveren-as#89 — the proposer's own way to end their still-pending
  // above-cap proposal (the reject route is closed to them, see the
  // `isProposer` branch below). A withdrawn proposal can never be
  // approved/executed afterward.
  const handleWithdraw = async () => {
    setWithdrawing(true);
    setWithdrawError('');
    try {
      await onWithdraw?.();
    } catch (err) {
      setWithdrawError(err instanceof Error ? err.message : 'Withdraw failed');
    } finally {
      setWithdrawing(false);
    }
  };

  const testSetup = profileIdentity(proposal.profileId).testSetup || isTestSetupAction(proposal.tool);

  return (
    <div className="card av3-other">
      <div className="id-body">
      {/* Decided (real-gateway e2e, 2026-10-15): plain words only — same as
          ApproverProposalCard — the "Above the team limit: …" line below
          already says it; no "Above cap" jargon pill. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.5rem', flexWrap: 'wrap' }}>
        <code style={{ fontSize: '0.85rem' }}>{proposal.tool.split('__').pop() ?? proposal.tool}</code>
        {testSetup && <span className="sim-mark">Test setup</span>}
        <span style={{ marginLeft: 'auto', fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>
          {formatAge(proposal.createdAt)}
        </span>
      </div>

      {/* TR5 — "Needs N approval(s) from: …", the SAME wording and name
          resolution as ApproverProposalCard (never the old raw per-user
          "X approved" / "Waiting on <uuid>" tally). */}
      {isAboveCap && team && (
        <div className="approver-progress" style={{ fontSize: '0.8rem', color: 'var(--text-tertiary)', marginBottom: '0.5rem' }}>
          Needs {team.requiredApprovals} approval{team.requiredApprovals === 1 ? '' : 's'} from:{' '}
          {approvers.map((uid, i) => (
            <span key={uid} className={`who${uid in approvedBy ? ' done' : ''}`} style={{ marginLeft: i === 0 ? '0.25rem' : '0.5rem', fontWeight: uid in approvedBy ? 600 : undefined }}>
              {uid in approvedBy ? '✓ ' : ''}{team.nameOf(uid)}{uid === currentUserId ? ' (you)' : ''}
              {i < approvers.length - 1 ? ',' : ''}
            </span>
          ))}
          {team.requiredApprovals > 1 && (
            <span style={{ marginLeft: '0.5rem' }}>({approvedCount} of {team.requiredApprovals})</span>
          )}
        </div>
      )}

      {/* TR5 — "Above the team limit: <field> <value> (limit <cap>). Requested
          by <proposer>." Same construction as ApproverProposalCard
          (team-caps.ts's findAboveCapViolation — built only from real data,
          never a guess). */}
      {team?.aboveCapReason && (
        <div className="over-limit-box" data-testid="above-cap-reason" style={{ display: 'flex', gap: '0.5rem', alignItems: 'flex-start', marginBottom: '0.6rem', fontSize: '0.82rem' }}>
          <span style={{ fontWeight: 700, whiteSpace: 'nowrap' }}>Above the team limit:</span>
          <span>
            {team.aboveCapReason.fieldLabel}
            {team.aboveCapReason.value !== undefined ? ` ${team.aboveCapReason.value}` : ''} (limit {String(team.aboveCapReason.cap)}).{' '}
            {proposal.createdBy ? `Requested by ${team.nameOf(proposal.createdBy)}.` : ''}
          </span>
        </div>
      )}

      {/* TR5 — the proposer can never approve their own action; said in
          plain words here too, same as ApproverProposalCard, even though
          this card never had an Approve button to replace. */}
      {isAboveCap && isProposer && (
        <p data-testid="cant-approve-own-action" style={{ fontSize: '0.82rem', color: 'var(--text-tertiary)', marginBottom: '0.5rem' }}>
          <strong>You can&apos;t approve your own action.</strong>
        </p>
      )}

      {/* suveren-as#89 — the proposal's own creator withdraws it directly
          (the reject route is closed to them: TR5 excludes the proposer
          from pendingApprovers). Outline button — form, not colour, per
          the UI spec — same bordered-surface treatment as the "Change
          needed" button elsewhere, not a plain ghost+colour link. */}
      {isAboveCap && isProposer ? (onWithdraw &&
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.35rem', marginTop: '0.5rem' }}>
          <button
            className="btn btn-outline-strong btn-sm"
            onClick={handleWithdraw}
            disabled={withdrawing}
          >
            {withdrawing ? 'Withdrawing...' : 'Withdraw'}
          </button>
          {withdrawError && (
            <p className="msg-error" style={{ fontSize: '0.78rem', margin: 0 }}>{withdrawError}</p>
          )}
        </div>
      ) : (onCancel &&
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '0.5rem' }}>
          <button
            className="btn btn-outline-strong btn-sm"
            onClick={handleCancel}
            disabled={cancelling}
          >
            {cancelling ? 'Cancelling...' : 'Cancel'}
          </button>
        </div>
      )}
      </div>
    </div>
  );
}
