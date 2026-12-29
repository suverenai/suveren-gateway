/**
 * check-pending-commitments for a request the Authority Server CLOSED because too few people who may approve it are left
 * (AS 0.6.1, APPROVAL_IMPOSSIBLE: someone who could approve it left the team; the request may never have been approved). Before the
 * fix the AI was told "was approved, but the Authority Server refused its ticket … ask the person (e.g. for a higher limit)", which is
 * wrong twice. The AS's own reason is passed on; the gateway adds one next step (approved 2026-12-29, text round item 36). The listing (no id) says it is closed.
 */
import { describe, it, expect, vi } from 'vitest';
import { checkPendingCommitmentsHandler } from '../src/tools/commitments';
import type { SharedState } from '../src/lib/shared-state';
import type { SPProposal } from '../src/lib/sp-client';

// The AS 0.6.1 shape (member-side-effects.ts settleApprovalsOfDeparted → refusePendingProposalAtomic): status refused, its refusal.
const REASON = 'Someone who could approve this has left the team. Too few people who may approve it are left, so it can no longer be approved. Nothing ran.';
const now = Math.floor(Date.now() / 1000);
const CLOSED: SPProposal = {
  id: 'b0ce75dbdcdb', authorizationId: 'authz_1', profileId: 'sales@0.4', path: 'sales@0.4', pendingDomains: [], committedBy: {}, rejectedBy: null,
  tool: 'erp__create_quote', toolArgs: {}, executionContext: {}, status: 'refused', executionResult: null, createdAt: now - 60, expiresAt: now + 3600,
  refusal: { code: 'APPROVAL_IMPOSSIBLE', message: REASON, at: now - 5 }, pendingApprovers: ['u_c'], approvedBy: {}, createdBy: 'u_owner',
};

const stateFor = (byId: (id: string) => Promise<SPProposal | null>, filed: string[] = []) => ({
  spClient: { isUnlocked: () => true, getProposalById: vi.fn().mockImplementation(byId), getCommittedProposals: vi.fn().mockResolvedValue([]) },
  cache: { getAllAuthorizations: () => [], isTeamGroup: () => true },
  proposalSubmissions: { get: () => ({ mandateId: 'mandate-1' }), list: () => filed.map(proposalId => ({ proposalId })) },
  executionJournal: { begin: vi.fn(), complete: vi.fn(), requested: vi.fn() },
} as unknown as SharedState);
const ask = async (st: SharedState, args: Record<string, unknown>) => {
  const r = await checkPendingCommitmentsHandler(st)(args as never);
  return { text: (r.content[0] as { text: string }).text, isError: (r as { isError?: boolean }).isError === true };
};

describe('a request closed because too few people who may approve it are left (APPROVAL_IMPOSSIBLE)', () => {
  it('asked by id: closed, the Authority Server\'s reason as it said it, one next step; never "was approved" or "a higher limit"', async () => {
    const { text, isError } = await ask(stateFor(async () => CLOSED), { proposal_id: CLOSED.id });
    expect(isError).toBe(true);
    expect(text).toBe(
      `Proposal ${CLOSED.id} is CLOSED and will never run. The Authority Server's reason: ${REASON} ` +
      'Do not wait for it. Tell the person the reason above; a new request can only be approved once what it names is done.',
    );
    expect(text).not.toMatch(/was approved|higher limit|refused its ticket|PENDING/);
  });

  it('asked with no id: a request this gateway filed is listed as closed, not pending and not left out', async () => {
    const { text } = await ask(stateFor(async (id) => (id === CLOSED.id ? CLOSED : null), [CLOSED.id]), {});
    expect(text).toContain(`Proposal ${CLOSED.id} is CLOSED and will never run.`);
    expect(text).toContain(REASON);
    expect(text).not.toMatch(/PENDING|No pending commitments/);
  });

  it('the listing stops telling it a day after the close, or once the time it would have waited is over; other refusals stay out', async () => {
    const old = { ...CLOSED, expiresAt: now - 1 };
    expect((await ask(stateFor(async () => old, [CLOSED.id]), {})).text).toContain('No pending commitments');
    const dayOld = { ...CLOSED, refusal: { ...CLOSED.refusal!, at: now - 24 * 60 * 60 - 1 } };
    expect((await ask(stateFor(async () => dayOld, [CLOSED.id]), {})).text).toContain('No pending commitments');
    const bound = { ...CLOSED, refusal: { code: 'BOUND_EXCEEDED', message: 'Over the limit.', at: now } };
    expect((await ask(stateFor(async () => bound, [CLOSED.id]), {})).text).toContain('No pending commitments');
  });

  it('an approval from someone who left (closed after approval): the owner-approved next step, not "a higher limit"', async () => {
    const left = { ...CLOSED, refusal: { code: 'APPROVAL_REQUIRED', message: 'An approval on this action came from someone who is no longer in the team, so it no longer counts. Nothing ran.', at: now } };
    const { text } = await ask(stateFor(async () => left), { proposal_id: CLOSED.id });
    expect(text).toBe(`Proposal ${CLOSED.id} is CLOSED and will never run. The Authority Server's reason: ${left.refusal.message} Tell the person that an approver left the team; they decide who approves it now.`);
    expect(text).not.toMatch(/higher limit/);
  });

  it('the listing tells an approved request closed because its approval came from someone who left, too', async () => {
    const left = { ...CLOSED, refusal: { code: 'APPROVAL_REQUIRED', message: 'An approval on this action came from someone who is no longer in the team, so it no longer counts. Nothing ran.', at: now } };
    const { text } = await ask(stateFor(async () => left, [CLOSED.id]), {});
    expect(text).toContain('Tell the person that an approver left the team; they decide who approves it now.');
    expect(text).not.toContain('No pending commitments');
  });

  it('any other refusal of an approved request keeps today\'s answer', async () => {
    const bound = { ...CLOSED, refusal: { code: 'CUMULATIVE_LIMIT_EXCEEDED', message: 'Daily total reached.', at: now } };
    const { text } = await ask(stateFor(async () => bound), { proposal_id: CLOSED.id });
    expect(text).toBe(`Proposal ${CLOSED.id} was approved, but the Authority Server refused its ticket — Daily total reached. Nothing ran. Do not retry the same values; ask the person (e.g. for a higher limit).`);
  });
});
