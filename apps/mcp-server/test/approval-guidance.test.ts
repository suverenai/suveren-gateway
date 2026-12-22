/**
 * Colleague approval, as the AI is told it (lib/approval-guidance.ts): the rule of the team for an area as FACTS and, when it cannot be
 * met yet, the ONE next step — never a text to recite, never an approver the AI names. The facts come from the control plane
 * (`/internal/mandate`, tested with the real ceremony in control-plane routes/__tests__/approval-facts.test.ts); here they are handed in.
 *
 * Generic: the labels, limits and names are the team's and the profile's own; none of the cases names a profile in the code under test.
 */
import { describe, it, expect, vi } from 'vitest';
import { approvalLine, approvalNotReadyText, approvalNextStep, type ApprovalFacts } from '../src/lib/approval-guidance';
import { connectorOverview, type GuideManifest, type OverviewInput } from '../src/lib/guidance';
import { refusalText, type MandateResult } from '../src/lib/cp-mandate';
import { checkPendingCommitmentsHandler } from '../src/tools/commitments';
import type { SharedState } from '../src/lib/shared-state';
import type { SPProposal } from '../src/lib/sp-client';

const READY: ApprovalFacts = {
  team: 'Sales Vienna', area: 'Payments',
  limits: [{ field: 'amount_max', label: 'Per payment', value: 500, unit: 'currency:EUR' }],
  approvals: 2,
  colleagues: [{ name: 'Ben', ready: true }, { name: 'Clara', ready: true }],
  ready: true,
};
const NO_DEVICE: ApprovalFacts = { ...READY, ready: false, colleagues: [{ name: 'Ben', ready: true }, { ready: false, why: 'no_device' }] };
const NOT_LISTED: ApprovalFacts = { ...READY, ready: false, colleagues: [{ ready: false, why: 'not_listed' }, { ready: false, why: 'not_listed' }] };
const TOO_FEW: ApprovalFacts = { ...READY, ready: false, colleagues: [{ name: 'Ben', ready: true }] };

describe('the rule, as facts (list-authorizations for an area)', () => {
  it('ready: the limit, how many, who — and that the AI never names or promises an approver', () => {
    const t = approvalLine(READY);
    expect(t).toContain('in "Sales Vienna", an action above Per payment 500 EUR waits for 2 colleagues to approve (Ben and Clara)');
    expect(t).toContain('All of them can approve now');
    expect(t).toContain('never name or promise an approver');
    expect(t).not.toMatch(/cannot be given/);
  });

  it('a colleague who is not ready: what is missing, NO mandate for the area until then (not "propose up to the limit"), exactly ONE next step', () => {
    const t = approvalLine(NO_DEVICE);
    expect(t).toContain('cannot be given yet: a colleague has not set up device keys yet');
    expect(t).toContain('No mandate for Payments can be given in this team until then, so do not propose one.');
    expect(t).not.toMatch(/propose up to/);
    expect(t.match(/next step:/g)).toHaveLength(1);
    expect(t).toContain('a colleague sets up device keys on a computer or the phone.');
  });

  it('too few colleagues (all ready): propose up to the limit, and the one step is the admin\'s', () => {
    const t = approvalLine(TOO_FEW);
    expect(t).toContain('Do not propose a limit above Per payment 500 EUR for Payments; propose up to it');
    expect(t).not.toMatch(/No mandate for/);
  });

  it('the one next step follows what the person can act on first: a colleague\'s device, then the admin\'s list, then the admin\'s settings', () => {
    expect(approvalNextStep(NO_DEVICE)).toBe('a colleague sets up device keys on a computer or the phone.');
    expect(approvalNextStep(NOT_LISTED)).toBe('A team admin puts 2 colleagues on the team\'s member list.');
    expect(approvalNextStep(TOO_FEW)).toBe('A team admin adds another approver, or lowers the number of approvals, under **Team → Manage this team in your Authority Server**.');
    const both: ApprovalFacts = { ...READY, ready: false, colleagues: [{ ready: false, why: 'not_listed' }, { ready: false, why: 'no_device' }] };
    expect(approvalNextStep(both)).toMatch(/^a colleague sets up device keys/);
  });

  it('colleagues with a verified name are named; those without are counted ("Ben and 1 other colleague")', () => {
    const f: ApprovalFacts = { ...READY, ready: true, colleagues: [{ name: 'Ben', ready: true }, { ready: true }] };
    expect(approvalLine(f)).toContain('(Ben and 1 other colleague)');
  });

  it('a team that names approvers but no limit: a colleague not ready blocks the area; no limit is mentioned', () => {
    const f: ApprovalFacts = { ...NOT_LISTED, limits: [], approvals: 1 };
    const t = approvalLine(f);
    expect(t).toContain('in "Sales Vienna", the team names approvers (2 colleagues), but that cannot be given yet: 2 colleagues are not on the team\'s member list.');
    expect(t).toContain('No mandate for Payments can be given in this team until then');
    expect(approvalNotReadyText(f)).toContain('the team names approvers, and no mandate for Payments can be given there until that works.');
  });

  it('too few colleagues for the count says so in numbers', () => {
    expect(approvalLine(TOO_FEW)).toContain('the team names 1 colleague to approve but needs 2');
  });

  it('says it plainly when nobody is named, and never invents a name', () => {
    const t = approvalLine({ ...READY, ready: false, colleagues: [], approvals: 1 });
    expect(t).toContain('waits for 1 colleague to approve (nobody is named yet)');
  });

  it('values by their unit: percent, minutes, a plain count', () => {
    const f = (unit: string | undefined): ApprovalFacts => ({ ...READY, limits: [{ field: 'x', label: 'Level', value: 20, ...(unit ? { unit } : {}) }] });
    expect(approvalLine(f('percent'))).toContain('Level 20 %');
    expect(approvalLine(f('minutes'))).toContain('Level 20 min');
    expect(approvalLine(f('count'))).toContain('Level 20 waits');
    expect(approvalLine(f(undefined))).toContain('Level 20 waits');
  });
});

describe('the refusal of a proposal that could not be given', () => {
  it('a limit above what one person may give alone: names the limit, offers the way up to the cap, one next step', () => {
    const t = approvalNotReadyText(TOO_FEW, ['Per payment']);
    expect(t).toContain('Not proposed: The limit you proposed for Per payment is above Per payment 500 EUR, and above that a colleague has to approve.');
    expect(t).toContain('You may propose a limit up to Per payment 500 EUR instead.');
    expect(t).toContain('Tell the person the one next step: A team admin adds another approver');
    expect(t.match(/one next step/g)).toHaveLength(1);
  });

  it('a colleague who is not ready blocks every mandate of the area, whatever the limits', () => {
    const t = approvalNotReadyText(NOT_LISTED);
    expect(t).toContain('no mandate for Payments can be given there until that works');
    expect(t).toContain('2 colleagues are not on the team\'s member list');
    expect(t).not.toContain('You may propose a limit up to');
  });

  it('only the approval code gets these words; any other refusal keeps the control plane\'s own sentence', () => {
    const base: MandateResult = { ok: false, message: 'plain sentence', code: 'not_a_grantor' };
    expect(refusalText(base)).toBe('plain sentence');
    expect(refusalText({ ...base, code: 'approval_not_ready' })).toBe('plain sentence');   // no facts: the sentence
    expect(refusalText({ ...base, code: 'approval_not_ready', approval: NO_DEVICE })).toContain('a colleague has not set up device keys yet');
  });

  it('carries no signature, key, DID or identity code', () => {
    for (const t of [approvalLine(NOT_LISTED), approvalNotReadyText(NOT_LISTED), approvalNotReadyText(TOO_FEW, ['Per payment'])]) {
      expect(t).not.toMatch(/did:|sha256|identity code|@/);
    }
  });
});

describe('where it appears: under the area\'s mandate line, only for an area asked for by name', () => {
  const PAY: GuideManifest = { id: 'pay', name: 'Pay', profile: 'charge', toolGating: { overrides: {} } };
  const base = (over: Partial<OverviewInput> = {}): OverviewInput => ({
    manifests: [PAY], auths: [], areaName: () => 'Payments',
    setup: { card: 'Setup', held: [], fields: { profile: 'allowed_profiles', mode: 'allowed_modes' } },
    toolName: (c, t) => `${c}__${t}`, facts: () => ({ running: true, hasCredentials: true }), detail: true, ...over,
  });

  it('a held mandate and a missing one both show the rule', () => {
    const approval = new Map([['charge', READY]]);
    const held = connectorOverview(base({ approval, auths: [{ profileId: 'charge@0.6', complete: true }] }));
    expect(held).toMatch(/mandate for Payments: yes\n\s+team approval: in "Sales Vienna"/);
    const none = connectorOverview(base({ approval }));
    expect(none).toMatch(/mandate for Payments: none\..*\n\s+team approval: in "Sales Vienna"/);
  });

  it('without facts the answer is exactly what it was', () => {
    const t = connectorOverview(base());
    expect(t).not.toContain('team approval');
  });
});

describe('a proposal waiting for several colleagues (check-pending-commitments)', () => {
  const PENDING: SPProposal = {
    id: 'b0ce75dbdcdb', authorizationId: 'authz_1', profileId: 'charge@0.6', path: 'charge@0.6', pendingDomains: [], committedBy: {}, rejectedBy: null,
    tool: 'pay__create_link', toolArgs: {}, executionContext: {}, status: 'pending', executionResult: null, createdAt: 0, expiresAt: 0,
    pendingApprovers: ['u_b', 'u_c', 'u_d'], approvedBy: { u_b: { receiptId: 'r', at: 1 } },
  } as SPProposal;
  const blob = (n: number) => Buffer.from(JSON.stringify({ payload: { mandate_id: 'mandate-1', version: '0.8', mandate_owners: [{ did: 'did:key:z6MkOwner' }], commitment_mode: 'review_above_cap', above_cap_approvals: n, above_cap_approvers: ['did:key:z6MkB'] }, signature: 's' })).toString('base64url');
  const ask = async (n: number | undefined) => {
    const state = {
      spClient: { isUnlocked: () => true, getProposalById: vi.fn().mockResolvedValue(PENDING), getCommittedProposals: vi.fn().mockResolvedValue([]) },
      cache: n === undefined ? undefined : { getAllAuthorizations: () => [{ authorizationId: 'authz_1', attestations: [{ blob: blob(n) }] }] },
    } as unknown as SharedState;
    const res = await checkPendingCommitmentsHandler(state)({ proposal_id: 'b0ce75dbdcdb' });
    return (res.content[0] as { text: string }).text;
  };

  it('two needed: says how many are needed, how many so far and how many more — not a list that reads as "all of them"', async () => {
    const t = await ask(2);
    expect(t).toContain('Needs 2 different colleagues to approve; 1 so far, 1 more from any of: [u_c, u_d] (the person who asked never counts)');
    expect(t).not.toContain('Still waiting on');
    expect(t).toMatch(/do not re-submit/i);
  });

  it('one needed, or the mandate not known here: the answer is what it was', async () => {
    for (const n of [1, undefined]) {
      const t = await ask(n);
      expect(t).toContain('Still waiting on: [u_c, u_d]');
      expect(t).not.toContain('Needs ');
    }
  });
});
