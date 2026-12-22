/**
 * setup__create_mandate and setup__change_mandate, when the control plane's dry run says approval cannot be met
 * (`approval_not_ready`, see control-plane routes/__tests__/approval-facts.test.ts for that side with the real ceremony):
 * the AI is refused BEFORE a proposal exists, with the facts and the one next step — so the person is never asked to approve a
 * mandate that cannot be given. The control plane is a stand-in here (its answer), the tools and the wording are the real ones.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { BuiltinDeps } from '../src/lib/builtins/index';
import { loadProfiles } from '../src/lib/profile-loader';

const cp = vi.hoisted(() => ({ answer: vi.fn() }));
vi.mock('../src/lib/cp-mandate', async (orig) => ({ ...(await orig<typeof import('../src/lib/cp-mandate')>()), controlPlaneMandate: cp.answer }));
vi.mock('../src/lib/mandate-change', async (orig) => ({
  ...(await orig<typeof import('../src/lib/mandate-change')>()),
  readSignedMandate: () => ({ short: 'sales', old: { authorizationId: 'authz_1', profileId: 'sales@0.4' }, authorization: {} }),
  verifySignedCopy: async () => undefined,
}));

import { setupBuiltin } from '../src/lib/builtins/setup';

loadProfiles();
const FACTS = {
  team: 'Sales Vienna', area: 'Sales', approvals: 2, ready: false,
  limits: [{ field: 'value_max', label: 'Value per quote', value: 500, unit: 'currency:EUR' }],
  colleagues: [{ name: 'Ben', ready: true }, { name: 'Clara', ready: false, why: 'not_listed' }],
};
const REFUSED = { ok: false, code: 'approval_not_ready', message: 'plain', approval: FACTS };
const tools = () => setupBuiltin({ state: { denialLog: { record: () => undefined } } } as unknown as BuiltinDeps).tools;
const ARGS = { profile: 'sales', limits: { value_max: 900 }, intent: 'Why.', mode: 'review' };

beforeEach(() => cp.answer.mockReset());

describe('create_mandate', () => {
  it('is refused with the facts and one next step; nothing else changes', async () => {
    cp.answer.mockResolvedValue(REFUSED);
    const t = await tools().find(x => x.name === 'create_mandate')!.validate!(ARGS as never);
    expect(t).toContain('Not proposed:');
    expect(t).toContain('Clara is not on the team\'s member list');
    expect(t).toContain('Tell the person the one next step: A team admin puts Clara on the team\'s member list.');
  });

  it('another refusal keeps the control plane\'s sentence; an answer that is fine is not refused', async () => {
    cp.answer.mockResolvedValue({ ok: false, code: 'not_a_grantor', message: 'Only approvers can give this.' });
    expect(await tools().find(x => x.name === 'create_mandate')!.validate!(ARGS as never)).toBe('Only approvers can give this.');
    cp.answer.mockResolvedValue({ ok: true });
    expect(await tools().find(x => x.name === 'create_mandate')!.validate!(ARGS as never)).toBeUndefined();
  });
});

describe('change_mandate', () => {
  it('is refused the same way, before the proposal', async () => {
    cp.answer.mockResolvedValue({ ...REFUSED, exceeds: ['Value per quote'] });
    const r = await tools().find(x => x.name === 'change_mandate')!.prepare!({ mandate_id: 'authz_1', limits: { value_max: 900 } } as never) as { refusal?: string; code?: string };
    expect(r.code).toBe('approval_not_ready');
    expect(r.refusal).toContain('The limit you proposed for Value per quote is above Value per quote 500 EUR');
    expect(r.refusal).toContain('You may propose a limit up to Value per quote 500 EUR instead.');
  });
});
