/**
 * "Ask for changes" from the gateway page (approved 2026-12-23): when the note could not be sealed for the person whose AI asked (or the
 * mandate owner), the decision still goes through and the card says so. The gateway's own answer (`unreadableFor`) is what decides; the wire
 * is faked only at the HTTP edge (spClient). The data is v0.8's: the card's labels and `unreadableFor` are DIDs, and people on device keys
 * have no account key, so their DIDs come back unreadable too (the decider's and the other approvers' as well).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const calls: { reject: unknown[][]; resolve: unknown[][] } = { reject: [], resolve: [] };
let unreadable: string[] = [];
let approveAnswer: Record<string, unknown> | null = null;
vi.mock('./sp-client', () => ({
  spClient: {
    encryptProposalNote: vi.fn(async () => ({ noteEncrypted: { ciphertext: 'c', keys: {} }, unreadableFor: unreadable })),
    resolveProposal: vi.fn(async (...a: unknown[]) => { calls.resolve.push(a); return {}; }),
    rejectProposal: vi.fn(async (...a: unknown[]) => { calls.reject.push(a); return {}; }),
    // The Authority Server's real approve answer: the approver's own signed approval record, never a ticket.
    approveProposal: vi.fn(async () => approveAnswer ?? ({
      receipt: { id: '2f1e5a40-0000-4000-8000-000000000000', type: 'action-approval', approver: 'ub', actionId: 'p1', signature: 's' },
      status: 'committed', approvedBy: { ub: { receiptId: '2f1e5a40-0000-4000-8000-000000000000', at: 1 } }, requiredApprovals: 1, approvedCount: 1,
    })),
    getAttestationIntent: vi.fn(async () => null),
  },
}));
vi.mock('./my-queue', () => ({ resolveDomainFor: () => 'owner' }));
vi.mock('@suveren/approval-card/lib/use-proposal-content', () => ({
  contentHashForDecision: async () => undefined,
  noteRecipients: (p: { createdBy?: string }, self: string) => [p.createdBy ?? '', self],
}));

import { decideInQueue, decideAsApprover } from './approval-decision';
import { buildFormsOf, buildPlainNameMap } from './member-names';
import type { NoteNames } from './approval-team-info';
import type { Proposal } from './sp-client';

const D = { alice: 'did:key:alice', ben: 'did:key:ben', cora: 'did:key:cora', olga: 'did:key:olga' };
// Name (email) as the member map shows it elsewhere; the sentence must use the plain name.
const users = [
  { id: 'ua', did: D.alice, name: 'Alice', email: 'alice@x.test' },
  { id: 'ub', did: D.ben, name: 'Ben', email: 'ben@x.test' },
  { id: 'uc', did: D.cora, name: 'Cora', email: 'cora@x.test' },
  { id: 'uo', did: D.olga, name: 'Olga', email: 'olga@x.test' },
];
const names = (ownerDid: string | null, known = users): NoteNames => {
  const plain = buildPlainNameMap(known);
  return { plainNameOf: (l) => plain.get(l) ?? l, formsOf: buildFormsOf(known), ownerDid };
};
const LINE = (n: string) => `Sent back to ${n}. They cannot read your note yet, so tell them yourself what to change.`;
const NONAME = 'Sent back. The person who asked cannot read your note yet, so tell them yourself what to change.';
const prop = (createdBy: string, pendingApprovers: string[] = ['ub', 'uc']) => ({ id: 'p1', authorizationId: 'a1', createdBy, pendingApprovers, pendingDomains: ['owner'] }) as unknown as Proposal;

beforeEach(() => { calls.reject = []; calls.resolve = []; unreadable = []; approveAnswer = null; });

type Run = (p: Proposal, decider: string, n: NoteNames | undefined) => Promise<unknown>;
describe.each([
  ['queue', (p, decider, n) => decideInQueue(p, { kind: 'change', note: 'Use the reply address.' }, { activeDomain: 'owner', userId: decider, names: n })],
  ['approver', (p, decider, n) => decideAsApprover(p, { kind: 'change', note: 'Use the reply address.' }, { userId: decider, names: n })],
] as Array<[string, Run]>)('Ask for changes through the %s route', (_route, run) => {
  const sent = () => calls.resolve.length + calls.reject.length;

  it('proposer readable: the decision goes through and the old "sent" stamp stands', async () => {
    unreadable = [];
    expect(await run(prop('ua'), 'uc', names(D.alice))).toEqual({});
    expect(sent()).toBe(1);
  });
  it('proposer unreadable (v0.8 DIDs): the decision still goes through, the line names them by plain name', async () => {
    unreadable = [D.alice];
    expect(await run(prop('ua'), 'uc', names(D.olga))).toEqual({ detail: LINE('Alice'), noteUnreadable: true });
    expect(sent()).toBe(1);
  });
  it('A: the owner on device keys decides on their own page: their own and the approvers\' DIDs are unreadable, nothing is named', async () => {
    unreadable = [D.olga, D.ben, D.cora];
    expect(await run(prop('uo'), 'uo', names(D.olga))).toEqual({});
    expect(sent()).toBe(1);
  });
  it('B: Cora decides Alice\'s request, Ben is an approver too: only Alice is named', async () => {
    unreadable = [D.alice, D.ben, D.cora];
    expect(await run(prop('ua'), 'uc', names(D.alice))).toEqual({ detail: LINE('Alice'), noteUnreadable: true });
  });
  it('proposer is not the owner: both are named, the approver is not', async () => {
    unreadable = [D.alice, D.olga, D.ben, D.cora];
    expect(await run(prop('ua'), 'uc', names(D.olga))).toEqual({ detail: `${LINE('Alice')} ${LINE('Olga')}`, noteUnreadable: true });
  });
  it('proposer unreadable and no name known: the line without a name, never an id or a DID', async () => {
    unreadable = ['ux'];
    expect(await run(prop('ux'), 'uc', names(null))).toEqual({ detail: NONAME, noteUnreadable: true });
    unreadable = ['ua'];
    expect(await run(prop('ua'), 'uc', names(null, []))).toEqual({ detail: NONAME, noteUnreadable: true });
  });
  it('same person (Personal): the own id in the unreadable list is not named, the old text stands', async () => {
    unreadable = ['uo'];
    expect(await run(prop('uo'), 'uo', names(D.olga))).toEqual({});
    expect(sent()).toBe(1);
  });
});

describe('Approve as an above-cap approver', () => {
  it("names no ticket: the answer is the approver's own approval record; the one ticket comes when the owner's gateway runs it", async () => {
    // With its own "not known" line (text round addendum 2, D3, approved 2026-12-30; the fallback follows D1's pattern).
    // 0.59 kit walk: Ben's stamp said "Ticket 2f1e5a40" (his approval record) while Anna's Tickets page showed the real ticket.
    expect(await decideAsApprover(prop('ua'), { kind: 'approve' }, { userId: 'ub', names: names(D.alice) })).toEqual({ line: "Alice's gateway runs it now", unknownLine: "No answer yet. Alice's gateway will run it once it gets the ticket; nothing more is needed from you.", ticketLine: "Alice's gateway got the ticket." });
    // no name known for the owner (a bare DID, or no member list)
    expect(await decideAsApprover(prop('ua'), { kind: 'approve' }, { userId: 'ub', names: names('did:key:stranger') })).toEqual({ line: "The owner's gateway runs it now", unknownLine: "No answer yet. The owner's gateway will run it once it gets the ticket; nothing more is needed from you.", ticketLine: "The owner's gateway got the ticket." });
    expect(await decideAsApprover(prop('ua'), { kind: 'approve' }, { userId: 'ub' })).toEqual({ line: "The owner's gateway runs it now", unknownLine: "No answer yet. The owner's gateway will run it once it gets the ticket; nothing more is needed from you.", ticketLine: "The owner's gateway got the ticket." });
  });
  it('says nothing about running while the server still has it pending (another approval needed, whatever the counts say)', async () => {
    approveAnswer = { receipt: { id: 'r', type: 'action-approval' }, status: 'pending', approvedBy: {}, requiredApprovals: 1, approvedCount: 1 };
    // the owner's own decision is done (or there is none): nothing is said about running
    const ownerDone = { ...prop('ua'), committedBy: { owner: { userId: 'ua', at: 1 } } } as unknown as Proposal;
    expect(await decideAsApprover(ownerDone, { kind: 'approve' }, { userId: 'ub', names: names(D.alice) })).toEqual({});
    // a Review mandate: the owner's own decision is still open, so the colleague learns the owner approves too (independent review 2027-01-01)
    expect(await decideAsApprover(prop('ua'), { kind: 'approve' }, { userId: 'ub', names: names(D.alice) })).toEqual({ detail: 'You approved this request. It runs only after Alice approves it too.' });
    expect(await decideAsApprover(prop('ua'), { kind: 'approve' }, { userId: 'ub' })).toEqual({ detail: 'You approved this request. It runs only after the owner approves it too.' });
    approveAnswer = { receipt: { id: 'r', type: 'action-approval' }, status: 'pending', approvedBy: {}, requiredApprovals: 2, approvedCount: 1 };
    expect(await decideAsApprover(prop('ua'), { kind: 'approve' }, { userId: 'ub', names: names(D.alice) })).toEqual({ detail: '1 more approval still needed' });
  });
  it("the server's committed wins over counts that say more are needed (v0.8: signed count 1, team setting raised to 2 since)", async () => {
    approveAnswer = { receipt: { id: 'r', type: 'action-approval' }, status: 'committed', approvedBy: {}, requiredApprovals: 2, approvedCount: 1 };
    expect(await decideAsApprover(prop('ua'), { kind: 'approve' }, { userId: 'ub', names: names(D.alice) })).toEqual({ line: "Alice's gateway runs it now", unknownLine: "No answer yet. Alice's gateway will run it once it gets the ticket; nothing more is needed from you.", ticketLine: "Alice's gateway got the ticket." });
  });
});
