/**
 * Gatekeeper must DROP revoked authorizations (v0.6).
 *
 * A revoked-but-unexpired attestation can't issue a receipt, so listing/matching
 * it only produces dead proposals. syncAuthorization (the path that runs on every
 * gate-content push / restart re-sync) must drop it once the AS reports `revoked`.
 */
import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import { SPClient } from '../src/lib/sp-client';
import { AttestationCache } from '../src/lib/attestation-cache';
import { asKey, boundsProfile, signedBlob } from './helpers/signed-mandate';

const future = Math.floor(Date.now() / 1000) + 3600;
// A mandate the Authority Server really signed: the cache takes limits only when they are the signed ones (recheck R4 F1).
const KEY = asKey();
const PROFILE = boundsProfile('revoked-test@1', { recipient_max: 1 });
let BLOB = '';
beforeAll(async () => { BLOB = await signedBlob(KEY, PROFILE, { recipient_max: 1 }); });
const baseResult = (revoked: boolean) => ({
  authorization_id: revoked ? 'authz_rev' : 'authz_act',
  profile_id: 'revoked-test@1',
  frame: { recipient_max: 1 },
  attestations: [{ domain: 'owner', blob: BLOB, expires_at: future }],
  complete: true,
  revoked,
});

function fakeSP(result: unknown) {
  return { getAttestations: async () => result, getPublicKey: async () => KEY.publicKeyHex } as unknown as ConstructorParameters<typeof AttestationCache>[0];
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
    const sp = { getPublicKey: async () => KEY.publicKeyHex, getAttestations: async () => ({ ...baseResult(revoked), authorization_id: 'authz_act' }) } as unknown as ConstructorParameters<typeof AttestationCache>[0];
    const cache = new AttestationCache(sp);
    expect(await cache.syncAuthorization('authz_act')).not.toBeNull();
    revoked = true;
    await cache.recheckAll();
    expect(cache.getAllAuthorizations().some(a => a.authorizationId === 'authz_act')).toBe(false);
  });

  it('keeps an authorization when the check fails', async () => {
    let fail = false;
    const sp = { getPublicKey: async () => KEY.publicKeyHex, getAttestations: async () => { if (fail) throw new Error('down'); return { ...baseResult(false), authorization_id: 'authz_act' }; } } as unknown as ConstructorParameters<typeof AttestationCache>[0];
    const cache = new AttestationCache(sp);
    await cache.syncAuthorization('authz_act');
    fail = true;
    await cache.recheckAll();
    expect(cache.getAllAuthorizations().some(a => a.authorizationId === 'authz_act')).toBe(true);
  });
});

describe('AttestationCache.maxAgeMs (test hook)', () => {
  it('only ever shortens the 15 minutes', () => {
    const f = (v?: string) => AttestationCache.maxAgeMs(v === undefined ? {} : { SUVEREN_GRANT_MAX_AGE_MS: v });
    expect(f()).toBe(900_000);
    expect(f('20000')).toBe(20_000);
    expect(f('900000')).toBe(900_000);
    expect(f('3600000')).toBe(900_000);
    expect(f('999')).toBe(900_000);
    expect(f('')).toBe(900_000);
    expect(f('abc')).toBe(900_000);
  });
  it('a shortened age hides an unconfirmed entry sooner', async () => {
    vi.useFakeTimers();
    vi.stubEnv('SUVEREN_GRANT_MAX_AGE_MS', '30000');
    try {
      const sp = { getPublicKey: async () => KEY.publicKeyHex, getAttestations: async () => ({ ...baseResult(false), authorization_id: 'authz_act' }) } as unknown as ConstructorParameters<typeof AttestationCache>[0];
      const cache = new AttestationCache(sp);
      await cache.syncAuthorization('authz_act');
      vi.advanceTimersByTime(29_000);
      expect(cache.getAllAuthorizations()).toHaveLength(1);
      vi.advanceTimersByTime(2_000);
      expect(cache.getAllAuthorizations()).toHaveLength(0);
    } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
  });
});

describe('AttestationCache.recheckIntervalMs (test hook)', () => {
  it('only ever shortens the interval', () => {
    const f = (v?: string) => AttestationCache.recheckIntervalMs(v === undefined ? {} : { SUVEREN_GRANT_RECHECK_MS: v });
    expect(f()).toBe(300_000);
    expect(f('5000')).toBe(5000);
    expect(f('900000')).toBe(300_000);
    expect(f("10")).toBe(300_000);
    expect(f("")).toBe(300_000);
    expect(f('abc')).toBe(300_000);
  });
});

describe('AttestationCache — not confirmed for 15 minutes (device keys off)', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('is not honoured after 15 minutes without a successful check, is kept in memory, and comes back with the next one', async () => {
    vi.useFakeTimers();
    let fail = false;
    const sp = { getPublicKey: async () => KEY.publicKeyHex, getAttestations: async () => { if (fail) throw new Error('down'); return { ...baseResult(false), authorization_id: 'authz_act' }; } } as unknown as ConstructorParameters<typeof AttestationCache>[0];
    const cache = new AttestationCache(sp);
    await cache.syncAuthorization('authz_act');
    fail = true;
    vi.advanceTimersByTime(14 * 60_000);
    await cache.recheckAll();
    expect(cache.getAllAuthorizations()).toHaveLength(1);           // 14 minutes: still honoured
    vi.advanceTimersByTime(2 * 60_000);
    expect(cache.getAllAuthorizations()).toHaveLength(0);           // 16 minutes since the last good check: hidden
    fail = false;
    await cache.recheckAll();
    expect(cache.getAllAuthorizations()).toHaveLength(1);           // the Authority Server answers again: honoured again
  });
});

describe('why a mandate is missing from the list (the change note reads it)', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('not confirmed for too long: no reason is known, so it is never called revoked; once the server says revoked, it is', async () => {
    let answer: 'ok' | 'offline' | 'revoked' = 'ok';
    const sp = { getPublicKey: async () => KEY.publicKeyHex, getAttestations: async () => {
      if (answer === 'offline') throw new Error('fetch failed');
      return { ...baseResult(answer === 'revoked'), authorization_id: 'authz_act' };
    } } as unknown as ConstructorParameters<typeof AttestationCache>[0];
    const cache = new AttestationCache(sp);
    await cache.syncAuthorization('authz_act');
    answer = 'offline';
    vi.useFakeTimers({ now: Date.now() + 20 * 60_000, toFake: ['Date'] });
    await cache.recheckAll();
    expect(cache.getAllAuthorizations()).toHaveLength(0); // still not honoured
    expect(cache.whyGone('authz_act')).toBeUndefined();
    answer = 'revoked';
    await cache.recheckAll();
    expect(cache.whyGone('authz_act')).toBe('revoked');
  });

  it('a stored gate the server did not answer about after a restart is asked about again, until it answers', async () => {
    let answer: 'offline' | 'revoked' = 'offline';
    let asked = 0;
    let workspace = 0;
    const sp = { getActiveTeamGroupId: async () => { workspace++; return null; }, getPublicKey: async () => KEY.publicKeyHex, getAttestations: async () => {
      asked++;
      if (answer === 'offline') throw new Error('fetch failed');
      return { ...baseResult(true), authorization_id: 'authz_act' };
    } } as unknown as ConstructorParameters<typeof AttestationCache>[0];
    const cache = new AttestationCache(sp);
    cache.useStoredGates(() => ['authz_act']);
    await cache.recheckAll();
    expect(cache.whyGone('authz_act')).toBeUndefined();
    answer = 'revoked';
    await cache.recheckAll();
    expect(cache.whyGone('authz_act')).toBe('revoked');
    await cache.recheckAll();
    expect(asked).toBe(2); // answered: not asked for ever
    expect(workspace).toBe(2); // the active workspace is learned first, each time a stored gate is asked about
  });

  it('dropped after a refusal: the code says why, anything else is "unusable"', async () => {
    const cache = new AttestationCache(fakeSP(baseResult(false)));
    for (const [code, why] of [['MANDATE_REVOKED', 'revoked'], ['MANDATE_EXPIRED', 'expired'], ['MANDATE_NOT_FOUND', 'unusable'], [undefined, 'unusable']] as const) {
      await cache.syncAuthorization('authz_act');
      expect(cache.whyGone('authz_act')).toBe('unusable'); // honoured: only hidden from a list for another reason
      cache.invalidate('authz_act', code);
      expect(cache.whyGone('authz_act')).toBe(why);
    }
    expect(cache.whyGone('authz_never_asked')).toBeUndefined();
  });
});

describe('a suspended account (the Authority Server answers 401 to the re-check)', () => {
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.SUVEREN_INTERNAL_SECRET; });

  it('locks the gateway (every gated call stops, reads included) and keeps the mandates in memory for the sign-in after activation', async () => {
    process.env.SUVEREN_INTERNAL_SECRET = 'test-secret';
    let status = 200;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/internal/event')) return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
      if (String(url).includes('/api/as/pubkey')) return { ok: true, status: 200, json: async () => ({ publicKey: KEY.publicKeyHex }) } as unknown as Response;
      return { ok: status === 200, status, json: async () => (status === 200 ? { ...baseResult(false), authorization_id: 'authz_act' } : { error: 'Authentication required' }) } as unknown as Response;
    }));
    const sp = new SPClient('http://sp.test');
    sp.setSessionCookie('hap-session=abc');
    const cache = new AttestationCache(sp);
    await cache.syncAuthorization('authz_act');
    status = 401;                                   // suspended: the session is gone
    await cache.recheckAll();
    expect(sp.isUnlocked()).toBe(false);            // tool-proxy's lockedGuard refuses every gated call, reads too
    expect(sp.getLockReason()).toBe('expired');
    expect(cache.getAllAuthorizations()).toHaveLength(1);   // not deleted: nothing to re-create after activation
    status = 200;                                   // activated, signed in again
    sp.setSessionCookie('hap-session=new');
    expect(sp.isUnlocked()).toBe(true);
    expect(cache.getAllAuthorizations()).toHaveLength(1);
  });
});
