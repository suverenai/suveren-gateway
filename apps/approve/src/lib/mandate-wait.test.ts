import { describe, it, expect } from 'vitest';
import { FAST_REFRESH_MS, GIVEN_HOLD_MS, PREPARE_WAIT_MS, awaitingGive, giveWaitOf, isOwnMandateProposal, linkGives, setBadge, settleGivenHere } from './mandate-wait';

const T0 = 1_000_000; // seconds, the server's createdAt
const mk = (id: string, tool: string, over: Record<string, unknown> = {}) => ({ id, tool, status: 'pending', createdAt: T0, pendingDomains: ['owner'], ...over });
const create = mk('prop_create1', 'setup__create_mandate');
const change = mk('prop_change1', 'setup__change_mandate');
const mail = mk('prop_mail0001', 'email__send_message');
const none = new Set<string>();
const at = (sec: number) => (T0 + sec) * 1000;

describe('one card per AI mandate: waiting for the computer\'s prepared give', () => {
  it('is "preparing" for the first minute after the SERVER created it, then "late" (a restart or tab switch does not restart the minute)', () => {
    expect(giveWaitOf(create, { giveProposalIds: none, nowMs: at(0) })).toBe('preparing');
    expect(giveWaitOf(create, { giveProposalIds: none, nowMs: at(59) })).toBe('preparing');
    expect(giveWaitOf(create, { giveProposalIds: none, nowMs: at(60) })).toBe('late');
    expect(giveWaitOf(create, { giveProposalIds: none, nowMs: at(600) })).toBe('late');
    expect(giveWaitOf(change, { giveProposalIds: none, nowMs: at(1) })).toBe('preparing');
    expect(giveWaitOf(mail, { giveProposalIds: none, nowMs: at(1) })).toBeNull();
    expect(PREPARE_WAIT_MS).toBe(60_000);
  });

  it('matches the give by the proposal id it names, never by text', () => {
    expect(giveWaitOf(create, { giveProposalIds: new Set([create.id]), nowMs: at(1) })).toBeNull();
    expect(giveWaitOf(create, { giveProposalIds: new Set(['prop_other001']), nowMs: at(1) })).toBe('preparing');
  });

  it('reads fast (every 2 s) only while a mandate proposal is within its minute and has no give or given-here mark', () => {
    const o = { giveProposalIds: none, nowMs: at(10) };
    expect(FAST_REFRESH_MS).toBe(2000);
    expect(awaitingGive([create], o)).toBe(true);
    expect(awaitingGive([create], { ...o, nowMs: at(60) })).toBe(false);
    expect(awaitingGive([create], { ...o, giveProposalIds: new Set([create.id]) })).toBe(false);
    expect(awaitingGive([create], { ...o, givenHere: new Map([[create.id, 5]]) })).toBe(false);
    expect(awaitingGive([mail], o)).toBe(false);
  });

  it('a mandate given here stays out of the list until the server stops listing it, or ten minutes', () => {
    const given = new Map([[create.id, 1000], [change.id, 1000]]);
    const still = settleGivenHere(given, new Set([create.id]), 2000);
    expect([...still.keys()]).toEqual([create.id]);
    expect(settleGivenHere(still, new Set([create.id]), 1000 + GIVEN_HOLD_MS).size).toBe(0);
  });
});

describe('a give\'s proposal id is not authenticated', () => {
  it('only an own AI mandate proposal can be linked: another tool, or another person\'s domain, never', () => {
    expect(isOwnMandateProposal(create, 'u1')).toBe(true);
    expect(isOwnMandateProposal(mk('p', 'setup__create_mandate', { pendingDomains: ['u1'] }), 'u1')).toBe(true);
    expect(isOwnMandateProposal(mk('p', 'setup__create_mandate', { pendingDomains: ['u2'] }), 'u1')).toBe(false);
    expect(isOwnMandateProposal(mk('p', 'setup__create_mandate', { pendingDomains: [] }), 'u1')).toBe(false);
    expect(isOwnMandateProposal(mail, 'u1')).toBe(false);
  });

  it('a give naming an email proposal shows as a plain give and never hides or closes that proposal; a give for an own mandate proposal links', () => {
    const gives = [{ key: 'give:a:1', proposalId: mail.id }, { key: 'give:b:1', proposalId: create.id }, { key: 'give:c:1' }, { key: 'give:d:1', proposalId: 'prop_gone0001' }];
    const out = linkGives(gives, [mail, create], 'u1');
    expect(out.map((g) => [g.key, g.proposalId])).toEqual([['give:a:1', undefined], ['give:b:1', create.id], ['give:c:1', undefined]]);
    // proposals not read yet: untouched
    expect(linkGives(gives, null, 'u1')).toHaveLength(4);
  });
});

describe('the app icon badge', () => {
  it('sets the number, clears at zero, and ignores a browser without the Badging API or one that refuses', async () => {
    const calls: unknown[][] = [];
    const nav = { setAppBadge: async (n?: number) => { calls.push(['set', n]); }, clearAppBadge: async () => { calls.push(['clear']); } };
    setBadge(3, nav);
    setBadge(0, nav);
    expect(calls).toEqual([['set', 3], ['clear']]);
    expect(() => setBadge(2, {})).not.toThrow();
    expect(() => setBadge(2, undefined)).not.toThrow();
    const refusing = { setAppBadge: () => Promise.reject(new Error('no')), clearAppBadge: () => { throw new Error('no'); } };
    expect(() => { setBadge(2, refusing); setBadge(0, refusing); }).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
  });
});
