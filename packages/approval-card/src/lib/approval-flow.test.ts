import { describe, it, expect } from 'vitest';
import { approveRoute, workingWord, stampWord, stampLine, ownerRunsItLine, nextAfter, positionLabel, nextLabel, navKeyFor, isAlreadyDecidedRefusal, isUnclearFailure, serverHoldsKind, unreadableNoteLine } from './approval-flow';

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
  it('the line under the stamp never names a ticket: no decision answer carries one', () => {
    expect(stampLine('approve', {})).toBe('Recorded');
    expect(stampLine('approve', undefined)).toBe('Recorded');
    expect(stampLine('approve', { detail: '1 more approval needed' })).toBe('1 more approval needed');
    expect(stampLine('approve', { line: "Anna's gateway runs it now" })).toBe("Anna's gateway runs it now");
    expect(stampLine('approve', { detail: '1 more approval needed', line: 'x' })).toBe('1 more approval needed');
  });
  it("a colleague's approval: the owner's gateway runs it now (approved by the owner, 2026-12-29)", () => {
    expect(ownerRunsItLine('Anna')).toBe("Anna's gateway runs it now");
    expect(ownerRunsItLine(null)).toBe("The owner's gateway runs it now");
    expect(ownerRunsItLine(undefined)).toBe("The owner's gateway runs it now");
    expect(ownerRunsItLine('  ')).toBe("The owner's gateway runs it now");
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

describe('a note the person whose AI asked cannot read (approved 2026-12-23)', () => {
  // v0.8: the card sends every label of the proposal's readers, and those are DIDs. People on device keys have no account key, so each
  // of their DIDs can come back as unreadable. Only the proposer and the owner may be named; the decider never is.
  const DID = { alice: 'did:key:alice', ben: 'did:key:ben', cora: 'did:key:cora', olga: 'did:key:olga' };
  const forms: Record<string, string[]> = {
    ua: ['ua', DID.alice], [DID.alice]: ['ua', DID.alice], ub: ['ub', DID.ben], [DID.ben]: ['ub', DID.ben],
    uc: ['uc', DID.cora], [DID.cora]: ['uc', DID.cora], uo: ['uo', DID.olga], [DID.olga]: ['uo', DID.olga],
  };
  const plain: Record<string, string> = { ua: 'Alice', [DID.alice]: 'Alice', ub: 'Ben', [DID.ben]: 'Ben', uc: 'Cora', [DID.cora]: 'Cora', uo: 'Olga', [DID.olga]: 'Olga' };
  const nameOf = (l: string) => plain[l] ?? l;
  const formsOf = (l?: string) => (l ? (forms[l] ?? [l]) : []);
  const ctx = (o: { decider: string; proposer: string; owner?: string; nameOf?: (l: string) => string }) => ({
    self: formsOf(o.decider), proposer: formsOf(o.proposer), owner: o.owner ? formsOf(o.owner) : [], nameOf: o.nameOf ?? nameOf,
  });
  const LINE = (n: string) => `Sent back to ${n}. They cannot read your note yet, so tell them yourself what to change.`;
  const NONAME = 'Sent back. The person who asked cannot read your note yet, so tell them yourself what to change.';

  it('proposer readable: nothing is unreadable, no line, the usual "sent" stamp stands', () => {
    expect(unreadableNoteLine([], ctx({ decider: 'uc', proposer: 'ua', owner: 'uo' }))).toBeUndefined();
    expect(unreadableNoteLine(undefined, ctx({ decider: 'uc', proposer: 'ua' }))).toBeUndefined();
    expect(stampLine('change', {})).toBe('Recorded');
    expect(stampWord('change', false)).toBe('Sent back to the AI');
  });
  it('proposer unreadable: the approved line with the plain name, no pronoun for a person', () => {
    const line = unreadableNoteLine([DID.alice], ctx({ decider: 'uc', proposer: 'ua' }));
    expect(line).toBe(LINE('Alice'));
    expect(line).not.toMatch(/\b(she|he|her|his|hers)\b/i);
  });
  it('A: the owner on device keys asks their own AI for changes on their own page: nothing is named (the note is sealed to their own devices)', () => {
    // the owner is the decider and the proposer; their DID and the signed approver's DID both come back unreadable
    expect(unreadableNoteLine([DID.olga, DID.ben], ctx({ decider: 'uo', proposer: 'uo', owner: 'uo' }))).toBeUndefined();
    // decided by the account id of the owner, DID given as the owner: still the same person
    expect(unreadableNoteLine([DID.olga], ctx({ decider: 'uo', proposer: 'uo', owner: DID.olga }))).toBeUndefined();
  });
  it('B: Cora decides Alice\'s request, Ben is an approver too: only Alice is named, not Ben and not Cora herself', () => {
    const line = unreadableNoteLine([DID.alice, DID.ben, DID.cora], ctx({ decider: 'uc', proposer: 'ua', owner: DID.alice }));
    expect(line).toBe(LINE('Alice'));
  });
  it('proposer and owner are different people: both are named, the other approver is not', () => {
    const line = unreadableNoteLine([DID.alice, DID.olga, DID.ben, DID.cora], ctx({ decider: 'uc', proposer: 'ua', owner: DID.olga }));
    expect(line).toBe(`${LINE('Alice')} ${LINE('Olga')}`);
  });
  it('the decider is excluded in every form, also when the decider is the owner', () => {
    expect(unreadableNoteLine([DID.cora, 'uc'], ctx({ decider: 'uc', proposer: 'ua', owner: DID.cora }))).toBeUndefined();
  });
  it('a person named in two forms (id and DID) gets one line', () => {
    expect(unreadableNoteLine(['ua', DID.alice], ctx({ decider: 'uc', proposer: 'ua' }))).toBe(LINE('Alice'));
  });
  it('no name known (the map hands the label back): the line without a name, never the label', () => {
    expect(unreadableNoteLine([DID.alice], ctx({ decider: 'uc', proposer: 'ua', nameOf: (l) => l }))).toBe(NONAME);
  });
});
