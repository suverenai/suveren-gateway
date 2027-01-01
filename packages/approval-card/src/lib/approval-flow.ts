/**
 * Approval card v3 — the pure parts of the flow (UI spec §17). No React, no
 * fetching: the words of a decision, the ticket line, which card comes next.
 */
import { S8 } from '../proposal-readers/texts';

/** What the person chose on the card. */
export type DecisionKind = 'approve' | 'reject' | 'change';

/**
 * What the gateway answered once a decision went through. Nothing here is a guess. It never names a ticket: no decision
 * answer carries one. An approver's `approve` answers with their own signed approval record (another id); the one ticket
 * is issued later, when the owner's gateway runs the proposal, and is seen on Tickets.
 */
export interface DecisionResult {
  /** A plain extra line instead of the ticket (e.g. "1 more approval needed"). */
  detail?: string;
  /** The detail is the line that the note could not be sealed for the person whose AI asked: it stands in place of the stamp's word. */
  noteUnreadable?: boolean;
  /**
   * The stamp's line after a colleague's approval that needs no further approval ({@link ownerRunsItLine}). Unlike `detail`
   * it does not end the card's wait for the outcome: a refusal after the approval is still shown.
   */
  line?: string;
  /**
   * The line of the "not known" result when no outcome came within the card's wait, if this decision has its
   * own ({@link ownerWaitLine} for a colleague's approval). None: the owner's own text stands.
   */
  unknownLine?: string;
  /**
   * The stamp's line once the Authority Server reports the proposal `executed` ({@link ownerGotTicketLine}, D2), in place of `line`.
   * `executed` is set by the Authority Server in the same transaction in which it issues the ticket to the gateway that asked for it
   * (suveren-authority-server api/as/ticket: executeProposalAtomic). Nothing reports back whether the action then ran, so the line
   * claims the ticket and nothing more.
   */
  ticketLine?: string;
}

/**
 * A colleague's approval is in, nothing else is needed: the owner's gateway runs the action and gets its ticket
 * (approved by the owner, 2026-12-29). `ownerName`: the owner's display name; none known → "The owner's".
 */
export function ownerRunsItLine(ownerName: string | null | undefined): string {
  const name = ownerName?.trim();
  return name ? `${name}'s gateway runs it now` : "The owner's gateway runs it now";
}

/**
 * A colleague's approval is in, and after a while still no outcome (text round addendum 2, D3, approved 2026-12-30). The fallback
 * without a name follows D1's pattern ("The owner's gateway …").
 */
export function ownerWaitLine(ownerName: string | null | undefined): string {
  const name = ownerName?.trim();
  return `No answer yet. ${name ? `${name}'s` : "The owner's"} gateway will run it once it gets the ticket; nothing more is needed from you.`;
}

/**
 * A colleague's approval is in and the Authority Server has issued the ticket to the owner's gateway (text round addendum 2, D2,
 * approved 2026-12-30 "as you recommend"): the proposal reads `executed`. Not "ran": no signal says the action ran.
 */
export function ownerGotTicketLine(ownerName: string | null | undefined): string {
  const name = ownerName?.trim();
  return `${name ? `${name}'s` : "The owner's"} gateway got the ticket.`;
}

/** The result of a colleague's approval that needs no further one: the stamp's line (D1), its "not known" line (D3) and its line once the ticket is issued (D2). */
export function colleagueApprovedResult(ownerName: string | null | undefined): DecisionResult {
  return { line: ownerRunsItLine(ownerName), unknownLine: ownerWaitLine(ownerName), ticketLine: ownerGotTicketLine(ownerName) };
}

/**
 * A colleague's approval is in, no further colleague is needed, and the proposal still waits: under Review the owner also
 * approves every action (protocol 0.8, Group roles, rule 7; the Authority Server keeps it pending until the owner has too).
 * Said so, never "nothing more is needed" (independent review 2027-01-01; Fable check). No name known → "The owner".
 */
export function ownerStillApprovesLine(ownerName: string | null | undefined): string {
  const name = ownerName?.trim();
  return `You approved this request. It runs only after ${name || 'the owner'} approves it too.`;
}

/** Whether the owner's own decision (a Review mandate's domain) is still open on this proposal. */
export function ownerDecisionOpen(p: { pendingDomains?: readonly string[] | null; committedBy?: Record<string, unknown> | null }): boolean {
  return (p.pendingDomains ?? []).some(d => !(d in (p.committedBy ?? {})));
}

/**
 * The result of a colleague's approval the server answered with `pending`: when no further colleague is needed (or the counts
 * are not known) and the owner's own decision is open, the owner still approves; null otherwise.
 */
export function colleagueApprovedOwnerOpen(
  p: { pendingDomains?: readonly string[] | null; committedBy?: Record<string, unknown> | null },
  ownerName: string | null | undefined,
  stillNeeded?: number,
): DecisionResult | null {
  if (stillNeeded !== undefined && stillNeeded > 0) return null;
  return ownerDecisionOpen(p) ? { detail: ownerStillApprovesLine(ownerName) } : null;
}

/** The result once the Authority Server reports the proposal `executed`: its {@link DecisionResult.ticketLine} in place of the line (D2). */
export function resultAfterTicket(result: DecisionResult): DecisionResult {
  return result.ticketLine ? { ...result, line: result.ticketLine } : result;
}

/** "Approving…" while the call is out (§17.5.1). */
export function workingWord(kind: DecisionKind, isMandate: boolean): string {
  if (kind === 'approve') return isMandate ? 'Signing' : 'Approving';
  return kind === 'reject' ? 'Rejecting' : 'Sending';
}

/** The stamp's word — shown only after the gateway answered (§17.5.2). */
export function stampWord(kind: DecisionKind, isMandate: boolean): string {
  if (kind === 'approve') return isMandate ? 'Signed' : 'Approved';
  return kind === 'reject' ? 'Rejected' : 'Sent back to the AI';
}

/** The line under the stamp: an extra detail, the decision's own line, or "Recorded". Never a ticket id (see {@link DecisionResult}). */
export function stampLine(_kind: DecisionKind, result: DecisionResult | undefined): string {
  return result?.detail ?? result?.line ?? 'Recorded';
}

/**
 * "Ask for changes" went through, but the note was sealed without the person whose AI asked or the mandate owner (`unreadableFor`
 * from the gateway's note encryption). The card sends every label of the proposal's readers, and under v0.8 those are DIDs of the owner,
 * every signed approver and the decider; a person on device keys has no account key, so each of those DIDs can land in `unreadableFor`.
 * So only two people are ever named: the proposer and the owner, each given in EVERY form the person has (account id and DID), and
 * the decider (also in every form) never is. Approvers who did not ask are not named: the note is not for them.
 * Undefined when neither can fail to read it (the usual "Sent back to the AI" stands).
 */
export function unreadableNoteLine(
  unreadableFor: readonly string[] | undefined,
  o: { self: readonly string[]; proposer: readonly string[]; owner: readonly string[]; nameOf: (label: string) => string },
): string | undefined {
  const self = new Set(o.self);
  const asked = new Set([...o.proposer, ...o.owner]);
  const lines = new Set<string>();
  for (const label of unreadableFor ?? []) {
    if (!label || self.has(label) || !asked.has(label)) continue;
    // A name the gateway could not give (it hands the label back) is never shown: the line without a name stands.
    const name = o.nameOf(label);
    lines.add(!name || name === label ? S8.noteNotReadableNoName : S8.noteNotReadable(name));
  }
  return lines.size === 0 ? undefined : [...lines].join(' ');
}

/**
 * The card to show after `decidedId` is done: the one that takes its place
 * (the next in line), the last one when the decided card was last, or null
 * when nothing is left (the empty list).
 */
export function nextAfter(ids: readonly string[], decidedId: string): string | null {
  const at = ids.indexOf(decidedId);
  const rest = ids.filter((id) => id !== decidedId);
  if (rest.length === 0) return null;
  if (at < 0) return rest[0];
  return rest[Math.min(at, rest.length - 1)];
}

/** "2 of 5" (1-based), or null when the id is not in the queue. */
export function positionLabel(ids: readonly string[], id: string | null): string | null {
  if (!id) return null;
  const at = ids.indexOf(id);
  return at < 0 ? null : `${at + 1} of ${ids.length}`;
}

/** The small label on the card that slides in after a decision. */
export function nextLabel(ids: readonly string[], id: string): string | null {
  const pos = positionLabel(ids, id);
  return pos ? `Next · ${pos}` : null;
}

/** The list's one menu (§17.1), in place of the three tabs. */
export type QueueView = 'me' | 'others' | 'all';
export const QUEUE_VIEWS: readonly { id: QueueView; label: string }[] = [
  { id: 'me', label: 'For me' },
  { id: 'others', label: 'Others' },
  { id: 'all', label: 'All' },
];

/** Which key press does what on a card (§17.1). Decisions never have a key. */
export type NavKey = 'prev' | 'next' | 'list';
export function navKeyFor(key: string): NavKey | null {
  if (key === 'ArrowLeft') return 'prev';
  if (key === 'ArrowRight') return 'next';
  if (key === 'Escape') return 'list';
  return null;
}

/** Fired once the gateway has ANSWERED a decision: the nav badge re-reads the same queue the page does. */
export const APPROVALS_CHANGED_EVENT = 'suveren:approvals-changed';
export function announceApprovalDecided(target: EventTarget | undefined = typeof window !== 'undefined' ? window : undefined): void {
  target?.dispatchEvent(new Event(APPROVALS_CHANGED_EVENT));
}

/**
 * The card found its proposal no longer waiting (decided on another device, rejected, run out): the host drops the card, re-reads
 * the queue and says so on the page. Detail: { id }.
 */
export const APPROVAL_GONE_EVENT = 'suveren:approval-gone';
export function announceApprovalGone(id: string, target: EventTarget | undefined = typeof window !== 'undefined' ? window : undefined): void {
  target?.dispatchEvent(new CustomEvent(APPROVAL_GONE_EVENT, { detail: { id } }));
}
/** The proposal the server returns is no longer waiting for a decision. */
export function isNoLongerWaiting(fresh: { status: string } | null | undefined): boolean {
  return !!fresh && fresh.status !== 'pending';
}
/**
 * The decision was refused because the proposal was no longer waiting: this call changed nothing. Only an explicit refusal counts,
 * never a timeout or another error (the decision may then have gone through). The codes of every route a decision takes:
 * the gateway's device route (`proposal_not_pending`), a v0.8 Authority Server (`PROPOSAL_ALREADY_DECIDED`), a v0.7 one
 * ("Proposal is already <status>"), the phone (`DecideError` code `not_pending`).
 */
const ALREADY_DECIDED_CODES = new Set(['proposal_not_pending', 'proposal_already_decided', 'not_pending']);
export function isAlreadyDecidedRefusal(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && ALREADY_DECIDED_CODES.has(code.toLowerCase())) return true;
  // A v0.7 Authority Server refuses with this sentence and no code (gateways without device keys).
  const msg = err instanceof Error ? err.message : '';
  return typeof code !== 'string' && /^Proposal is already [a-z]+$/.test(msg);
}
/**
 * The decision's answer never arrived, so it may have gone through: the network failed, the server could not be reached, or it
 * failed (5xx) after the request. A refusal with a reason (a 4xx, a code) is never unclear: the server did not take it.
 */
export function isUnclearFailure(err: unknown): boolean {
  const e = err as { code?: unknown; status?: unknown } | null;
  if (e?.code === 'as_unreachable') return true;
  if (typeof e?.status === 'number') return e.status >= 500 || e.status === 0;
  return err instanceof TypeError; // fetch() itself failed
}
/**
 * The decision the server now holds is the one this card tried to send: approve → committed/executed/refused, reject or ask for
 * changes → rejected. Used when this card's own call failed without a clear refusal (a lost answer): the card shows the result.
 */
export function serverHoldsKind(kind: DecisionKind, fresh: { status: string }): boolean {
  if (kind === 'approve') return fresh.status === 'committed' || fresh.status === 'executed' || fresh.status === 'refused';
  return fresh.status === 'rejected';
}
/** Shown on the card and, for a few seconds, on the page after the card closed. */
export const DECIDED_ELSEWHERE = 'This request was already decided, or it ran out. Nothing changed here.'; // approved 2026-12-02 (B)
/** How long the page keeps that notice (long enough to read it). */
export const DECIDED_ELSEWHERE_MS = 8_000;

/**
 * What the card's primary button does. A device-key account GIVES an AI-proposed mandate in place on the card with the one give
 * driver the give page uses (prepare, Touch ID or the phone, progress, result) — never a bare decision, never a detour through the
 * edit form (maintainer, 2026-11-20). Everything else is decided on the card.
 */
export function approveRoute(o: { giveWording: boolean; isMandate: boolean; canGive: boolean }): 'give' | 'decide' {
  return o.giveWording && o.isMandate && o.canGive ? 'give' : 'decide';
}
