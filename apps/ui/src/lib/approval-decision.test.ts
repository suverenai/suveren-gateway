/**
 * "Ask for changes" from the gateway page (approved 2026-12-23): when the note could not be sealed for the person whose AI asked, the
 * decision still goes through and the card says so. The gateway's own answer (`unreadableFor`) is what decides; the wire is faked here only
 * at the HTTP edge (spClient), the line itself is the real one.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const calls: { reject: unknown[][]; resolve: unknown[][] } = { reject: [], resolve: [] };
let unreadable: string[] = [];
vi.mock('./sp-client', () => ({
  spClient: {
    encryptProposalNote: vi.fn(async () => ({ noteEncrypted: { ciphertext: 'c', keys: {} }, unreadableFor: unreadable })),
    resolveProposal: vi.fn(async (...a: unknown[]) => { calls.resolve.push(a); return {}; }),
    rejectProposal: vi.fn(async (...a: unknown[]) => { calls.reject.push(a); return {}; }),
  },
}));
vi.mock('./my-queue', () => ({ resolveDomainFor: () => 'owner' }));
vi.mock('@suveren/approval-card/lib/use-proposal-content', () => ({
  contentHashForDecision: async () => undefined,
  noteRecipients: () => ['anna', 'me'],
}));

import { decideInQueue, decideAsApprover } from './approval-decision';
import type { Proposal } from './sp-client';

const proposal = { id: 'p1', authorizationId: 'a1', createdBy: 'anna', pendingApprovers: ['me'], pendingDomains: ['owner'] } as unknown as Proposal;
const nameOf = (id: string) => ({ anna: 'Anna', me: 'Me' }[id] ?? id);
const NONAME = 'Sent back. The person who asked cannot read your note yet, so tell them yourself what to change.';
const LINE = 'Sent back to Anna. They cannot read your note yet, so tell them yourself what to change.';

beforeEach(() => { calls.reject = []; calls.resolve = []; unreadable = []; });

describe.each([
  ['queue', (n: (id: string) => string) => decideInQueue(proposal, { kind: 'change', note: 'Use the reply address.' }, { activeDomain: 'owner', userId: 'me', nameOf: n })],
  ['approver', (n: (id: string) => string) => decideAsApprover(proposal, { kind: 'change', note: 'Use the reply address.' }, { userId: 'me', nameOf: n })],
] as const)('Ask for changes through the %s route', (_route, run) => {
  const sent = () => calls.resolve.length + calls.reject.length;

  it('proposer readable: the decision goes through and the old "sent" stamp stands', async () => {
    unreadable = [];
    expect(await run(nameOf)).toEqual({});
    expect(sent()).toBe(1);
  });
  it('proposer unreadable: the decision still goes through, and the approved line names them', async () => {
    unreadable = ['anna'];
    expect(await run(nameOf)).toEqual({ detail: LINE, noteUnreadable: true });
    expect(sent()).toBe(1);
  });
  it('proposer unreadable and no name known (the map hands the id back): the line without a name, never the id', async () => {
    unreadable = ['anna'];
    expect(await run((id) => id)).toEqual({ detail: NONAME, noteUnreadable: true });
  });
  it('same person (Personal): the own id in the unreadable list is not named, the old text stands', async () => {
    unreadable = ['me'];
    expect(await run(nameOf)).toEqual({});
    expect(sent()).toBe(1);
  });
});
