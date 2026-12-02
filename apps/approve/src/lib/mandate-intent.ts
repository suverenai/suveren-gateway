/**
 * The intent of one of this person's mandates, for the phone (Mandates page, and "Covered by" on a request card).
 *
 * For a mandate given with device keys the Authority Server stores the sealed body (scope and intent), encrypted to every active
 * device of the owner (`GET /api/mandates/:id/body`, a wrap for this phone's own key). The server never holds it in the clear and
 * its word decides nothing, so before anything is shown:
 *
 *   mandate   the signed mandate verifies under the pinned Authority Server key, and this person owns it
 *   grant     the owner's grant of exactly that mandate verifies against THIS phone's chain (grant-check.ts), which also fixes the
 *             version of the body that belongs to it
 *   body      the body opens with this phone's own key, names exactly this mandate and version
 *   hash      `computeIntentHash(intent)` equals `gate_content_hashes.intent` of the signed mandate (hap-core, as in give-hashes.ts)
 *
 * The body is `{v, mandate_id, mandate_version, scope, intent}` and, since 0.51.2, an optional `title` (string, at most 200 characters,
 * sealed by the computer). `scope` is returned unchecked here: it is shown only after `verifiedScope` (mandate-scope.ts) matched it to
 * the signed `scope_hash` with the hash-checked area. `title` is shown only when this body passed the intent-hash check above: the server
 * cannot read the intent, so it cannot make a body that passes with another title. A body without `title` is as valid as before.
 *
 * Anything else — no body (a mandate given before device keys), no wrap for this phone, a hash that does not match — resolves
 * null: nothing is shown, and nothing from the server is shown in its place.
 */
import { computeIntentHash } from '@hap/core';
import type { AsApi } from './as-api';
import type { DeviceSession } from './session';
import type { AccountStore } from './account-store';
import type { DeviceKeyStore } from './key-store';
import { openSealedObject } from './content';
import { verifyMandateBlob } from './mandate-check';
import { checkGrantPinned, grantRowsOf } from './grant-check';
import type { MandatePayload } from '@hap/core/browser';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface MandateIntentDeps { api: AsApi; session: DeviceSession; accounts: AccountStore; keys: DeviceKeyStore; now: () => number }

/** What an opened body that matched the signed intent hash holds. `scope` still has to match `scope_hash` before it is shown. */
export interface OpenedBody { intent: string; scope: Record<string, unknown> | null; title?: string }

/** Longest title the gateway seals. */
export const BODY_TITLE_MAX = 200;

/**
 * This phone's own wrap of the body of exactly `version`, opened and checked against the signed intent hash. Null for anything else.
 * Never throws.
 */
export async function openMandateBody(d: { api: AsApi; keys: DeviceKeyStore }, bearer: string, full: MandatePayload, version: number, prefetched?: Awaited<ReturnType<AsApi['mandateBodies']>> | null | Promise<Awaited<ReturnType<AsApi['mandateBodies']>> | null>): Promise<OpenedBody | null> {
  try {
    const signed = (full as unknown as { gate_content_hashes?: { intent?: unknown } }).gate_content_hashes?.intent;
    if (typeof signed !== 'string' || !signed) return null;
    const b = prefetched !== undefined ? await prefetched : await d.api.mandateBodies(full.mandate_id, bearer);
    if (!b || !b.ok) return null;
    const row = (Array.isArray(b.data.bodies) ? b.data.bodies : []).find((x) => isObj(x) && x.mandate_id === full.mandate_id && x.mandate_version === version);
    if (!isObj(row) || !isObj(row.device_key)) return null;
    const content = await openSealedObject(row.ciphertext, row.device_key, d.keys);
    if ((content.v !== 1 && content.v !== 2) || content.mandate_id !== full.mandate_id || content.mandate_version !== version) return null;
    const intent = content.intent;
    if (typeof intent !== 'string' || intent.length === 0 || intent.length > 20_000) return null;
    // hash: what was opened is what the person signed
    if (computeIntentHash(intent) !== signed) return null;
    const t = typeof content.title === 'string' ? content.title.trim() : '';
    return { intent, scope: isObj(content.scope) ? content.scope : null, ...(t && t.length <= BODY_TITLE_MAX ? { title: t } : {}) };
  } catch {
    return null;
  }
}

export async function readMandateIntent(d: MandateIntentDeps, authorizationId: string): Promise<string | null> {
  try {
    const s = d.session.current();
    const bearer = d.session.bearer();
    const account = await d.accounts.read();
    if (!s || !bearer || !account) return null;

    // mandate: the newest signed mandate of this authorization that verifies, owned by this person
    const m = await d.api.mandates(authorizationId, bearer);
    if (!m.ok || m.data.revoked) return null;
    let full: MandatePayload | null = null;
    for (const e of Array.isArray(m.data.mandates) ? m.data.mandates : []) {
      if (!isObj(e) || typeof e.blob !== 'string') continue;
      const v = await verifyMandateBlob(e.blob, account.as_key, d.now());
      if (v.ok && (!full || v.full.issued_at > full.issued_at)) full = v.full;
    }
    if (!full || full.mandate_owners?.[0]?.did !== account.root_did) return null;

    // grant: the owner's grant of this mandate verifies on this phone's chain; it names the version of the body
    const g = await d.api.grants(full.mandate_id, bearer);
    const rows = g.ok ? grantRowsOf(g.data) : null;
    if (!rows || rows.length === 0) return null;
    const verdict = await checkGrantPinned(d.accounts, { payload: full, authorizationId, chain: s.chain, rows });
    if (!verdict.ok) return null;

    return (await openMandateBody(d, bearer, full, verdict.version))?.intent ?? null;
  } catch {
    return null;
  }
}
