/**
 * Approve and reject on the phone (device-keys plan 4.2, 8; build step 12, phone part; DEC-47).
 *
 * The decision is the SAME object the gateway page signs (hap-core `suveren-device-decision`, built by `@hap/core/decision-input`, the
 * one implementation the control plane uses too). The phone signs it with its own non-extractable device key and sends it to the
 * Authority Server beside the fields the legacy call sends. A tap inside the session needs no check (DEC-47); a decision after the session
 * limit needs the check first, because the session itself needs it: the app asks for Face ID, opens a new session, and carries on.
 *
 * Every member is rebuilt here, at the moment of signing, never taken from the card or the button:
 *   - the proposal is read again with the phone's own session and ALL the checks before a decision run again on that fresh copy; it must be
 *     the same request (tool, authorization, action type, fingerprint, mandate) the person was shown
 *   - the mandate id and the action type are the ones those checks verified (card-checks.ts)
 *   - the chain head is the one this phone verified at sign-in
 *
 * Nothing is optimistic: the card shows its stamp only after the Authority Server answered the call.
 * Nothing the AI wrote can reach the Authority Server through here: the body holds the decision, the fingerprint and the fields the
 * person chose (domain, which button).
 */
import { buildDecision, b64uEncode, randomBytes, signedBytes } from '@hap/core/device-keys';
import { decisionBody, decisionFields, readProposalHead, type DecisionKind } from '@hap/core/decision-input';
import { colleagueApprovedResult, colleagueApprovedOwnerOpen, type DecisionResult } from '@suveren/approval-card/lib/approval-flow';
import type { Proposal } from '@suveren/approval-card/types';
import type { AsApi } from './as-api';
import type { AccountStore } from './account-store';
import type { DeviceKeyStore } from './key-store';
import type { DeviceSession } from './session';
import type { ProposalReader } from './proposals';
import { checkCard, type ReadyCard } from './card-checks';
import { blockedText, errorText } from '../texts';

/** A decision that did not go through. `code` has a text of its own (texts.ts); `message` is that text, never the server's. */
export class DecideError extends Error {
  constructor(readonly code: string, text?: string) {
    super(text ?? errorText(code));
    this.name = 'DecideError';
  }
}

export interface DeciderDeps {
  api: AsApi;
  session: DeviceSession;
  keys: DeviceKeyStore;
  accounts: AccountStore;
  reader: ProposalReader;
  now: () => number;
  /** Test seam: 16 random bytes, base64url. */
  nonce?: () => string;
}

export type PhoneDecision = 'approve' | 'reject';

/**
 * What a decision adds besides the signed object. `outcome` closes a request that was not refused (`replaced`: the person gave their mandate
 * instead) or sends it back (`change_needed`, with `noteEncrypted`: the person's words, sealed for the gateway that reads them to the AI).
 */
export interface DecisionExtras {
  shownHash?: string;
  outcome?: 'replaced' | 'change_needed';
  noteEncrypted?: { ciphertext: string; keys: Record<string, { ct: string; enc: string }> };
}

export class PhoneDecider {
  constructor(private readonly d: DeciderDeps) {}

  /**
   * Decide one card. Resolves only after the Authority Server accepted the decision. Rejects with a {@link DecideError}.
   * A session that ended (here or at the server) is opened again with the person's check, once; the card is read again after it.
   */
  async decide(proposal: Proposal, ready: ReadyCard, what: PhoneDecision, extras: DecisionExtras = {}): Promise<DecisionResult> {
    // The card stays on screen while the session is opened again (B3 review): the screens hear of an ended session only from the outcome.
    return this.d.session.hold(() => this.decideHeld(proposal, ready, what, extras));
  }

  private async decideHeld(proposal: Proposal, ready: ReadyCard, what: PhoneDecision, extras: DecisionExtras): Promise<DecisionResult> {
    let reopened = false;
    for (;;) {
      if (!this.d.session.bearer()) {
        // Over the phone's own limit: the check comes first (plan 8). One try only: a refused check ends the decision, nothing is sent.
        if (reopened) throw new DecideError('session_ended');
        const r = await this.d.session.open();
        if (!r.ok) throw new DecideError(r.code);
        reopened = true;
      }
      const out = await this.attempt(proposal, ready, what, extras);
      if (out !== 'session_ended') return out;
      // The server ended it (its own limit, not ours): drop it and loop to open a new one.
      if (reopened) throw new DecideError('session_ended');
    }
  }

  private async attempt(proposal: Proposal, shown: ReadyCard, what: PhoneDecision, extras: DecisionExtras): Promise<DecisionResult | 'session_ended'> {
    const d = this.d;
    let ready = shown;
    const bearer = d.session.bearer();
    const open = d.session.current();
    const account = await d.accounts.read();
    if (!bearer || !open || !account) return 'session_ended';
    // A tap on a button is use of the session.
    d.session.noteUse();

    // 1. the request, read again: it must still wait, with the fingerprint the person was shown and the action type that was checked
    const fresh = await d.reader.get(proposal.id, true);
    if (!fresh.ok) {
      if (fresh.code === 'session_ended') return 'session_ended';
      throw new DecideError(fresh.code === 'as_unreachable' ? 'as_unreachable' : 'generic');
    }
    const head = readProposalHead(fresh.data, proposal.id);
    if (!head.ok) throw new DecideError(head.code === 'proposal_not_pending' ? 'not_pending' : 'as_answer_invalid');
    if (head.head.tool !== proposal.tool || head.head.authorizationId !== proposal.authorizationId) throw new DecideError('content_changed');
    // every check again, on the fresh copy (the mandate may have ended, the content or the context may have changed)
    const again = await checkCard({ api: d.api, session: d.session, keys: d.keys, accounts: d.accounts, now: d.now }, fresh.data);
    if (!again.ok) {
      if (again.reason === 'session_ended') return 'session_ended';
      throw new DecideError(again.reason, blockedText(again.reason));
    }
    const now = again.ready;
    if (now.contentHash !== ready.contentHash || now.facts.actionType !== ready.facts.actionType || now.facts.mandateId !== ready.facts.mandateId
      || now.route.kind !== ready.route.kind || now.ownerDid !== ready.ownerDid || now.teamId !== ready.teamId) throw new DecideError('content_changed');
    ready = now;

    // 2. the decision, named against the head this phone verified at sign-in, signed with the device key
    const kind: DecisionKind = what === 'approve' ? 'commit' : 'reject';
    const decision = buildDecision(decisionFields({
      signer: { rootDid: account.root_did, keyId: account.key_id, chainSeq: open.chain.head.seq, chainHead: open.chain.head.hash },
      proposal: { id: head.head.id, tool: head.head.tool },
      facts: ready.facts,
      kind,
      contentHash: ready.contentHash,
      decidedAt: d.now(),
      nonce: (d.nonce ?? (() => b64uEncode(randomBytes(16))))(),
    }));
    const sig = b64uEncode(await d.keys.sign(signedBytes(decision)));

    // 3. the call: `approve`/`reject` for an above-cap approver, `resolve` for the person's own queue
    const route = ready.route;
    const extra: Record<string, unknown> = { ...(extras.shownHash ? { shown_hash: extras.shownHash } : {}) };
    if (route.kind === 'domain') { extra.domain = route.domain; extra.action = kind === 'commit' ? 'commit' : 'reject'; }
    // A request carried out by a give on this phone is closed as `replaced` (the person gave their mandate; nothing was rejected).
    if (what === 'reject') extra.outcome = extras.outcome ?? 'rejected';
    if (what === 'reject' && extras.outcome === 'change_needed' && extras.noteEncrypted) extra.note_encrypted = extras.noteEncrypted;
    const path = route.kind === 'approver' ? what : 'resolve';
    const reply = await d.api.decide(head.head.id, path, decisionBody({ extras: extra, contentHash: ready.contentHash, decision, sig }), bearer);
    if (!reply.ok) {
      if (reply.status === 401 || reply.code === 'SESSION_EXPIRED') { d.session.lost(bearer); return 'session_ended'; }
      if (reply.status === 0) throw new DecideError('as_unreachable');
      // A server failure after the request: the decision may have gone through (the card then reads the proposal again).
      if (reply.status >= 500) throw Object.assign(new DecideError('generic'), { status: reply.status });
      throw new DecideError(DECISION_CODES.has(reply.code.toLowerCase()) ? reply.code.toLowerCase() : 'generic');
    }
    // No ticket id: an approver's answer carries their own approval record, not a ticket (DecisionResult). A colleague's
    // approval that needs no further one: the owner's gateway runs it now (its name from the team's signed member list).
    if (what !== 'approve' || route.kind !== 'approver') return {};
    // Only the server's own word that the proposal is now committed (no further approval needed) says so.
    const answer = reply.data as { status?: unknown; requiredApprovals?: unknown; approvedCount?: unknown };
    if (answer.status === 'committed') return colleagueApprovedResult(ready.colleague?.name);
    // Still pending with no colleague left to approve: a Review mandate's owner approves too (the request as read just now).
    if (answer.status === 'pending') {
      const stillNeeded = typeof answer.requiredApprovals === 'number' && typeof answer.approvedCount === 'number' ? answer.requiredApprovals - answer.approvedCount : undefined;
      return colleagueApprovedOwnerOpen(ownerPartOf(fresh.data), ready.colleague?.name, stillNeeded) ?? {};
    }
    return {};
  }
}

/** The owner's part of a request as the server served it just before the decision: the Review domains and who committed them. */
function ownerPartOf(p: unknown): { pendingDomains: string[]; committedBy: Record<string, unknown> } {
  const o = typeof p === 'object' && p !== null ? p as { pendingDomains?: unknown; committedBy?: unknown } : {};
  const pendingDomains = Array.isArray(o.pendingDomains) ? o.pendingDomains.filter((d): d is string => typeof d === 'string') : [];
  const committedBy = typeof o.committedBy === 'object' && o.committedBy !== null && !Array.isArray(o.committedBy) ? o.committedBy as Record<string, unknown> : {};
  return { pendingDomains, committedBy };
}

/** The Authority Server's refusal codes of a decision that have a sentence of their own (texts.ts); every other code reads as the generic one. */
const DECISION_CODES = new Set([
  'device_decision_required', 'device_mismatch', 'not_active', 'bad_signature', 'proposal_mismatch', 'action_type_unknown',
  'chain_ahead', 'fork', 'decision_nonce_reused', 'device_decision_exists', 'content_mismatch', 'proposal_already_decided',
  'mandate_revoked', 'mandate_expired', 'wrong_root', 'check_required',
]);
