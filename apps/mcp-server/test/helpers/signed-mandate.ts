/**
 * Mandates the Authority Server really signed, for tests of the cache (recheck R4 F1): the gateway now takes a mandate's limits
 * only when they hash to the signed bounds_hash and (without a device grant) the blob verifies under the paired server's key. A
 * blob with `signature: 'sig'` or a made-up hash no longer reaches the code paths these tests mean.
 */
import { computeBoundsHash, encodeMandateBlob, registerProfile, signMandate, type AgentProfile, type MandatePayload } from '@hap/core';
import { testReceiptKeypair, type TestReceiptKeypair } from './real-receipt';

export type AsKey = TestReceiptKeypair;
export const asKey = (): AsKey => testReceiptKeypair();

/** A profile whose bounds are exactly these keys (numbers or strings), registered under `id`. */
export function boundsProfile(id: string, bounds: Record<string, string | number>): AgentProfile {
  const keyOrder = Object.keys(bounds);
  const profile = {
    id, version: '1', description: 'test',
    boundsSchema: { keyOrder, fields: Object.fromEntries(keyOrder.map(k => [k, { type: typeof bounds[k] === 'number' ? 'number' : 'string', required: true }])) },
  } as unknown as AgentProfile;
  registerProfile(id, profile);
  return profile;
}

/** The bounds_hash these limits have under this profile. */
export const boundsHashOf = (profile: AgentProfile, bounds: Record<string, string | number>): string => computeBoundsHash(bounds, profile);

/** A blob the key signed, with `bounds_hash` computed from `bounds` unless the payload names one. */
export async function signedBlob(key: AsKey, profile: AgentProfile, bounds: Record<string, string | number>, payload: Record<string, unknown> = {}): Promise<string> {
  const full = {
    version: '0.7', mandate_id: 'mandate-test', profile_id: profile.id, profile_hash: `sha256:${'1'.repeat(64)}`, commitment_mode: 'automatic',
    issued_at: Math.floor(Date.now() / 1000), expires_at: Math.floor(Date.now() / 1000) + 3600, bounds_hash: boundsHashOf(profile, bounds),
    scope_hash: `sha256:${'3'.repeat(64)}`, gate_content_hashes: { intent: `sha256:${'5'.repeat(64)}` },
    ...payload, issuer: key.issuer,
  } as unknown as MandatePayload;
  return encodeMandateBlob(await signMandate(full, key.privateKeyRaw));
}
