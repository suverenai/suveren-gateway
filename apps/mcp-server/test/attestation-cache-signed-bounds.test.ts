/**
 * The limits a gateway enforces for reads and tells the AI are the SIGNED ones (recheck R4 F1). A server (or anyone answering as
 * it) changed one unsigned field, `bounds.read_access: none` -> `unlimited`, and the gateway read through a connector the person
 * had set to "no reading". Now the plain limits count only when they hash to the signed bounds_hash, and without a device grant
 * only when the mandate verifies under the paired server's key. Otherwise the mandate is not honoured at all.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { AttestationCache } from '../src/lib/attestation-cache';
import { asKey, boundsProfile, signedBlob } from './helpers/signed-mandate';

const KEY = asKey();
const OTHER = asKey();
const SIGNED = { profile: 'reads-test@1', read_access: 'none', write_daily_max: 5 };
const PROFILE = boundsProfile('reads-test@1', SIGNED);
const future = Math.floor(Date.now() / 1000) + 3600;
let BLOB = '';
let OTHER_BLOB = '';
beforeAll(async () => {
  BLOB = await signedBlob(KEY, PROFILE, SIGNED);
  OTHER_BLOB = await signedBlob(OTHER, PROFILE, SIGNED);
});

function cacheServing(served: { bounds?: Record<string, unknown>; frame?: Record<string, unknown>; blob?: string }) {
  const sp = {
    getAttestations: async () => ({
      authorization_id: 'authz_r', profile_id: 'reads-test@1', bounds_hash: 'sha256:whatever-the-server-says', complete: true,
      ...('bounds' in served ? { bounds: served.bounds } : {}), ...('frame' in served ? { frame: served.frame } : {}),
      attestations: [{ domain: 'owner', blob: served.blob ?? BLOB, expires_at: future }],
    }),
    getAuthorizationSummary: async () => null,
    getPublicKey: async () => KEY.publicKeyHex,
  } as unknown as ConstructorParameters<typeof AttestationCache>[0];
  return new AttestationCache(sp);
}

describe('a mandate\'s limits come from what was signed, never from the server\'s plain copy', () => {
  it('honest: the plain limits are the signed ones; the cached bounds_hash is the signed one, not the server\'s field', async () => {
    const cache = cacheServing({ bounds: SIGNED });
    const auth = await cache.syncAuthorization('authz_r');
    expect(auth?.bounds).toEqual(SIGNED);
    expect(auth?.frame).toEqual(SIGNED);
    expect(auth?.boundsHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('the attack of the re-check: read_access changed to unlimited in bounds and frame. Not honoured, nothing cached, says why', async () => {
    const lie = { ...SIGNED, read_access: 'unlimited' };
    const cache = cacheServing({ bounds: lie, frame: lie });
    expect(await cache.syncAuthorization('authz_r')).toBeNull();
    expect(cache.getAllAuthorizations()).toEqual([]);
    expect(cache.withheldReason('authz_r')?.code).toBe('bounds_mismatch');
  });

  it('only `frame` changed (the compat copy, when `bounds` is absent): the same', async () => {
    const cache = cacheServing({ frame: { ...SIGNED, write_daily_max: 5000 } });
    expect(await cache.syncAuthorization('authz_r')).toBeNull();
    expect(cache.withheldReason('authz_r')?.code).toBe('bounds_mismatch');
  });

  it('an extra limit the signature does not cover is not taken in', async () => {
    const cache = cacheServing({ bounds: { ...SIGNED, amount_max: 5000 } });
    expect(await cache.syncAuthorization('authz_r')).toBeNull();
    expect(cache.withheldReason('authz_r')?.code).toBe('bounds_mismatch');
  });

  it('no limits sent at all: not honoured', async () => {
    const cache = cacheServing({});
    expect(await cache.syncAuthorization('authz_r')).toBeNull();
    expect(cache.withheldReason('authz_r')?.code).toBe('bounds_missing');
  });

  it('a mandate signed by another key (no device grant): not honoured, also for reads', async () => {
    const cache = cacheServing({ bounds: SIGNED, blob: OTHER_BLOB });
    expect(await cache.syncAuthorization('authz_r')).toBeNull();
    expect(cache.withheldReason('authz_r')?.code).toBe('mandate_signature_invalid');
  });

  it('a profile this gateway does not hold: the limits cannot be checked, so not honoured', async () => {
    const sp = {
      getAttestations: async () => ({ authorization_id: 'authz_r', profile_id: 'not-here@1', bounds: SIGNED, complete: true, attestations: [{ domain: 'owner', blob: BLOB, expires_at: future }] }),
      getAuthorizationSummary: async () => null,
      getPublicKey: async () => KEY.publicKeyHex,
    } as unknown as ConstructorParameters<typeof AttestationCache>[0];
    const cache = new AttestationCache(sp);
    expect(await cache.syncAuthorization('authz_r')).toBeNull();
    expect(cache.withheldReason('authz_r')?.code).toBe('bounds_unverifiable');
  });
});
