/**
 * The limits a gateway enforces for reads and tells the AI are the SIGNED ones (recheck R4 F1). A server (or anyone answering as
 * it) changed one unsigned field, `bounds.read_access: none` -> `unlimited`, and the gateway read through a connector the person
 * had set to "no reading". Now the plain limits count only when they hash to the signed bounds_hash, and without a device grant
 * only when the mandate verifies under the paired server's key. Otherwise the mandate is not honoured at all.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { AttestationCache } from '../src/lib/attestation-cache';
import { asKey, boundsProfile, signedBlob } from './helpers/signed-mandate';
import { getProfile, type AgentProfile } from '@hap/core';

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
    // C3 (text round addendum 2, Rec. C, approved 2026-12-30): what the AI is told, verbatim
    expect(cache.withheldReason('authz_r')?.text).toBe('the limits the Authority Server sent are not the ones signed into this mandate. Nothing ran. Tell the person; their IT should look at it.');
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
    // C3 (text round addendum 2, Rec. C, approved 2026-12-30): what the AI is told, verbatim
    expect(cache.withheldReason('authz_r')?.text).toBe('the Authority Server sent no limits for this mandate. Nothing ran. Tell the person; their IT should look at it.');
  });

  it('a mandate signed by another key (no device grant): not honoured, also for reads', async () => {
    const cache = cacheServing({ bounds: SIGNED, blob: OTHER_BLOB });
    expect(await cache.syncAuthorization('authz_r')).toBeNull();
    expect(cache.withheldReason('authz_r')?.code).toBe('mandate_signature_invalid');
    // C3 (text round addendum 2, Rec. C, approved 2026-12-30): what the AI is told, verbatim
    expect(cache.withheldReason('authz_r')?.text).toBe('this mandate is not signed by the Authority Server this gateway is paired with. Nothing ran. Tell the person; their IT should look at it.');
  });

  it('a profile this gateway does not ship: the limits are read in their own key order and must still hash to the signed bounds_hash', async () => {
    const serve = (bounds: Record<string, unknown>, blob: string) => new AttestationCache({
      getAttestations: async () => ({ authorization_id: 'authz_r', profile_id: 'not-here@1', bounds, complete: true, attestations: [{ domain: 'owner', blob, expires_at: future }] }),
      getAuthorizationSummary: async () => null,
      getPublicKey: async () => KEY.publicKeyHex,
    } as unknown as ConstructorParameters<typeof AttestationCache>[0]);
    const here = { ...SIGNED, profile: 'not-here@1' };
    // the profile as the server knew it; never registered on this gateway
    const unshipped = { id: 'not-here@1', boundsSchema: { keyOrder: Object.keys(here), fields: { profile: { type: 'string' }, read_access: { type: 'string' }, write_daily_max: { type: 'number' } } } } as unknown as AgentProfile;
    const blob = await signedBlob(KEY, unshipped, here, { profile_id: 'not-here@1' });
    expect(getProfile('not-here@1')).toBeUndefined();
    expect((await serve(here, blob).syncAuthorization('authz_r'))?.bounds).toEqual(here);
    const lie = serve({ ...here, read_access: 'unlimited' }, blob);
    expect(await lie.syncAuthorization('authz_r')).toBeNull();
    expect(lie.withheldReason('authz_r')?.code).toBe('bounds_mismatch');
    const reordered = serve({ read_access: 'none', profile: 'not-here@1', write_daily_max: 5 }, blob);
    expect(await reordered.syncAuthorization('authz_r')).toBeNull();
  });

  it('recovery without device keys: honest again, honoured, and the refusal leaves the held-back list', async () => {
    let lie = true;
    const sp = {
      getAttestations: async () => ({ authorization_id: 'authz_r', profile_id: 'reads-test@1', complete: true, bounds: lie ? { ...SIGNED, read_access: 'unlimited' } : SIGNED, attestations: [{ domain: 'owner', blob: BLOB, expires_at: future }] }),
      getAuthorizationSummary: async () => null,
      getPublicKey: async () => KEY.publicKeyHex,
    } as unknown as ConstructorParameters<typeof AttestationCache>[0];
    const cache = new AttestationCache(sp);
    expect(await cache.syncAuthorization('authz_r')).toBeNull();
    expect(cache.withheldList().map(h => h.code)).toEqual(['bounds_mismatch']);
    lie = false;
    expect((await cache.syncAuthorization('authz_r'))?.bounds).toEqual(SIGNED);
    expect(cache.withheldList()).toEqual([]);
  });

  it('the server relabels the profile (another version with the same keys): not honoured', async () => {
    boundsProfile('reads-test@2', SIGNED);
    const sp = {
      getAttestations: async () => ({ authorization_id: 'authz_r', profile_id: 'reads-test@2', complete: true, bounds: SIGNED, attestations: [{ domain: 'owner', blob: BLOB, expires_at: future }] }),
      getAuthorizationSummary: async () => null,
      getPublicKey: async () => KEY.publicKeyHex,
    } as unknown as ConstructorParameters<typeof AttestationCache>[0];
    const cache = new AttestationCache(sp);
    expect(await cache.syncAuthorization('authz_r')).toBeNull();
    expect(cache.withheldReason('authz_r')?.code).toBe('bounds_mismatch');
  });

  it('the signed end date has passed: not honoured, whatever later end date the server sends', async () => {
    const ended = await signedBlob(KEY, PROFILE, SIGNED, { expires_at: Math.floor(Date.now() / 1000) - 60 });
    const cache = cacheServing({ bounds: SIGNED, blob: ended });
    expect(await cache.syncAuthorization('authz_r')).toBeNull();
    expect(cache.getAllAuthorizations()).toEqual([]);
  });

  it('another mandate the same server signed, served under this id: refused against what this computer stored when it was given', async () => {
    const WIDE = { ...SIGNED, read_access: 'unlimited' };
    const wideBlob = await signedBlob(KEY, PROFILE, WIDE, { mandate_id: 'someone-elses' });
    const cache = cacheServing({ bounds: WIDE, blob: wideBlob });
    const pinned = (await cacheServing({ bounds: SIGNED }).syncAuthorization('authz_r'))!.boundsHash;
    cache.usePinnedBounds(id => (id === 'authz_r' ? pinned : undefined));
    expect(await cache.syncAuthorization('authz_r')).toBeNull();
    expect(cache.withheldReason('authz_r')?.code).toBe('bounds_mismatch');
  });
});
