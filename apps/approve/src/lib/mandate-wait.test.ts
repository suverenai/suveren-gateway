import { describe, it, expect } from 'vitest';
import { visibleProposals, FAST_REFRESH_MS, GIVEN_HOLD_MS, PREPARE_WAIT_MS, awaitingGive, giveWaitOf, givenProposalId, isOwnMandateProposal, linkGives, setBadge, settleGivenHere } from './mandate-wait';

const T0 = 1_000_000; // seconds, the server's createdAt
const mk = (id: string, tool: string, over: Record<string, unknown> = {}) => ({ id, tool, status: 'pending', createdAt: T0, pendingDomains: ['owner'], ...over });
const create = mk('prop_create1', 'setup__create_mandate');
const change = mk('prop_change1', 'setup__change_mandate');
const mail = mk('prop_mail0001', 'email__send_message');
const none = new Set<string>();
const at = (sec: number) => (T0 + sec) * 1000;

describe('one card per AI mandate: waiting for the computer\'s prepared give', () => {
  it('is "preparing" for the first minute after the SERVER created it, then "late" (a restart or tab switch does not restart the minute)', () => {
    expect(giveWaitOf(create, { giveProposalIds: none, userId: 'u1', nowMs: at(0) })).toBe('preparing');
    expect(giveWaitOf(create, { giveProposalIds: none, userId: 'u1', nowMs: at(59) })).toBe('preparing');
    expect(giveWaitOf(create, { giveProposalIds: none, userId: 'u1', nowMs: at(60) })).toBe('late');
    expect(giveWaitOf(create, { giveProposalIds: none, userId: 'u1', nowMs: at(600) })).toBe('late');
    expect(giveWaitOf(change, { giveProposalIds: none, userId: 'u1', nowMs: at(1) })).toBe('preparing');
    expect(giveWaitOf(mail, { giveProposalIds: none, userId: 'u1', nowMs: at(1) })).toBeNull();
    expect(PREPARE_WAIT_MS).toBe(60_000);
  });

  it('matches the give by the proposal id it names, never by text', () => {
    expect(giveWaitOf(create, { giveProposalIds: new Set([create.id]), userId: 'u1', nowMs: at(1) })).toBeNull();
    expect(giveWaitOf(create, { giveProposalIds: new Set(['prop_other001']), userId: 'u1', nowMs: at(1) })).toBe('preparing');
  });

  it('reads fast (every 2 s) only while a mandate proposal is within its minute and has no give or given-here mark', () => {
    const o = { giveProposalIds: none, userId: 'u1', nowMs: at(10) };
    expect(FAST_REFRESH_MS).toBe(2000);
    expect(awaitingGive([create], o)).toBe(true);
    expect(awaitingGive([create], { ...o, userId: 'u1', nowMs: at(60) })).toBe(false);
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

describe('F4/F7: who waits for a give', () => {
  const base = { giveProposalIds: none, userId: 'u1' };
  it('F4: a createdAt that is not a number counts as late; a clock that is off never keeps it "preparing" or the fast read going past a minute from first sight', () => {
    expect(giveWaitOf({ ...create, createdAt: undefined }, { ...base, nowMs: at(1) })).toBe('late');
    expect(giveWaitOf({ ...create, createdAt: 'x' as never }, { ...base, nowMs: at(1) })).toBe('late');
    // the server says it was created an hour from now (this phone's clock is behind): the minute is counted from first sight too
    const future = { ...create, createdAt: T0 + 3600 };
    expect(giveWaitOf(future, { ...base, nowMs: at(0), firstSeenMs: at(0) })).toBe('preparing');
    expect(giveWaitOf(future, { ...base, nowMs: at(61), firstSeenMs: at(0) })).toBe('late');
    expect(awaitingGive([future], { ...base, nowMs: at(61), firstSeen: new Map([[future.id, at(0)]]) })).toBe(false);
    expect(awaitingGive([future], { ...base, nowMs: at(30), firstSeen: new Map([[future.id, at(0)]]) })).toBe(true);
  });
  it('F7: only an own AI mandate proposal gets "getting ready" and the fast read; another person\'s does not', () => {
    const other = mk('prop_other0001', 'setup__create_mandate', { pendingDomains: ['u2'] });
    expect(giveWaitOf(other, { ...base, nowMs: at(1) })).toBeNull();
    expect(awaitingGive([other], { ...base, nowMs: at(1) })).toBe(false);
  });
});

describe('F5: what hides a proposal', () => {
  it('a given-here mark or a give hides only an own AI mandate proposal; any other proposal stays visible', () => {
    const own = mk('prop_own00001', 'setup__create_mandate');
    const out = visibleProposals([mail, own, create], { givenInPlace: new Set([create.id]), givenHere: new Map([[mail.id, 1], [own.id, 1]]), userId: 'u1' });
    expect(out.map((p) => p.id)).toEqual([mail.id]);
    // a give naming an ordinary request hides nothing either
    expect(visibleProposals([mail], { givenInPlace: new Set([mail.id]), givenHere: new Map(), userId: 'u1' }).map((p) => p.id)).toEqual([mail.id]);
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

describe('givenProposalId: a give\'s proposal id is not authenticated', () => {
  const own = { id: 'prop_own', tool: 'setup__create_mandate', pendingDomains: ['owner'] };
  const ordinary = { id: 'prop_mail', tool: 'email__send_message', pendingDomains: ['owner'] };
  const others = { id: 'prop_team', tool: 'setup__create_mandate', pendingDomains: ['another-user'] };
  const list = [own, ordinary, others];

  it('an own AI mandate proposal of the current list is the one id that may be recorded', () => {
    expect(givenProposalId(list, 'prop_own', 'user-1')).toBe('prop_own');
  });

  it('a forged id (not in the list), the id of another request or of someone else\'s proposal, and a list not read yet record nothing', () => {
    expect(givenProposalId(list, 'prop_forged', 'user-1')).toBeNull();
    expect(givenProposalId(list, 'prop_mail', 'user-1')).toBeNull();
    expect(givenProposalId(list, 'prop_team', 'user-1')).toBeNull();
    expect(givenProposalId(null, 'prop_own', 'user-1')).toBeNull();
    expect(givenProposalId(undefined, 'prop_own', 'user-1')).toBeNull();
    expect(givenProposalId(list, undefined, 'user-1')).toBeNull();
  });
});
