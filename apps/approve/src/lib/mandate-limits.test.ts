import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeBoundsHash, computeProfileHash, type AgentProfile } from '@hap/core';
import { limitsMatchSigned, signedLimits, profileMatchingHash } from './mandate-limits';

// A real area definition (hap-profiles records@0.6, copied here so the test never depends on a checkout), hashed exactly as the
// gateway does when a mandate is given (mandate-ceremony.ts): `profile` is a bound field.
const p = JSON.parse(readFileSync(join(__dirname, '__fixtures__', 'records-0.6.profile.json'), 'utf8')) as AgentProfile;

describe('the phone shows a limit only when it matches what was signed', () => {
  const bounds = { profile: (p as { id: string }).id, read_access: 'unlimited', write_daily_max: 20, delete_access: 'none', archive_access: 'none' };
  const signed = { profileHash: computeProfileHash(p), boundsHash: computeBoundsHash(bounds as never, p) };

  it('a row with exactly the signed bounds matches (profile included, as the gateway hashes it)', () => {
    expect(limitsMatchSigned(bounds, p, signed)).toBe(true);
  });
  it('extra keys the row carries beside the bounds (a path) do not break the match', () => {
    expect(limitsMatchSigned({ ...bounds, path: 'x' }, p, signed)).toBe(true);
  });
  it('a changed limit does not match', () => {
    expect(limitsMatchSigned({ ...bounds, write_daily_max: 50 }, p, signed)).toBe(false);
  });
  it('another area definition does not match', () => {
    expect(limitsMatchSigned(bounds, p, { ...signed, profileHash: 'sha256:other' })).toBe(false);
  });
  it('returns only the hashed keys: a key the area does not define (or a path) is not shown', () => {
    expect(signedLimits({ ...bounds, path: 'x', transfers_per_day: 1 }, p, signed)).toEqual(bounds);
  });
  it('returns nothing when the check fails', () => {
    expect(signedLimits({ ...bounds, write_daily_max: 50 }, p, signed)).toBeNull();
  });
  it('an area copy is accepted only when it hashes to the signed profile hash', () => {
    expect(profileMatchingHash(p, signed.profileHash)).toBe(p);
    expect(profileMatchingHash({ ...(p as object), name: 'changed' }, signed.profileHash)).toBeNull();
    expect(profileMatchingHash(p, undefined)).toBeNull();
  });
});
