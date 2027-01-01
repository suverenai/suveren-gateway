/**
 * Sending a decision from the approval card (UI spec §17.5): the two routes a
 * pending proposal can be decided through. Both resolve ONLY after the gateway
 * answered and reject with its error — the card shows its ✓ stamp from the
 * resolved value and nothing earlier (UI reflects backend truth).
 */
import { spClient, type Proposal } from './sp-client';
import { resolveDomainFor } from './my-queue';
import { rejectOutcomeArgs } from '@suveren/approval-card/lib/reject-outcome';
import { contentHashForDecision, noteRecipients } from '@suveren/approval-card/lib/use-proposal-content';
import { colleagueApprovedResult, colleagueApprovedOwnerOpen, unreadableNoteLine, type DecisionKind, type DecisionResult } from '@suveren/approval-card/lib/approval-flow';

interface Args {
  kind: DecisionKind;
  note?: string;
  shownHash?: string;
  /** B3 — the proof of this computer's device check, for an approval. */
  checkProof?: string;
}

import type { NoteNames } from './approval-team-info';

/** Names for the people a note could not be sealed for; a caller with none gets the line without a name. */
type NoteCtx = NoteNames | undefined;

/** After the note went through: the approved line when the person whose AI asked (or the owner) cannot read it; otherwise nothing, the usual stamp stands. */
function noteResult(proposal: Proposal, unreadableFor: string[], userId: string, names: NoteCtx): DecisionResult {
  const formsOf = names?.formsOf ?? ((l: string | undefined) => (l ? [l] : []));
  const detail = unreadableNoteLine(unreadableFor, {
    self: [userId, ...formsOf(userId)],
    proposer: formsOf(proposal.createdBy),
    owner: names?.ownerDid ? [names.ownerDid, ...formsOf(names.ownerDid)] : [],
    nameOf: names?.plainNameOf ?? ((l) => l),
  });
  return detail ? { detail, noteUnreadable: true } : {};
}

/** The mandate owner's display name, when the team's member list knows it (a bare DID is no name). */
function ownerNameOf(names: NoteCtx): string | null {
  const did = names?.ownerDid;
  if (!did || !names) return null;
  const name = names.plainNameOf(did);
  return name && name !== did ? name : null;
}

/** Review-mode ("Send with Review"): the proposal waits in a workspace queue. */
export async function decideInQueue(
  proposal: Proposal,
  { kind, note, shownHash, checkProof }: Args,
  ctx: { activeDomain: string | null | undefined; userId: string; names?: NoteNames },
): Promise<DecisionResult> {
  // Resolve under the proposal's own queue — a personal one stays 'owner' in team context.
  const domain = resolveDomainFor(proposal, ctx.activeDomain);
  // PE1 — the fingerprint of what THIS device decrypted and showed.
  const contentHash = await contentHashForDecision(proposal);
  if (kind === 'approve') {
    // The answer carries no ticket (DecisionResult): the ticket is issued when the owner's gateway runs the proposal.
    await spClient.resolveProposal(proposal.id, 'commit', domain, { contentHash, shownHash, checkProof });
    return {};
  }
  if (kind === 'reject') {
    await spClient.resolveProposal(proposal.id, 'reject', domain, { ...rejectOutcomeArgs(), contentHash, shownHash });
    return {};
  }
  // G5 — the note is sealed on THIS (deciding) gateway for exactly who can
  // already read the proposal, plus this device's own signed-in user.
  const { noteEncrypted, unreadableFor } = await spClient.encryptProposalNote(note ?? '', noteRecipients(proposal, ctx.userId));
  await spClient.resolveProposal(proposal.id, 'reject', domain, { outcome: 'change_needed', noteEncrypted, contentHash, shownHash });
  return noteResult(proposal, unreadableFor, ctx.userId, ctx.names);
}

/** TR5 — the AS's own refusal text already explains both cases; this only
 *  replaces the trailing "(CODE)" asErrorMessage adds with plain words. */
export function friendlyApprovalError(err: unknown): string {
  const msg = err instanceof Error ? err.message : 'Approval failed';
  if (msg.includes('APPROVER_IS_PROPOSER')) return "You can't approve your own action. Ask another approver.";
  if (msg.includes('APPROVAL_IMPOSSIBLE')) {
    return "Nobody who is still in the team can approve this. The team admin adds an approver in the team's settings."; // approved (owner, 2026-12-23)
  }
  return msg;
}

/** Above-cap: the person is one of the proposal's required approvers. */
export async function decideAsApprover(
  proposal: Proposal,
  { kind, note, shownHash, checkProof }: Args,
  ctx: { userId: string; names?: NoteNames },
): Promise<DecisionResult> {
  try {
    const contentHash = await contentHashForDecision(proposal);
    if (kind === 'approve') {
      const result = await spClient.approveProposal(proposal.id, contentHash, shownHash, checkProof);
      // Intent as an accountability record (best-effort; the approval is already recorded).
      try {
        const intentData = await spClient.getAttestationIntent(proposal.authorizationId);
        if (intentData) {
          const decrypted = await spClient.decryptIntent({
            intentCiphertext: intentData.intentCiphertext,
            encryptedKey: intentData.encryptedKey,
            approverId: ctx.userId,
          });
          await spClient.storeApprovedIntent(proposal.authorizationId, decrypted);
        }
      } catch { /* non-fatal */ }
      // AS truth from THIS call's own response — never a client-side guess.
      const { requiredApprovals, approvedCount } = result;
      const stillNeeded = requiredApprovals !== undefined && approvedCount !== undefined ? requiredApprovals - approvedCount : undefined;
      // The server's own status first: v0.8 commits on the signed count, which the counts need not show. Committed: the
      // owner's gateway runs it now. Still pending: the counts say how many more.
      if (result.status === 'committed') return colleagueApprovedResult(ownerNameOf(ctx.names));
      // Still pending with no colleague left to approve: a Review mandate's owner approves too (never "nothing more is needed").
      if (result.status === 'pending') {
        const ownerOpen = colleagueApprovedOwnerOpen(proposal, ownerNameOf(ctx.names), stillNeeded);
        if (ownerOpen) return ownerOpen;
      }
      if (stillNeeded !== undefined && stillNeeded > 0) {
        return { detail: `${stillNeeded} more approval${stillNeeded === 1 ? '' : 's'} still needed` };
      }
      return {};
    }
    if (kind === 'reject') {
      await spClient.rejectProposal(proposal.id, rejectOutcomeArgs(), contentHash, shownHash);
      return {};
    }
    const { noteEncrypted, unreadableFor } = await spClient.encryptProposalNote(note ?? '', noteRecipients(proposal, ctx.userId));
    await spClient.rejectProposal(proposal.id, { outcome: 'change_needed', noteEncrypted }, contentHash, shownHash);
    return noteResult(proposal, unreadableFor, ctx.userId, ctx.names);
  } catch (err) {
    const { code, status } = (err ?? {}) as { code?: unknown; status?: unknown };
    throw Object.assign(new Error(friendlyApprovalError(err)), { ...(code !== undefined ? { code } : {}), ...(status !== undefined ? { status } : {}) });
  }
}
