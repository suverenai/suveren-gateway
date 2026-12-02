import { describe, it, expect } from 'vitest';
import { approveRoute, workingWord, stampWord, stampLine, ticketIdOf, nextAfter, positionLabel, nextLabel, navKeyFor, isAlreadyDecidedRefusal, isUnclearFailure, serverHoldsKind } from './approval-flow';

describe('approval flow words (UI spec §17.5)', () => {
  it('names the call while it is out, and the stamp after', () => {
    expect(workingWord('approve', false)).toBe('Approving');
    expect(workingWord('approve', true)).toBe('Signing');
    expect(workingWord('reject', false)).toBe('Rejecting');
    expect(workingWord('change', false)).toBe('Sending');
    expect(stampWord('approve', false)).toBe('Approved');
    expect(stampWord('approve', true)).toBe('Signed');
    expect(stampWord('reject', false)).toBe('Rejected');
    expect(stampWord('change', false)).toBe('Sent back to the AI');
  });
  it('the line under the stamp is a ticket only when the gateway sent one', () => {
    expect(stampLine('approve', { ticketId: '3fa9c1d2-aaaa-bbbb' })).toBe('Ticket 3fa9c1d2');
    expect(stampLine('approve', {})).toBe('Recorded');
    expect(stampLine('approve', undefined)).toBe('Recorded');
    expect(stampLine('reject', { ticketId: 'x1' })).toBe('Recorded');
    expect(stampLine('approve', { detail: '1 more approval needed' })).toBe('1 more approval needed');
  });
  it('reads a ticket id off a receipt object, nothing else', () => {
    expect(ticketIdOf({ id: 'abc' })).toBe('abc');
    expect(ticketIdOf({ receiptId: 'r1' })).toBe('r1');
    expect(ticketIdOf({})).toBeUndefined();
    expect(ticketIdOf(null)).toBeUndefined();
    expect(ticketIdOf({ id: 42 })).toBeUndefined();
  });
});

describe('which card comes next', () => {
  const ids = ['a', 'b', 'c'];
  it('the next one takes the place; the last falls back; none left is null', () => {
    expect(nextAfter(ids, 'a')).toBe('b');
    expect(nextAfter(ids, 'b')).toBe('c');
    expect(nextAfter(ids, 'c')).toBe('b');
    expect(nextAfter(['a'], 'a')).toBeNull();
    expect(nextAfter(ids, 'zzz')).toBe('a');
  });
  it('position labels count from one', () => {
    expect(positionLabel(ids, 'b')).toBe('2 of 3');
    expect(positionLabel(ids, 'zzz')).toBeNull();
    expect(positionLabel(ids, null)).toBeNull();
    expect(nextLabel(['b', 'c'], 'b')).toBe('Next · 1 of 2');
  });
});

describe('keys', () => {
  it('only arrows and Escape move; no key decides', () => {
    expect(navKeyFor('ArrowLeft')).toBe('prev');
    expect(navKeyFor('ArrowRight')).toBe('next');
    expect(navKeyFor('Escape')).toBe('list');
    for (const k of ['a', 'A', 'c', 'C', 'r', 'R', 'Enter', ' ']) expect(navKeyFor(k)).toBeNull();
  });
});

describe('nav badge refresh', () => {
  it('announces a confirmed decision so the sidebar re-reads the queue', async () => {
    const { announceApprovalDecided, APPROVALS_CHANGED_EVENT } = await import('./approval-flow');
    const t = new EventTarget();
    let n = 0;
    t.addEventListener(APPROVALS_CHANGED_EVENT, () => { n++; });
    announceApprovalDecided(t);
    expect(n).toBe(1);
    expect(() => announceApprovalDecided(undefined)).not.toThrow();
  });
});

describe('card gone (decided elsewhere)', () => {
  it('announces the proposal id, and only a proposal that is not pending counts as gone', async () => {
    const { announceApprovalGone, APPROVAL_GONE_EVENT, isNoLongerWaiting, DECIDED_ELSEWHERE } = await import('./approval-flow');
    const t = new EventTarget();
    const ids: string[] = [];
    t.addEventListener(APPROVAL_GONE_EVENT, (e) => ids.push((e as CustomEvent).detail.id));
    announceApprovalGone('p1', t);
    expect(ids).toEqual(['p1']);
    expect(() => announceApprovalGone('p1', undefined)).not.toThrow();
    expect(isNoLongerWaiting({ status: 'pending' })).toBe(false);
    expect(isNoLongerWaiting({ status: 'committed' })).toBe(true);
    expect(isNoLongerWaiting(null)).toBe(false);
    expect(DECIDED_ELSEWHERE).toBe('This request was already decided, or it ran out. Nothing changed here.');
  });
});

describe('approveRoute: one mechanism for giving a mandate (2026-11-20)', () => {
  it('a device-key account gives an AI-proposed mandate in place with the give driver, never with a bare decision', () => {
    expect(approveRoute({ giveWording: true, isMandate: true, canGive: true })).toBe('give');
  });
  it('everything else is decided on the card: an action, a gateway without device keys, content not readable here', () => {
    expect(approveRoute({ giveWording: true, isMandate: false, canGive: true })).toBe('decide');
    expect(approveRoute({ giveWording: false, isMandate: true, canGive: true })).toBe('decide');
    expect(approveRoute({ giveWording: true, isMandate: true, canGive: false })).toBe('decide');
  });
});

describe('a refused decision on a proposal that was already decided (review 0.51.3, F1)', () => {
  it('counts only the explicit refusal of each route (by its code), never a lost answer or another error', () => {
    const coded = (code: string, msg = 'words') => Object.assign(new Error(msg), { code, status: 409 });
    // device-key gateway: the thrown words are the gateway's own text, the code rides along (review round 2, F1)
    expect(isAlreadyDecidedRefusal(coded('proposal_not_pending', 'This request is no longer waiting for a decision. Nothing changed.'))).toBe(true);
    expect(isAlreadyDecidedRefusal(coded('PROPOSAL_ALREADY_DECIDED'))).toBe(true); // v0.8 Authority Server
    expect(isAlreadyDecidedRefusal(coded('proposal_already_decided'))).toBe(true); // the phone's DecideError
    expect(isAlreadyDecidedRefusal(Object.assign(new Error('x'), { code: 'not_pending' }))).toBe(true); // the phone's pre-read
    expect(isAlreadyDecidedRefusal(Object.assign(new Error('Proposal is already rejected'), { status: 400 }))).toBe(true); // v0.7, no code
    expect(isAlreadyDecidedRefusal(coded('content_mismatch', 'Proposal is already committed'))).toBe(false);
    expect(isAlreadyDecidedRefusal(new TypeError('Failed to fetch'))).toBe(false);
    expect(isAlreadyDecidedRefusal(coded('as_unreachable'))).toBe(false);
    expect(isAlreadyDecidedRefusal(undefined)).toBe(false);
  });
  it('only a failure whose answer never came is unclear; a refusal with a reason is not', () => {
    expect(isUnclearFailure(new TypeError('Failed to fetch'))).toBe(true);
    expect(isUnclearFailure(Object.assign(new Error('x'), { status: 502 }))).toBe(true);
    expect(isUnclearFailure(Object.assign(new Error('x'), { code: 'as_unreachable' }))).toBe(true);
    expect(isUnclearFailure(Object.assign(new Error('x'), { status: 403, code: 'content_not_shown' }))).toBe(false);
    expect(isUnclearFailure(Object.assign(new Error('x'), { code: 'generic' }))).toBe(false);
    expect(isUnclearFailure(new Error('cancelled'))).toBe(false);
  });
  it('a lost answer is this card\'s result only when the server holds the same decision', () => {
    expect(serverHoldsKind('approve', { status: 'committed' })).toBe(true);
    expect(serverHoldsKind('approve', { status: 'executed' })).toBe(true);
    expect(serverHoldsKind('approve', { status: 'refused' })).toBe(true);
    expect(serverHoldsKind('approve', { status: 'rejected' })).toBe(false);
    expect(serverHoldsKind('approve', { status: 'expired' })).toBe(false);
    expect(serverHoldsKind('reject', { status: 'rejected' })).toBe(true);
    expect(serverHoldsKind('change', { status: 'rejected' })).toBe(true);
    expect(serverHoldsKind('reject', { status: 'committed' })).toBe(false);
  });
});
