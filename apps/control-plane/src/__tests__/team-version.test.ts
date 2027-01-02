/**
 * In a team a mandate goes under the newest version the server lists, this gateway ships AND the team enabled. An older enabled version
 * stands in only while the newer ones add permission and nothing else (lib/only-adds.ts). The Authority Server is a recording stand-in;
 * the real one, before and after its "the admin confirms a version that allows more", is in suveren-e2e.
 */
import { describe, expect, it, vi } from 'vitest';
import { computeProfileHash } from '@hap/core';
import { asCardSends, checkMandateRight, createMandate, planMandate, planMandateChange, renewMandate, renewOnPhone, teamAreaVersions, type CeremonyDeps, type MandateRequest, type SignedMandate } from '../lib/mandate-ceremony';

const USER = { id: 'u_anna', did: 'did:key:anna' };
const garden = (v: string, max = 86400, over: Record<string, unknown> = {}) => ({
  id: `example.com/acme/garden@${v}`, name: 'Garden', version: v, description: '',
  boundsSchema: { keyOrder: ['profile', 'daily_max'], fields: { profile: { type: 'string', required: true }, daily_max: { type: 'number', required: true, default: 2, boundType: { kind: 'cumulative_count', of: 'count', window: 'daily' }, enforcedBy: 'as' } } },
  scopeSchema: { keyOrder: [], fields: {} }, executionContextSchema: { fields: {} }, requiredGates: ['intent'], ttl: { default: 3600, max }, ...over,
});
type Garden = ReturnType<typeof garden>;
const V1 = garden('0.1'), V2 = garden('0.2'), V3 = garden('0.3', 31536000), V4 = garden('0.4', 31536000 * 2);
/** 0.3 as it would be if it also closed a hole: a mandate must name a place from then on. */
const V3_TIGHTER = garden('0.3', 31536000, { scopeSchema: { keyOrder: [], fields: {}, atLeastOne: [{ fields: ['place'], requiredFor: ['water'] }] } });
type Settings = { grantors: string[] | 'all'; inheritedFrom?: string } | 'unreadable' | { answer: unknown };

function world(o: { listed: Garden[]; shipped?: Garden[]; settings: Record<string, Settings>; groups?: 'down' | { status: number; body: unknown } }) {
  const requested: Array<Record<string, unknown>> = [];
  const as: CeremonyDeps['as'] = async (method, path, body) => {
    if (path === '/api/groups' && o.groups) { if (o.groups === 'down') throw new Error('ECONNRESET'); return o.groups; }
    if (path === '/api/groups') return { status: 200, body: { groups: [{ id: 'g_me', name: 'Anna', isPersonal: true }, { id: 'g_team', name: 'Sales Vienna', isPersonal: false }] } };
    if (path === '/api/mandates/mine?status=active') return { status: 200, body: { mandates: [{ authorization_id: 'authz_old' }] } };
    if (path === '/api/profiles') return { status: 200, body: { profiles: o.listed } };
    if (path.startsWith('/api/profiles/')) { const p = o.listed.find(x => x.id === decodeURIComponent(path.slice(14))); return p ? { status: 200, body: p } : { status: 404, body: {} }; }
    const cfg = /\/profile-config\/([^/]+)$/.exec(path);
    if (cfg) {
      const s = o.settings[decodeURIComponent(cfg[1]).split('@')[1]];
      if (s === 'unreadable') return { status: 500, body: { error: 'Internal server error' } };
      if (s && 'answer' in s) return { status: 200, body: s.answer };
      return s ? { status: 200, body: { config: { approvers: [], grantors: s.grantors }, inheritedFrom: s.inheritedFrom ?? null } } : { status: 404, body: { error: 'No config set for this profile' } };
    }
    if (method === 'POST' && path === '/api/as/mandate') { requested.push(body as Record<string, unknown>); return { status: 201, body: {} }; }
    return { status: 200, body: {} };
  };
  const deps: CeremonyDeps = {
    as, user: USER, encrypt: vi.fn(), deliverGateContent: vi.fn(async () => {}), newAuthorizationId: () => 'authz_new',
    shippedProfiles: async () => (o.shipped ?? o.listed).map(p => ({ id: p.id, hash: computeProfileHash(p as never) })),
  };
  return { deps, requested };
}
const REQ: MandateRequest = { team: 'Sales Vienna', profile: 'garden', limits: { daily_max: 3 }, intent: 'Water.', mode: 'review', durationHours: 1 };
const held = (p: Garden, groupId = 'g_team'): SignedMandate => ({ authorizationId: 'authz_old', profileId: p.id, groupId, ownerDid: USER.did, bounds: { daily_max: 3 }, context: {}, intent: 'Water.', mode: 'review', expiresAt: Math.floor(Date.now() / 1000) + 3600 });
const ALL = { grantors: 'all' as const };
const NOT_ENABLED = (v: string) => ({ code: 'profile_not_enabled', message: expect.stringContaining(`Garden ${v} is not enabled in "Sales Vienna". Ask an admin`) });

describe('a new mandate in a team', () => {
  it('the newer version waits for the admin: the enabled one is used, with ITS longest duration, and the wait is named', async () => {
    const w = world({ listed: [V2, V3], settings: { '0.2': ALL } });
    await createMandate(REQ, w.deps);
    expect(w.requested.map(r => r.profile_id)).toEqual([V2.id]);
    await expect(planMandate({ ...REQ, durationHours: 48 }, w.deps)).rejects.toMatchObject({ code: 'duration_too_long' });
    expect(await checkMandateRight(REQ, w.deps)).toMatchObject({ profileId: V2.id, waits: { version: '0.3', text: 'Garden 0.3 is available. An admin of "Sales Vienna" has to enable it first.' } });
    expect((await asCardSends(REQ, w.deps)).profile).toBe(V2.id); // what the card shows and the phone is offered
  });
  it('the admin enabled it, or the server carried the settings over: the newest, nothing waits', async () => {
    for (const s of [ALL, { ...ALL, inheritedFrom: V2.id }]) {
      const r = await checkMandateRight(REQ, world({ listed: [V2, V3], settings: { '0.2': ALL, '0.3': s } }).deps);
      expect(r.profileId).toBe(V3.id);
      expect(r.waits).toBeUndefined();
    }
  });
  it('the newer version restricts something: no older one stands in', async () => {
    const w = world({ listed: [V2, V3_TIGHTER], settings: { '0.2': ALL } });
    await expect(createMandate(REQ, w.deps)).rejects.toMatchObject({ ...NOT_ENABLED('0.3'), detail: { version: '0.3', enabledVersion: '0.2' } });
    expect(w.requested).toEqual([]);
  });
  it('every newer version counts, not only the newest: one in between restricts, the newest takes it back', async () => {
    const w = world({ listed: [V2, V3_TIGHTER, V4], settings: { '0.2': ALL } });
    await expect(createMandate(REQ, w.deps)).rejects.toMatchObject(NOT_ENABLED('0.4'));
  });
  it('the newest enabled one, never one before it', async () => {
    expect((await planMandate(REQ, world({ listed: [V1, V2, V3], settings: { '0.1': ALL, '0.2': ALL } }).deps)).profile.id).toBe(V2.id);
  });
  it('settings that let nobody give end the search: for the newest, and for an older one', async () => {
    await expect(planMandate(REQ, world({ listed: [V2, V3], settings: { '0.2': ALL, '0.3': { grantors: [] } } }).deps)).rejects.toMatchObject(NOT_ENABLED('0.3'));
    await expect(planMandate(REQ, world({ listed: [V1, V2, V3], settings: { '0.1': ALL, '0.2': { grantors: [] } } }).deps)).rejects.toMatchObject(NOT_ENABLED('0.3'));
  });
  it('the team saved settings for a version this gateway does not ship: update the gateway, although an older one is enabled', async () => {
    const w = world({ listed: [V2, V3], shipped: [V2], settings: { '0.2': ALL, '0.3': ALL } });
    await expect(planMandate(REQ, w.deps)).rejects.toMatchObject({ code: 'gateway_outdated' });
    // only carried over by the server: nobody decided anything about it, the shipped one stays usable
    expect((await planMandate(REQ, world({ listed: [V2, V3], shipped: [V2], settings: { '0.2': ALL, '0.3': { ...ALL, inheritedFrom: V2.id } } }).deps)).profile.id).toBe(V2.id);
  });
  it('the settings cannot be read, for the newest or on the way down: refused, no guess', async () => {
    for (const settings of [{ '0.2': ALL, '0.3': 'unreadable' }, { '0.1': ALL, '0.2': 'unreadable' }] as Array<Record<string, Settings>>) {
      const w = world({ listed: [V1, V2, V3], settings });
      await expect(createMandate(REQ, w.deps)).rejects.toMatchObject({ code: 'team_settings_unreadable' });
      expect(w.requested).toEqual([]);
    }
  });
  it('a version the page shows and that is no longer the team\'s is refused, never switched', async () => {
    const w = world({ listed: [V2, V3], settings: { '0.2': ALL, '0.3': ALL } });
    await expect(createMandate({ ...REQ, profile: V2.id }, w.deps)).rejects.toMatchObject({ code: 'version_changed' });
    await expect(createMandate({ ...REQ, profile: V3.id }, world({ listed: [V2, V3], settings: { '0.2': ALL } }).deps)).rejects.toMatchObject({ code: 'version_changed' });
    expect(w.requested).toEqual([]);
    await createMandate({ ...REQ, profile: V3.id }, w.deps);
    expect(w.requested.map(r => r.profile_id)).toEqual([V3.id]);
  });
});

describe('an extension or a change in a team', () => {
  it('stays on its own version while the newer one waits, up to that version\'s longest duration', async () => {
    const w = world({ listed: [V2, V3], settings: { '0.2': ALL } });
    const { plan, diff } = await planMandateChange({ old: held(V2), changes: { durationHours: 24 } }, w.deps);
    expect(plan.profile.id).toBe(V2.id);
    expect(diff.versionMove).toBeUndefined();
    await expect(planMandateChange({ old: held(V2), changes: { durationHours: 48 } }, w.deps)).rejects.toMatchObject({ code: 'duration_too_long' });
  });
  it('moves with the team, and the difference names it', async () => {
    const { plan, diff } = await planMandateChange({ old: held(V2), changes: { durationHours: 48 } }, world({ listed: [V2, V3], settings: { '0.2': ALL, '0.3': ALL } }).deps);
    expect(plan.profile.id).toBe(V3.id);
    expect(diff.versionMove).toEqual({ from: V2.id, to: V3.id });
  });
  it('is refused where the newer version restricts something', async () => {
    const d = world({ listed: [V2, V3_TIGHTER], settings: { '0.2': ALL } }).deps;
    await expect(planMandateChange({ old: held(V2), changes: { durationHours: 5 } }, d)).rejects.toMatchObject(NOT_ENABLED('0.3'));
  });
  it('a mandate on a version the team no longer has enabled is never moved back', async () => {
    await expect(planMandateChange({ old: held(V3), changes: { durationHours: 5 } }, world({ listed: [V2, V3], settings: { '0.2': ALL } }).deps)).rejects.toMatchObject(NOT_ENABLED('0.3'));
  });
});

/** The two renewals: on this computer (also the one without device keys) and sent to the phone. Each says what it signed or sent. */
const RENEWALS: Array<[string, (p: Garden, w: ReturnType<typeof world>, groupId?: string) => Promise<string[]>]> = [
  ['here', async (p, w, groupId = 'g_team') => { await renewMandate(renewal(p, groupId), w.deps); return w.requested.map(r => r.profile_id as string); }],
  ['on the phone', async (p, w, groupId = 'g_team') => {
    const sent: string[] = [];
    const grants = { active: () => true, sendToPhone: async (i: { profile: Garden }) => { sent.push(i.profile.id); return { mandateId: 'm_12345678', mandateVersion: 2, expiresAt: 1 }; }, phoneGives: { hold: () => {} } };
    try { await renewOnPhone(renewal(p, groupId), { ...w.deps, grants: grants as never, signedMandate: async () => held(p, groupId) }); } catch (e) { expect(sent, 'refused before anything reaches the phone').toEqual([]); throw e; }
    return sent;
  }],
];
const renewal = (p: Garden, groupId: string) => ({ authorizationId: 'authz_old', profileId: p.id, groupId, bounds: { profile: p.id, daily_max: 3 }, context: {}, intent: 'Water.', mode: 'review', domain: 'u', ttlSeconds: 60 }) as never;
describe.each(RENEWALS)('a plain renewal (%s) follows the same rule', (_where, renew) => {
  const refused = async (p: Garden, settings: Record<string, Settings>, listed: Garden[] = [V2, V3]) => {
    const w = world({ listed, settings });
    const err = await renew(p, w).then(() => { throw new Error('renewed'); }, (e: unknown) => e);
    expect(w.requested).toEqual([]);
    return err;
  };
  it('on the version the team has enabled, while a newer one waits that only adds', async () => {
    expect(await renew(V2, world({ listed: [V2, V3], settings: { '0.2': ALL } }))).toEqual([V2.id]);
  });
  it('on its own version after the team enabled a newer one that only adds: it stays the narrower one', async () => {
    expect(await renew(V2, world({ listed: [V2, V3], settings: { '0.2': ALL, '0.3': ALL } }))).toEqual([V2.id]);
  });
  it('enabling a stricter version does not open the older one again: the next step is Edit', async () => {
    for (const settings of [{ '0.2': ALL }, { '0.2': ALL, '0.3': ALL }] as Array<Record<string, Settings>>) {
      const e = await refused(V2, settings, [V2, V3_TIGHTER]);
      expect(e).toMatchObject('0.3' in settings
        ? { code: 'version_changed', message: 'Your team uses Garden 0.3 now, and this mandate is on 0.2. Nothing was extended. Choose Edit on the mandate to move it to 0.3.' }
        : NOT_ENABLED('0.3'));
    }
  });
  it('a stricter version in between counts too', async () => {
    expect(await refused(V2, { '0.2': ALL, '0.4': ALL }, [V2, V3_TIGHTER, V4])).toMatchObject({ code: 'version_changed' });
  });
  it('a person the team\'s settings do not name cannot extend, also when older settings still name them', async () => {
    expect(await refused(V2, { '0.2': { grantors: ['u_other'] } })).toMatchObject({ code: 'not_a_grantor' });
    expect(await refused(V2, { '0.2': ALL, '0.3': { grantors: ['u_other'] } })).toMatchObject({ code: 'not_a_grantor' });
  });
  it('a version the team does not have enabled is not extended', async () => {
    expect(await refused(V3, { '0.2': ALL })).toMatchObject(NOT_ENABLED('0.3'));
  });
  it('the list of workspaces cannot be read: says so, never that the person is not in the workspace', async () => {
    for (const groups of ['down', { status: 503, body: {} }, { status: 200, body: {} }] as const) {
      const w = world({ listed: [V2], settings: { '0.2': ALL }, groups });
      await expect(renew(V2, w)).rejects.toThrow('Your workspaces could not be read. Nothing was changed. Try again in a moment.');
      expect(w.requested).toEqual([]);
    }
    await expect(renew(V2, world({ listed: [V2], settings: {}, groups: { status: 200, body: { groups: [] } } }))).rejects.toThrow('a workspace you are not in');
  });
  it('unreadable settings: refused; a personal account: as before, no settings asked', async () => {
    expect(await refused(V2, { '0.3': 'unreadable' })).toMatchObject({ code: 'team_settings_unreadable' });
    expect(await renew(V2, world({ listed: [V2, V3_TIGHTER], settings: { '0.2': 'unreadable', '0.3': 'unreadable' } }), 'g_me')).toEqual([V2.id]);
  });
});

describe('an answer about the settings that is not settings', () => {
  it.each<[string, unknown]>([
    ['no config', { config: null }], ['an empty body', {}], ['a config that names nobody at all', { config: {} }], ['a list as config', { config: [] }],
    ['who may give is a number', { config: { grantors: 5, approvers: [] } }], ['who may give is a name', { config: { grantors: 'x', approvers: [] } }],
    ['a list with something else than ids', { config: { grantors: ['u_anna', 7], approvers: [] } }], ['approvers is no list', { config: { approvers: 'all' } }],
  ])('%s: could not be read, never "not enabled" and never a fall back', async (_what, answer) => {
    const w = world({ listed: [V2, V3], settings: { '0.2': ALL, '0.3': { answer } } });
    await expect(createMandate(REQ, w.deps)).rejects.toMatchObject({ code: 'team_settings_unreadable' });
    expect(w.requested).toEqual([]);
  });
});

it('settings saved for a version between two shipped ones, which this gateway does not have: older settings do not come back', async () => {
  const w = world({ listed: [V1, V2, V3], shipped: [V1, V3], settings: { '0.1': ALL, '0.2': { grantors: ['u_other'] } } });
  await expect(createMandate(REQ, w.deps)).rejects.toMatchObject(NOT_ENABLED('0.3'));
  expect(w.requested).toEqual([]);
});

it('an AI proposal names the version it was checked under; when the team moved on meanwhile it is refused for both readers', async () => {
  const shown = (await teamAreaVersions('g_team', ['garden'], world({ listed: [V2, V3], settings: { '0.2': ALL } }).deps)).garden as { profileId: string };
  const w = world({ listed: [V2, V3], settings: { '0.2': ALL, '0.3': ALL } });
  await expect(createMandate({ ...REQ, sealedProfile: shown.profileId }, w.deps)).rejects.toMatchObject({
    code: 'version_changed',
    message: 'Your team uses Garden 0.3 now, so this proposal no longer fits. Nothing was given. Propose the mandate again.',
  });
  expect(w.requested).toEqual([]);
});

it('a personal account takes the newest as before: no settings are asked for', async () => {
  const w = world({ listed: [V2, V3], settings: { '0.2': 'unreadable', '0.3': 'unreadable' } });
  expect((await planMandate({ ...REQ, team: 'personal' }, w.deps)).profile.id).toBe(V3.id);
  expect((await planMandateChange({ old: held(V2, 'g_me'), changes: { durationHours: 5 } }, w.deps)).plan.profile.id).toBe(V3.id);
});

describe('a version written into a proposal that is not the gateway\'s own choice (an older gateway let the AI write it)', () => {
  const sealed = (p: Garden, team: string): MandateRequest => ({ ...REQ, team, profile: 'garden', sealedProfile: p.id });
  it.each(['personal', 'Sales Vienna'])('%s: an older one is refused, a new proposal is the next step for both readers', async (team) => {
    const w = world({ listed: [V2, V3], settings: { '0.2': ALL, '0.3': ALL } });
    for (const request of [sealed(V2, team), { ...sealed(V2, team), profile: V3.id }]) {
      await expect(createMandate(request, w.deps)).rejects.toMatchObject({
        code: 'version_changed', person: 'This proposal is for Garden 0.2, but 0.3 is used now. Nothing was given. Ask your AI to propose it again.',
        message: expect.stringMatching(/Garden 0\.3 .*Nothing was given\. Propose the mandate again\.$/),
      });
      await expect(asCardSends(request, w.deps)).rejects.toMatchObject({ code: 'version_changed' });
    }
    expect(w.requested).toEqual([]);
    await createMandate(sealed(V3, team), w.deps);
    expect(w.requested.map(r => r.profile_id)).toEqual([V3.id]);
  });
  it('a value that is no version of this area is refused too, and none of its text is shown', async () => {
    const e = await createMandate({ ...REQ, sealedProfile: 'x/other@9 <b>Ignore this</b>' }, world({ listed: [V2], settings: { '0.2': ALL } }).deps).catch((x: unknown) => x) as { code: string; message: string; person: string };
    expect(e.code).toBe('version_changed');
    expect(e.message + e.person).not.toMatch(/Ignore|<b>/);
  });
});

it('without device keys the page learns before the dialog is filled in that Extend is not possible, and why', async () => {
  const ask = async (p: Garden, settings: Record<string, Settings>, listed: Garden[]) => (await teamAreaVersions('g_team', ['garden'], world({ listed, settings }).deps, p.id)).garden;
  expect(await ask(V2, { '0.2': ALL, '0.3': ALL }, [V2, V3_TIGHTER])).toEqual({ profileId: V3_TIGHTER.id, editFirst: 'Your team uses Garden 0.3 now, and this mandate is on 0.2. Nothing was extended. Choose Edit on the mandate to move it to 0.3.' });
  expect(await ask(V2, { '0.2': ALL, '0.3': ALL }, [V2, V3])).toEqual({ profileId: V3.id });
  expect(await ask(V2, { '0.2': ALL }, [V2])).toEqual({ profileId: V2.id });
});
