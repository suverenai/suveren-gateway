import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeBoundsHash, computeProfileHash, type AgentProfile } from '@hap/core';
import { limitsMatchSigned } from './mandate-limits';

// A real area definition, hashed exactly as the gateway does when a mandate is given (mandate-ceremony.ts): `profile` is a bound field.
const dir = process.env.SUVEREN_PROFILES_DIR;
const profile = dir ? (JSON.parse(readFileSync(join(dir, 'records', '0.6.profile.json'), 'utf8')) as AgentProfile) : null;

describe.skipIf(!profile)('the phone shows a limit only when it matches what was signed', () => {
  const p = profile!;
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
});
