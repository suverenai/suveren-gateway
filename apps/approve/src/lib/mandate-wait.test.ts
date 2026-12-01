import { describe, it, expect } from 'vitest';
import { FAST_REFRESH_MS, GIVEN_HOLD_MS, PREPARE_WAIT_MS, awaitingGive, giveWaitOf, noteFirstSeen, setBadge, settleGivenHere } from './mandate-wait';

const create = { id: 'prop_create1', tool: 'setup__create_mandate', status: 'pending' };
const change = { id: 'prop_change1', tool: 'setup__change_mandate', status: 'pending' };
const mail = { id: 'prop_mail0001', tool: 'email__send_message', status: 'pending' };
const none = new Set<string>();

describe('one card per AI mandate: waiting for the computer\'s prepared give', () => {
  it('is "preparing" for the first minute, then "late"; only mandate proposals wait for a give', () => {
    const firstSeen = new Map([[create.id, 1000]]);
    expect(giveWaitOf(create, { giveProposalIds: none, firstSeen, nowMs: 1000 })).toBe('preparing');
    expect(giveWaitOf(create, { giveProposalIds: none, firstSeen, nowMs: 1000 + PREPARE_WAIT_MS - 1 })).toBe('preparing');
    expect(giveWaitOf(create, { giveProposalIds: none, firstSeen, nowMs: 1000 + PREPARE_WAIT_MS })).toBe('late');
    expect(giveWaitOf(change, { giveProposalIds: none, firstSeen: new Map(), nowMs: 5 })).toBe('preparing');
    expect(giveWaitOf(mail, { giveProposalIds: none, firstSeen, nowMs: 1000 })).toBeNull();
  });

  it('matches the give by the proposal id it names, never by text: a give for another proposal changes nothing', () => {
    const firstSeen = new Map([[create.id, 0]]);
    expect(giveWaitOf(create, { giveProposalIds: new Set([create.id]), firstSeen, nowMs: 1 })).toBeNull();
    expect(giveWaitOf(create, { giveProposalIds: new Set(['prop_other001']), firstSeen, nowMs: 1 })).toBe('preparing');
  });

  it('reads fast only while a mandate proposal is within its minute and has no give or given-here mark', () => {
    const firstSeen = new Map([[create.id, 0]]);
    const o = { giveProposalIds: none, firstSeen, nowMs: 10 };
    expect(FAST_REFRESH_MS).toBe(1000);
    expect(awaitingGive([create], o)).toBe(true);
    expect(awaitingGive([create], { ...o, nowMs: PREPARE_WAIT_MS })).toBe(false);
    expect(awaitingGive([create], { ...o, giveProposalIds: new Set([create.id]) })).toBe(false);
    expect(awaitingGive([create], { ...o, givenHere: new Map([[create.id, 5]]) })).toBe(false);
    expect(awaitingGive([mail], o)).toBe(false);
    expect(awaitingGive([], o)).toBe(false);
  });

  it('remembers when a mandate proposal was first seen and forgets the ones no longer listed', () => {
    const a = noteFirstSeen(new Map(), [create, mail], 100);
    expect([...a]).toEqual([[create.id, 100]]);
    const b = noteFirstSeen(a, [create, change], 900);
    expect(b.get(create.id)).toBe(100);
    expect(b.get(change.id)).toBe(900);
    expect(noteFirstSeen(b, [change], 1000).has(create.id)).toBe(false);
  });

  it('a mandate given here stays out of the list until the server stops listing it, or ten minutes', () => {
    const given = new Map([[create.id, 1000], [change.id, 1000]]);
    const still = settleGivenHere(given, new Set([create.id]), 2000);
    expect([...still.keys()]).toEqual([create.id]);
    expect(settleGivenHere(still, new Set([create.id]), 1000 + GIVEN_HOLD_MS).size).toBe(0);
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
