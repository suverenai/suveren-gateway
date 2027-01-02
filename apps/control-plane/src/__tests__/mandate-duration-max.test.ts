/**
 * A duration above the profile's `ttl.max` is refused with the reason and the longest possible — never cut
 * (owner's live gateway 0.58.0, 2026-12-29: a Setup mandate asked for 365 days became 30 days without a word).
 * Covers every caller of planMandate: the AI's setup__create_mandate (`durationHours`), the give page
 * (`ttlSeconds`) and change_mandate. A MADE-UP profile: the rule reads `ttl.max` only, never a profile name.
 */
import { computeProfileHash } from '@hap/core';
import { describe, it, expect, vi } from 'vitest';
import { planMandate, MandateRefused, durationTooLongText, type CeremonyDeps, type MandateRequest } from '../lib/mandate-ceremony';

const DAY = 86400;
const SHOP = {
  id: 'example.org/profiles/shop@1', name: 'Shop', version: '1', description: 'made-up',
  boundsSchema: { keyOrder: ['profile'], actionTypes: ['refund'], fields: { profile: { type: 'string', required: true } } },
  scopeSchema: { keyOrder: [], fields: {} }, executionContextSchema: { fields: {} }, requiredGates: [],
  commitment_modes: ['automatic', 'review'], ttl: { default: DAY, max: 30 * DAY }, retention_minimum: 1,
};
const USER = { id: 'u_anna', did: 'did:key:anna' };
const as: CeremonyDeps['as'] = async (_m, path) => {
  if (path === '/api/groups') return { status: 200, body: { groups: [{ id: 'g_personal', name: 'Anna', isPersonal: true }] } };
  if (path === '/api/profiles') return { status: 200, body: { profiles: [{ id: SHOP.id }] } };
  if (path.startsWith('/api/profiles/')) return { status: 200, body: SHOP };
  return { status: 404, body: {} };
};
const deps = { as, shippedProfiles: async () => [{ id: SHOP.id, hash: computeProfileHash(SHOP as never) }], user: USER, encrypt: vi.fn(), deliverGateContent: vi.fn(async () => {}), newAuthorizationId: () => 'authz_new' } as unknown as CeremonyDeps;
const REQ: MandateRequest = { team: 'personal', profile: SHOP.id, limits: {}, scope: {}, intent: 'Refund.', mode: 'automatic' };

async function refusal(req: MandateRequest): Promise<MandateRefused> {
  try { await planMandate(req, deps); } catch (e) { if (e instanceof MandateRefused) return e; throw e; }
  throw new Error('planMandate did not refuse');
}

describe('planMandate: a duration above ttl.max is refused, never cut', () => {
  it('refuses 365 days asked by the AI (duration_hours) with the longest possible', async () => {
    const e = await refusal({ ...REQ, durationHours: 365 * 24 });
    expect(e.code).toBe('duration_too_long');
    expect(e.message).toContain('365 days is too long');
    expect(e.message).toContain('at most 30 days');
    expect(e.message).toContain('duration_hours 720');
  });

  it('refuses 365 days from the give page (ttlSeconds) the same way', async () => {
    const e = await refusal({ ...REQ, ttlSeconds: 365 * DAY });
    expect(e.code).toBe('duration_too_long');
  });

  it('signs exactly the maximum, and exactly what was asked below it', async () => {
    expect((await planMandate({ ...REQ, ttlSeconds: 30 * DAY }, deps)).ttlSeconds).toBe(30 * DAY);
    expect((await planMandate({ ...REQ, durationHours: 20 * 24 }, deps)).ttlSeconds).toBe(20 * DAY);
  });

  it('a maximum under an hour is a fraction of duration_hours, never 0', () => {
    expect(durationTooLongText(3600, 1800, 'p@1')).toContain('at most 30 minutes (duration_hours 0.5)');
  });

  it('words hours and minutes when the maximum is not whole days', () => {
    expect(durationTooLongText(2 * 3600, 3600, 'p@1')).toBe(
      '2 hours is too long: a mandate under p@1 can last at most 1 hour (duration_hours 1). Nothing was created. Ask the person for 1 hour or less.',
    );
  });
});
