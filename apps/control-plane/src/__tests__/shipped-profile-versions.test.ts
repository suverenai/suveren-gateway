/**
 * A mandate is given only under a profile version this gateway ships (measured with 0.58.0: the Authority Server listed a version the
 * gateway did not ship, the page took it as the newest, and the MCP server revoked the mandate right after the signature).
 *
 * The Authority Server is a recording stand-in here: what is tested is the choice and that nothing is requested when there is none.
 * The real servers run it in suveren-e2e (test/only-shipped-profile-versions.test.ts).
 */
import { describe, expect, it, vi } from 'vitest';
import { checkMandateRight, createMandate, planMandate, planMandateChange, renewMandate, renewOnPhone, type CeremonyDeps, type MandateRequest, type SignedMandate } from '../lib/mandate-ceremony';
import { readShippedList } from '../lib/shipped-profiles';

const USER = { id: 'u_anna', did: 'did:key:anna' };
const version = (v: string, extra: Record<string, unknown> = {}) => ({
  id: `example.com/acme/profiles/garden@${v}`, name: 'Garden', version: v, description: '',
  boundsSchema: { keyOrder: ['profile', 'daily_max'], fields: {
    profile: { type: 'string', required: true },
    daily_max: { type: 'number', required: true, boundType: { kind: 'cumulative_count', of: 'count', window: 'daily' }, enforcedBy: 'as' },
  } },
  scopeSchema: { keyOrder: [], fields: {} }, executionContextSchema: { fields: {} },
  requiredGates: ['intent'], ttl: { default: 3600, max: 86400 }, ...extra,
});
const OLD = version('0.9');
const KNOWN = version('0.10');
const NEW = version('0.11', { ttl: { default: 3600, max: 31536000 } });
const ID = { old: OLD.id, known: KNOWN.id, new: NEW.id };

function world(o: { listed: Array<{ id: string }>; shipped?: string[] | Error; enabled?: string[] }) {
  const requested: Array<Record<string, unknown>> = [];
  const as: CeremonyDeps['as'] = async (method, path, body) => {
    if (path === '/api/groups') return { status: 200, body: { groups: [{ id: 'g_me', name: 'Anna', isPersonal: true }, { id: 'g_team', name: 'Sales Vienna', isPersonal: false }] } };
    if (path === '/api/mandates/mine?status=active') return { status: 200, body: { mandates: [{ authorization_id: 'authz_old' }] } };
    if (path === '/api/profiles') return { status: 200, body: { profiles: o.listed } };
    if (path.startsWith('/api/profiles/')) {
      const p = o.listed.find(x => x.id === decodeURIComponent(path.slice('/api/profiles/'.length)));
      return p ? { status: 200, body: p } : { status: 404, body: {} };
    }
    const cfg = /\/profile-config\/([^/]+)$/.exec(path);
    if (cfg) return (o.enabled ?? []).includes(decodeURIComponent(cfg[1])) ? { status: 200, body: { config: { approvers: [], grantors: 'all' } } } : { status: 200, body: { config: null } };
    if (method === 'POST' && path === '/api/as/mandate') { requested.push(body as Record<string, unknown>); return { status: 201, body: {} }; }
    return { status: 200, body: {} };
  };
  const shipped = o.shipped ?? [ID.old, ID.known];
  const deps: CeremonyDeps = {
    as, user: USER, encrypt: vi.fn(), deliverGateContent: vi.fn(async () => {}), newAuthorizationId: () => 'authz_new',
    shippedProfiles: async () => { if (shipped instanceof Error) throw shipped; return shipped; },
  };
  return { deps, requested };
}
const REQ: MandateRequest = { profile: 'garden', limits: { daily_max: 3 }, intent: 'Water the plants.', mode: 'review', durationHours: 1, team: 'personal' };
const held = (profileId: string): SignedMandate => ({ authorizationId: 'authz_old', profileId, groupId: 'g_me', ownerDid: USER.did, bounds: { daily_max: 3 }, context: {}, intent: 'Water the plants.', mode: 'review', expiresAt: Math.floor(Date.now() / 1000) + 3600 });
const ALL = [OLD, KNOWN, NEW];

describe('the version of a mandate: the newest one this gateway ships and the Authority Server lists', () => {
  it('a new mandate is not given under a newer version the gateway does not ship (0.11), nor under 0.9 read as newer than 0.10', async () => {
    const w = world({ listed: ALL });
    await createMandate(REQ, w.deps);
    expect(w.requested.map(r => r.profile_id)).toEqual([ID.known]);
  });

  it('a gateway newer than the Authority Server takes the newest version both have', async () => {
    const w = world({ listed: [OLD], shipped: [ID.old, ID.known, ID.new] });
    expect((await planMandate(REQ, w.deps)).profile.id).toBe(ID.old);
  });

  it('a change (and Extend, which is one) moves to the newest version shipped, not the newest listed', async () => {
    const w = world({ listed: ALL });
    const { plan, diff } = await planMandateChange({ old: held(ID.old), changes: { durationHours: 5 } }, w.deps);
    expect(plan.profile.id).toBe(ID.known);
    expect(diff.versionMove).toEqual({ from: ID.old, to: ID.known });
  });

  it('a version named by its full id that the gateway does not ship is refused, and nothing is requested', async () => {
    const w = world({ listed: ALL });
    await expect(createMandate({ ...REQ, profile: ID.new }, w.deps)).rejects.toMatchObject({ code: 'gateway_outdated', message: 'Update the gateway first: it does not know version 0.11 of Garden.' });
    expect(w.requested).toEqual([]);
  });

  it('no version in common: one sentence that says to update the gateway, and nothing is requested', async () => {
    const w = world({ listed: [NEW] });
    await expect(createMandate(REQ, w.deps)).rejects.toMatchObject({ code: 'gateway_outdated', message: 'Update the gateway first: the Authority Server offers Garden only in a version this gateway does not know.' });
    await expect(checkMandateRight(REQ, w.deps)).rejects.toMatchObject({ code: 'gateway_outdated' });
    expect(w.requested).toEqual([]);
  });

  it('an area the Authority Server does not list at all is not a reason to update the gateway', async () => {
    const err = await planMandate(REQ, world({ listed: [] }).deps).catch((e: unknown) => e);
    expect(err).toMatchObject({ message: 'Unknown profile "garden".' });
    expect((err as { code?: string }).code).toBeUndefined();
  });

  it('a mandate a newer gateway gave is never moved back to an older version, and not renewed here', async () => {
    const w = world({ listed: ALL });
    await expect(planMandateChange({ old: held(ID.new), changes: { durationHours: 5 } }, w.deps)).rejects.toMatchObject({ code: 'gateway_outdated' });
    const renew = { authorizationId: 'authz_old', profileId: ID.new, groupId: 'g_me', bounds: { daily_max: 3 }, context: {}, intent: 'x', mode: 'review', domain: 'owner', ttlSeconds: 60 } as never;
    await expect(renewMandate(renew, w.deps)).rejects.toMatchObject({ code: 'gateway_outdated' });
    await expect(renewOnPhone(renew, { ...w.deps, grants: { active: () => true } as never })).rejects.toMatchObject({ code: 'gateway_outdated' });
    expect(w.requested).toEqual([]);
  });

  it('when the MCP server cannot say what the gateway ships, nothing is given', async () => {
    const w = world({ listed: ALL, shipped: new Error('mcp down') });
    await expect(createMandate(REQ, w.deps)).rejects.toThrow(/could not read which versions/);
    expect(w.requested).toEqual([]);
  });
});

describe('in a team: the versions its admin enabled count too', () => {
  const inTeam = { ...REQ, team: 'Sales Vienna' };
  it('only a version the gateway does not ship is enabled: update the gateway, never "ask an admin to enable" what the admin sees enabled', async () => {
    const w = world({ listed: ALL, enabled: [ID.new] });
    await expect(planMandate(inTeam, w.deps)).rejects.toMatchObject({ code: 'gateway_outdated', message: 'Update the gateway first: your team uses version 0.11 of Garden, which this gateway does not know.' });
  });
  it('no version is enabled: the admin is the next step, as before, for the version this gateway would use', async () => {
    const w = world({ listed: ALL, enabled: [] });
    await expect(planMandate(inTeam, w.deps)).rejects.toMatchObject({ code: 'profile_not_enabled', message: expect.stringContaining('Garden 0.10 is not enabled in "Sales Vienna"') });
  });
  it('the shipped version is enabled: it is given', async () => {
    const w = world({ listed: ALL, enabled: [ID.known, ID.new] });
    expect((await planMandate(inTeam, w.deps)).profile.id).toBe(ID.known);
  });
});

describe('the list the page gets (GET /api/profiles)', () => {
  const answer = (o: Parameters<typeof world>[0]) => { const w = world(o); return readShippedList({ as: p => w.deps.as('GET', p), shipped: w.deps.shippedProfiles }); };
  it('holds only shipped versions; the others are apart, so no reader of `profiles` can offer one', async () => {
    const r = await answer({ listed: ALL });
    expect(r.status).toBe(200);
    expect((r.body as { profiles: Array<{ id: string }> }).profiles.map(p => p.id)).toEqual([ID.old, ID.known]);
    expect((r.body as { notShipped: Array<{ id: string }> }).notShipped.map(p => p.id)).toEqual([ID.new]);
  });
  it('is an error, never the unchecked list, when the MCP server cannot say', async () => {
    const r = await answer({ listed: ALL, shipped: new Error('mcp down') });
    expect(r.status).toBe(503);
    expect(JSON.stringify(r.body)).not.toContain('garden@');
  });
  it('passes the Authority Server\'s own error on', async () => {
    const r = await readShippedList({ as: async () => ({ status: 500, body: { error: 'x' } }), shipped: async () => [ID.known] });
    expect(r).toEqual({ status: 500, body: { error: 'x' } });
  });
});
