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
import { checkGrant, grantRowsOf } from './grant-check';
import type { MandatePayload } from '@hap/core/browser';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface MandateIntentDeps { api: AsApi; session: DeviceSession; accounts: AccountStore; keys: DeviceKeyStore; now: () => number }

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
    const signed = (full as unknown as { gate_content_hashes?: { intent?: unknown } }).gate_content_hashes?.intent;
    if (typeof signed !== 'string' || !signed) return null;

    // grant: the owner's grant of this mandate verifies on this phone's chain; it names the version of the body
    const g = await d.api.grants(full.mandate_id, bearer);
    const rows = g.ok ? grantRowsOf(g.data) : null;
    if (!rows || rows.length === 0) return null;
    const verdict = await checkGrant({ payload: full, authorizationId, chain: s.chain, rows });
    if (!verdict.ok) return null;

    // body: this phone's own wrap of that version
    const b = await d.api.mandateBodies(full.mandate_id, bearer);
    if (!b.ok) return null;
    const row = (Array.isArray(b.data.bodies) ? b.data.bodies : []).find((x) => isObj(x) && x.mandate_id === full!.mandate_id && x.mandate_version === verdict.version);
    if (!isObj(row) || !isObj(row.device_key)) return null;
    const content = await openSealedObject(row.ciphertext, row.device_key, d.keys);
    if ((content.v !== 1 && content.v !== 2) || content.mandate_id !== full.mandate_id || content.mandate_version !== verdict.version) return null;
    const intent = content.intent;
    if (typeof intent !== 'string' || intent.length === 0 || intent.length > 20_000) return null;

    // hash: what was opened is what the person signed
    if (computeIntentHash(intent) !== signed) return null;
    return intent;
  } catch {
    return null;
  }
}
