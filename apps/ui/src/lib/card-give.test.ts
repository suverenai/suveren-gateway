/**
 * The approval card gives an AI-proposed mandate with the one give driver (lib/use-give.ts) the give page uses. The request it builds
 * from the proposal must be exactly what the give page sends for the same values: then prepare, the grant members and the Touch ID
 * check are the same code over the same input.
 */
import { describe, it, expect, vi } from 'vitest';

const SALES = {
  id: 'github.com/humanagencyprotocol/hap-profiles/sales@0.3',
  boundsSchema: { keyOrder: ['value_max', 'read_access'], fields: { value_max: { type: 'number' }, read_access: { type: 'string' } } },
  scopeSchema: { keyOrder: ['currency'], fields: { currency: { type: 'string' } } },
};
vi.mock('./sp-client', () => ({
  spClient: {
    profileToGive: async (id: string) => { if (id !== 'sales') throw new Error('Update the gateway first.'); return { id: SALES.id }; },
    getProfile: async () => SALES,
  },
}));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({}) }));
vi.mock('../contexts/EventSourceContext', () => ({ useSSEEvent: () => {} }));

const { giveRequestFromProposal, giveProblemText, touchErrorText } = await import('./card-give');
const { mandatePrefillGate } = await import('@suveren/approval-card/lib/create-mandate-prefill');
const { carryBoundsForward, carryContextForward } = await import('@suveren/approval-card/lib/profile-upgrade');

const ARGS = { profile: 'sales', limits: { value_max: 1000, read_access: 'unlimited' }, scope: { currency: 'EUR' }, intent: 'Quotes wait two days.', mode: 'review', duration_hours: 24, title: 'Quotes' };

describe('giveRequestFromProposal: the card gives exactly what the give page would for the same values', () => {
  it('newest area version, limits and scope carried onto it, the proposal\'s intent, mode, duration and title, the active workspace', async () => {
    const r = await giveRequestFromProposal(ARGS, { groupId: 'g_personal', isPersonal: true });
    // What the give page sends after "Edit before signing" for the same proposal (same helpers, same order).
    const gate = mandatePrefillGate(ARGS as never);
    expect(r).toEqual({
      team: 'personal',
      profile: SALES.id,
      limits: carryBoundsForward(gate.bounds, SALES as never),
      scope: carryContextForward(gate.context, SALES as never),
      intent: 'Quotes wait two days.',
      mode: 'review',
      ttlSeconds: 24 * 3600,
      title: 'Quotes',
      discloseIdentity: true,
    });
  });

  it('a team workspace is named by its id; nothing is guessed when the area, the mode or the duration is missing', async () => {
    expect((await giveRequestFromProposal(ARGS, { groupId: 'g_team', isPersonal: false }))?.team).toBe('g_team');
    // no version to give it under: the reason is thrown, for the card to show (never a silent wait)
    await expect(giveRequestFromProposal({ ...ARGS, profile: 'nope' }, { groupId: 'g', isPersonal: true })).rejects.toThrow('Update the gateway first.');
    expect(await giveRequestFromProposal({ ...ARGS, mode: undefined }, { groupId: 'g', isPersonal: true })).toBeNull();
    expect(await giveRequestFromProposal({ ...ARGS, duration_hours: undefined }, { groupId: 'g', isPersonal: true })).toBeNull();
  });
});

it('the version is the gateway\'s own choice; the one written into the proposal only goes along to be compared with it', async () => {
  const sealed = 'github.com/humanagencyprotocol/hap-profiles/sales@0.2';
  expect(await giveRequestFromProposal({ ...ARGS, profile_id: sealed }, { groupId: 'g_team', isPersonal: false })).toMatchObject({ profile: SALES.id, sealedProfile: sealed });
  expect(await giveRequestFromProposal(ARGS, { groupId: 'g_team', isPersonal: false })).not.toHaveProperty('sealedProfile');
});

describe('giveProblemText: a give on the PHONE that did not go through stays on the card as a result with its reason (DEC-88)', () => {
  const base = { given: false, phone: { s: 'offered' } };
  it('a refusal from the phone, a stopped wait: each has its reason', () => {
    expect(giveProblemText({ ...base, phone: { s: 'refused', message: 'The answer from your phone does not match what is shown here. Nothing was given.' } }))
      .toBe('The answer from your phone does not match what is shown here. Nothing was given.');
    expect(giveProblemText({ ...base, phone: { s: 'stopped' } })).toMatch(/Stopped\. Nothing was given\./);
    expect(giveProblemText({ ...base, phone: { s: 'stopped', kept: true } })).toMatch(/Your phone still shows the request/);
  });
  it('none while it runs, or once it is given', () => {
    expect(giveProblemText({ ...base, phone: { s: 'waiting' } })).toBeNull();
    expect(giveProblemText({ ...base, given: true, phone: { s: 'refused', message: 'x' } })).toBeNull();
  });
});

describe('touchErrorText: a give on THIS computer that did not go through keeps its words right above its button (owner, 2026-12-30)', () => {
  const base = { given: false, onPhone: false, error: '', touch: 'offered', tried: true };
  it('a failed touch here is no longer a problem at the top of the card: its words go to the button', () => {
    expect(giveProblemText({ given: false, phone: { s: 'offered' } })).toBeNull();
    expect(touchErrorText({ ...base, error: 'Touch ID did not start. Nothing changed. Try again.' })).toBe('Touch ID did not start. Nothing changed. Try again.');
  });
  it('none while it runs, before anything was tried, on the phone, or once it is given', () => {
    expect(touchErrorText({ ...base, touch: 'touch', error: 'x' })).toBeUndefined();
    expect(touchErrorText({ ...base, tried: false, error: 'x' })).toBeUndefined();
    expect(touchErrorText({ ...base, onPhone: true, error: 'x' })).toBeUndefined();
    expect(touchErrorText({ ...base, given: true, error: 'x' })).toBeUndefined();
  });
});
