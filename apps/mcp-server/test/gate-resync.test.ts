/**
 * The re-sync on a gateway WITHOUT device keys (recheck R4 F2, review of PR #408): there is no owner grant, so the only proof is
 * the paired Authority Server's signature. A server's unsigned answers never delete the stored intent, and never shorten the
 * signed end date that later lets the re-sync remove it.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttestationCache } from '../src/lib/attestation-cache';
import { GateStore } from '../src/lib/gate-store';
import { resyncStoredGates } from '../src/lib/gate-resync';
import { asKey, boundsProfile, signedBlob } from './helpers/signed-mandate';

const KEY = asKey();
const OTHER = asKey();
const BOUNDS = { profile: 'resync-test@1' };
const PROFILE = boundsProfile('resync-test@1', BOUNDS);
const ID = 'authz_r';
const nowSec = () => Math.floor(Date.now() / 1000);
let GOOD = '';
let FORGED_EARLY = '';   // signed by another key, says it ended at t=1
let GOOD_END = 0;
let ENDED = '';   // signed by the paired key, its signed end yesterday
beforeAll(async () => {
  GOOD_END = nowSec() + 3600;
  GOOD = await signedBlob(KEY, PROFILE, BOUNDS, { expires_at: GOOD_END, mandate_owners: [{ did: 'did:key:z6MkOwner' }] });
  FORGED_EARLY = await signedBlob(OTHER, PROFILE, BOUNDS, { expires_at: 1 });
  ENDED = await signedBlob(KEY, PROFILE, BOUNDS, { expires_at: nowSec() - 86_400 });
});
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function world() {
  const served: { answer: 'good' | 'forged' | 'unknown' | 'revoked' | 'ended' } = { answer: 'good' };
  const sp = {
    getAttestations: async () => {
      if (served.answer === 'unknown') return { authorization_id: ID, mandates: [], attestations: [], complete: false };
      const blob = served.answer === 'forged' ? FORGED_EARLY : served.answer === 'ended' ? ENDED : GOOD;
      return { authorization_id: ID, profile_id: 'resync-test@1', bounds: BOUNDS, complete: true, revoked: served.answer === 'revoked', attestations: [{ domain: 'owner', blob, expires_at: nowSec() + 3600 }] };
    },
    getAuthorizationSummary: async () => null,
    getPublicKey: async () => KEY.publicKeyHex,
  } as unknown as ConstructorParameters<typeof AttestationCache>[0];
  const cache = new AttestationCache(sp);
  const dir = mkdtempSync(join(tmpdir(), 'gate-resync-nodk-'));
  dirs.push(dir);
  const gates = new GateStore(dir);
  gates.set(ID, { authorizationId: ID, path: ID, profileId: 'resync-test@1', gateContent: { intent: 'keep me' }, storedAt: new Date().toISOString() });
  const run = () => resyncStoredGates({
    cache, gates, log: () => {},
    setGateContent: (g, auth) => gates.set(g.authorizationId, { ...g, ...(auth.signedExpiresAt !== undefined ? { expiresAt: auth.signedExpiresAt } : {}) }),
  });
  return { served, cache, gates, run };
}

describe('the re-sync without device keys', () => {
  it('a blob not signed by the paired server cannot move the stored end date; a later "unknown" then keeps the gate', async () => {
    const w = world();
    expect(await w.run()).toMatchObject({ synced: 1 });
    expect(w.gates.get(ID)?.expiresAt).toBe(GOOD_END);
    w.served.answer = 'forged';
    await w.run();
    expect(w.gates.get(ID)?.expiresAt).toBe(GOOD_END);
    w.served.answer = 'unknown';
    expect(await w.run()).toMatchObject({ orphaned: 0, kept: 1 });
    expect(w.gates.get(ID)?.gateContent.intent).toBe('keep me');
  });

  it('kept is reported on every re-sync, not only the first (a sign-in already ran one)', async () => {
    const w = world();
    await w.run();
    w.served.answer = 'unknown';
    expect(await w.run()).toMatchObject({ kept: 1 });
    expect(await w.run()).toMatchObject({ kept: 1 });
    expect(w.cache.withheldReason(ID)?.code).toBe('mandate_unknown_at_server');
    // C1 (text round addendum 2, approved 2026-12-30): what the AI is told, verbatim
    expect(w.cache.withheldReason(ID)?.text).toBe('the server does not know this mandate any more. It cannot be used. If the person still wants it, they give it again on the Mandates page.');
  });

  it('the kept entry names the owner and the mandate it knew', async () => {
    const w = world();
    await w.run();
    w.served.answer = 'unknown';
    await w.run();
    expect(w.cache.withheldList()).toEqual([{ authorizationId: ID, code: 'mandate_unknown_at_server', profileId: 'resync-test@1', ownerDid: 'did:key:z6MkOwner', mandateId: 'mandate-test' }]);
  });

  it('an unsigned "revoked": kept, and the 5-minute re-check does not drop the hold in between', async () => {
    const w = world();
    await w.run();
    w.served.answer = 'revoked';
    expect(await w.run()).toMatchObject({ orphaned: 0, kept: 1 });
    expect(w.cache.withheldReason(ID)?.code).toBe('mandate_ended_at_server');
    // C2 (text round addendum 2, approved 2026-12-30): what the AI is told, verbatim
    expect(w.cache.withheldReason(ID)?.text).toBe('this mandate has ended. It cannot be used. If the person still wants it, they give it again.');
    await w.cache.recheckAll();
    expect(w.cache.withheldReason(ID)?.code).toBe('mandate_ended_at_server');
    expect(w.cache.getAuthorization(ID)).toBeNull();
  });

  it('the server knows it again (signed by the paired key): honoured, the hold is gone', async () => {
    const w = world();
    await w.run();
    w.served.answer = 'unknown';
    await w.run();
    w.served.answer = 'good';
    expect(await w.run()).toMatchObject({ synced: 1 });
    expect(w.cache.withheldReason(ID)).toBeUndefined();
    expect(w.cache.getAuthorization(ID)?.authorizationId).toBe(ID);
  });

  it('the SIGNED end date has passed (the server sends a later plain one): a verified ending, the gate goes, also with no stored end date', async () => {
    const w = world();
    w.served.answer = 'ended';
    expect(w.gates.get(ID)?.expiresAt).toBeUndefined();
    expect(await w.run()).toMatchObject({ orphaned: 1 });
    expect(w.gates.get(ID)).toBeNull();
  });
});
