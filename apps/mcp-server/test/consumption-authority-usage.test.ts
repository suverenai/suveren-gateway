/**
 * "Used" in list-authorizations is the Authority Server's bound-wide count where the server gave it.
 *
 * A cumulative bound counts every action type it governs (appliesTo, else all of the profile's), across every
 * gateway and teammate of the group. This gateway's own execution log sees only its own calls, so the figure it
 * reads is lower. The server's `cumulative_usage` (GET /api/authorizations/:id) is the count the ticket is checked
 * against; list-authorizations shows it, and falls back to the local log only when the server gives none.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { registerProfile, clearProfiles } from '@hap/core';
import type { AgentProfile } from '@hap/core';
import { listAuthorizationsHandler } from '../src/tools/authorizations';
import { getConsumptionState, withAuthorityUsage, type ConsumptionEntry } from '../src/lib/consumption';
import type { SharedState, EnrichedAuthorization } from '../src/lib/shared-state';

const PROFILE_ID = 'github.com/humanagencyprotocol/hap-profiles/shared-usage@0.7';
const SHORT = 'shared-usage';

const PROFILE = {
  id: PROFILE_ID, version: '0.7', description: 'shared bound',
  executionContextSchema: { fields: {} }, requiredGates: [], ttl: { default: 0, max: 0 }, retention_minimum: 0,
  scopeSchema: { keyOrder: [], fields: {} },
  boundsSchema: {
    keyOrder: ['ops_daily_max', 'send_daily_max'],
    actionTypes: ['send', 'write'],
    fields: {
      // No appliesTo: counts every action type (rules 3 and 7), whatever the name says.
      ops_daily_max: { type: 'number', required: false, displayName: 'Operations', boundType: { kind: 'cumulative_count', window: 'daily' } },
      send_daily_max: { type: 'number', required: false, displayName: 'Sends', appliesTo: ['send'], boundType: { kind: 'cumulative_count', window: 'daily' } },
    },
  },
} as unknown as AgentProfile;

const now = Math.floor(Date.now() / 1000);
const AUTH = {
  authorizationId: 'authz_00000000-0000-4000-8000-0000000000cd',
  profileId: PROFILE_ID,
  path: 'shared',
  frame: { profile: PROFILE_ID, path: 'shared', ops_daily_max: 10, send_daily_max: 10 },
  attestations: [{ domain: 'ops', blob: 'blob', expiresAt: now + 3600 }],
  requiredDomains: ['ops'], attestedDomains: ['ops'], complete: true, gateContent: null,
} as unknown as EnrichedAuthorization;

/** This gateway's own log: one call of each bound's own; the group's real count is higher. */
function state(summary: unknown): SharedState {
  return {
    getEnrichedAuthorizations: () => [AUTH],
    spClient: {
      isUnlocked: () => true,
      getAuthorizationSummary: vi.fn(async () => { if (summary instanceof Error) throw summary; return summary; }),
    },
    executionLog: { record: vi.fn(), sumByWindow: vi.fn().mockReturnValue(1), getAll: () => [], size: 0 },
    cache: { getAllAuthorizations: () => [AUTH], getAuthorization: () => AUTH },
  } as unknown as SharedState;
}

const USAGE = [
  // `used` is the bound's whole count on every row of that bound.
  { field: 'ops_daily_max', action_type: 'send', kind: 'cumulative_count', window: 'daily', used: 7, limit: 10 },
  { field: 'ops_daily_max', action_type: 'write', kind: 'cumulative_count', window: 'daily', used: 7, limit: 10 },
  { field: 'send_daily_max', action_type: 'send', kind: 'cumulative_count', window: 'daily', used: 3, limit: 10 },
];

beforeAll(() => { clearProfiles(); registerProfile(PROFILE_ID, PROFILE); registerProfile(SHORT, PROFILE); });
afterAll(() => clearProfiles());

describe('withAuthorityUsage', () => {
  const local: ConsumptionEntry[] = getConsumptionState(AUTH, state(null).executionLog, PROFILE);

  it('the local log alone reads lower than the group', () => {
    expect(local.map(e => [e.field, e.current])).toEqual([['ops_daily_max', 1], ['send_daily_max', 1]]);
  });

  it("takes the server's bound-wide count for each bound", () => {
    const out = withAuthorityUsage(local, USAGE as never);
    expect(out.map(e => [e.field, e.current, e.fromAuthority])).toEqual([['ops_daily_max', 7, true], ['send_daily_max', 3, true]]);
  });

  it('keeps the limit from the mandate', () => {
    expect(withAuthorityUsage(local, USAGE as never).map(e => e.limit)).toEqual([10, 10]);
  });

  it('leaves everything alone without rows (not a member, server unreachable)', () => {
    expect(withAuthorityUsage(local, null)).toBe(local);
    expect(withAuthorityUsage(local, [])).toBe(local);
  });

  it('keeps the local figure of a bound whose rows disagree, rather than guess', () => {
    const odd = [{ ...USAGE[0], used: 5 }, { ...USAGE[1], used: 6 }];
    expect(withAuthorityUsage(local, odd as never)[0]).toMatchObject({ current: 1 });
    expect(withAuthorityUsage(local, odd as never)[0].fromAuthority).toBeUndefined();
  });

  it('matches kind and window, not just the name', () => {
    const wrong = [{ ...USAGE[0], window: 'monthly' }, { ...USAGE[2], kind: 'cumulative_sum' }];
    expect(withAuthorityUsage(local, wrong as never).map(e => e.current)).toEqual([1, 1]);
  });
});

describe('list-authorizations', () => {
  it('area detail shows the server count', async () => {
    const text = (await listAuthorizationsHandler(state({ authorization_id: AUTH.authorizationId, profile_id: PROFILE_ID, cumulative_usage: USAGE }))({ domain: SHORT })).content[0].text;
    expect(text).toMatch(/Operations:\s+7 \/ 10/);
    expect(text).toMatch(/Sends:\s+3 \/ 10/);
  });

  it('the overview shows the server count', async () => {
    const text = (await listAuthorizationsHandler(state({ authorization_id: AUTH.authorizationId, profile_id: PROFILE_ID, cumulative_usage: USAGE }))()).content[0].text;
    expect(text).toContain('Usage: 7/10 daily, 3/10 daily');
  });

  it('falls back to this gateway\'s own log when the server gives none or cannot be reached', async () => {
    for (const s of [{ authorization_id: AUTH.authorizationId, profile_id: PROFILE_ID }, null, new Error('down')]) {
      const handler = listAuthorizationsHandler(state(s));
      expect((await handler({ domain: SHORT })).content[0].text).toMatch(/Operations:\s+1 \/ 10/);
      expect((await handler()).content[0].text).toContain('Usage: 1/10 daily, 1/10 daily');
    }
  });
});
