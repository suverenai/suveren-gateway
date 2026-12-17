/**
 * Gatekeeper must DROP revoked authorizations (v0.6).
 *
 * A revoked-but-unexpired attestation can't issue a receipt, so listing/matching
 * it only produces dead proposals. syncAuthorization (the path that runs on every
 * gate-content push / restart re-sync) must drop it once the AS reports `revoked`.
 */
import { describe, it, expect } from 'vitest';
import { AttestationCache } from '../src/lib/attestation-cache';

const future = Math.floor(Date.now() / 1000) + 3600;
const baseResult = (revoked: boolean) => ({
  authorization_id: revoked ? 'authz_rev' : 'authz_act',
  profile_id: 'email@0.4',
  frame: { recipient_max: 1 },
  attestations: [{ domain: 'owner', blob: 'unparseable-blob', expires_at: future }],
  complete: true,
  revoked,
});

function fakeSP(result: unknown) {
  return { getAttestations: async () => result } as unknown as ConstructorParameters<typeof AttestationCache>[0];
}

describe('AttestationCache.syncAuthorization — revoked filtering', () => {
  it('drops a revoked authorization (returns null, not cached)', async () => {
    const cache = new AttestationCache(fakeSP(baseResult(true)));
    const auth = await cache.syncAuthorization('sha256:revoked');
    expect(auth).toBeNull();
    expect(cache.getAllAuthorizations().some(a => a.authorizationId === 'authz_rev')).toBe(false);
  });

  it('caches a non-revoked authorization', async () => {
    const cache = new AttestationCache(fakeSP(baseResult(false)));
    // asked for the id the answer names (an answer for another authorization is refused: see mandate-grants.test.ts)
    const auth = await cache.syncAuthorization('authz_act');
    expect(auth).not.toBeNull();
    expect(cache.getAllAuthorizations().some(a => a.authorizationId === 'authz_act')).toBe(true);
  });
});

describe('AttestationCache.recheckAll — without a grant gate (device keys off)', () => {
  it('drops an authorization the Authority Server has since ended', async () => {
    let revoked = false;
    const sp = { getAttestations: async () => ({ ...baseResult(revoked), authorization_id: 'authz_act' }) } as unknown as ConstructorParameters<typeof AttestationCache>[0];
    const cache = new AttestationCache(sp);
    expect(await cache.syncAuthorization('authz_act')).not.toBeNull();
    revoked = true;
    await cache.recheckAll();
    expect(cache.getAllAuthorizations().some(a => a.authorizationId === 'authz_act')).toBe(false);
  });

  it('keeps an authorization when the check fails', async () => {
    let fail = false;
    const sp = { getAttestations: async () => { if (fail) throw new Error('down'); return { ...baseResult(false), authorization_id: 'authz_act' }; } } as unknown as ConstructorParameters<typeof AttestationCache>[0];
    const cache = new AttestationCache(sp);
    await cache.syncAuthorization('authz_act');
    fail = true;
    await cache.recheckAll();
    expect(cache.getAllAuthorizations().some(a => a.authorizationId === 'authz_act')).toBe(true);
  });
});

describe('AttestationCache.recheckIntervalMs (test hook)', () => {
  it('only ever shortens the interval', () => {
    const f = (v?: string) => AttestationCache.recheckIntervalMs(v === undefined ? {} : { SUVEREN_RECHECK_INTERVAL_MS: v });
    expect(f()).toBe(300_000);
    expect(f('5000')).toBe(5000);
    expect(f('900000')).toBe(300_000);
    expect(f('10')).toBe(300_000);
    expect(f('abc')).toBe(300_000);
  });
});
