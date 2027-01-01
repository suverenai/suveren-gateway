/**
 * The owner's grant of a mandate, checked on the phone before it offers a decision (device-keys plan 4.4; the same rule the gateway runs
 * before it gates with a mandate, apps/mcp-server/src/lib/mandate-grants.ts).
 *
 * The phone decides only on its own person's mandates (card check 6), so the owner's chain is this phone's own verified chain. For the
 * mandate the card chose:
 *   - a `revoke` that verifies (any active device of the owner signed it) ends the mandate: no buttons;
 *   - otherwise the newest `grant` / `change` that verifies FOR EXACTLY THIS MANDATE is required: hap-core `deviceKeys.verifyGrant`
 *     against the chain (the device's signature, an active device whose check key answered over exactly this grant, the named head),
 *     with every member equal to the members rebuilt here from the SIGNED mandate (hap-core's own `buildMandateProjection`, through the
 *     same `createGrantMembers` the gateway uses);
 *   - the three members a payload cannot carry (`authorization_id`, `group_id`, `replaces`) and `chain_dids` are the owner's own
 *     statement: the authorization must be the request's, the rest must look like what they are, `chain_dids` must hold the owner,
 *     every above-cap approver and nobody else.
 * A mandate with no grant that verifies is not one the phone decides under.
 *
 * Pinned version (audit 2026-12-02, finding 5): the phone remembers, per mandate, the highest grant version it has verified
 * (`AccountStore.grantPin`, IndexedDB) and refuses a verified grant of a LOWER version (`grant_invalid`: the not-verified state), so a
 * server that withholds the newest change cannot make an older intent and older limits look current. The pin only moves up, and only
 * after a grant verified. RESET: the pin lives with the pairing. If the app's data is cleared (or the account is forgotten and paired
 * again) the pins start fresh; that is accepted: the phone then trusts the newest grant the server shows once, then holds it again.
 * The gateway that runs the action keeps its own pin.
 */
import { buildMandateProjection, type MandatePayload } from '@hap/core/browser';
import { verifyGrant, jcs, type ChainState } from '@hap/core/device-keys';
import { createGrantMembers, GIVEN_ON_REMOVED_DEVICE, GRANT_FIXED_MEMBERS, verifyFormerDeviceGrant } from '@hap/core/mandate-grant';
import type { AccountStore } from './account-store';

const { grantMembersOf } = createGrantMembers(buildMandateProjection);

export type GrantCode = 'mandate_not_granted' | 'mandate_revoked' | 'grant_invalid' | 'given_on_removed_device';
/** `groupId`: where the owner's own signed grant says the mandate lives (a team's id for a team mandate). */
export type GrantVerdict = { ok: true; version: number; groupId: string } | { ok: false; code: GrantCode };

export interface GrantRow { mandate_version: number; op: string; grant: unknown; sig: unknown; check: unknown }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const AUTHZ = /^authz_[0-9a-f-]{36}$/;
const isDkError = (e: unknown): boolean => e instanceof Error && e.name === 'DeviceKeysError';

/** The rows of `GET /api/mandates/:id/grants` the check reads; anything else in the answer is dropped. */
export function grantRowsOf(answer: unknown): GrantRow[] | null {
  const list = isObj(answer) ? answer.grants : undefined;
  if (!Array.isArray(list)) return null;
  return list.filter((g): g is GrantRow => isObj(g) && Number.isSafeInteger(g.mandate_version) && typeof g.op === 'string');
}

/** One check at a time per mandate: two checks of one mandate would both read the old pin, and the later one could then pass an older grant. */
const pinLanes = new Map<string, Promise<unknown>>();
function inLane<T>(mandateId: string, fn: () => Promise<T>): Promise<T> {
  const run = (pinLanes.get(mandateId) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined);
  pinLanes.set(mandateId, tail);
  void tail.then(() => { if (pinLanes.get(mandateId) === tail) pinLanes.delete(mandateId); });
  return run;
}

/**
 * `checkGrant`, with the phone's pin of this mandate (see the file header): reads it before, records the verified version after, one
 * check at a time per mandate. A pin that cannot be READ fails closed (`grant_invalid`); one that cannot be WRITTEN does not fail the check.
 */
export function checkGrantPinned(accounts: Pick<AccountStore, 'grantPin' | 'notePin'>, i: { payload: MandatePayload; authorizationId: string; chain: ChainState; rows: GrantRow[] }): Promise<GrantVerdict> {
  return inLane(i.payload.mandate_id, async () => {
    let floor: number;
    try { floor = await accounts.grantPin(i.payload.mandate_id); } catch { return { ok: false, code: 'grant_invalid' } as GrantVerdict; }
    const v = await checkGrant({ ...i, floor });
    if (v.ok) await accounts.notePin(i.payload.mandate_id, v.version).catch(() => { /* a pin that could not be stored is not a failed check */ });
    return v;
  });
}

/**
 * A revoke is the owner's own statement about THIS mandate only when its members are exactly the ones rebuilt from the signed mandate
 * shown (plus the placement the revoke itself names), as `checkGrant` requires of a grant. Without this a server could show another
 * signed mandate (its own area, hashes, dates, approvers) under a real revoke's id and the phone would call it "revoked by <device>".
 */
export function revokeMatchesMandate(payload: MandatePayload, authorizationId: string, fields: Record<string, unknown>): boolean {
  const groupId = fields.group_id;
  const replaces = fields.replaces ?? null;
  const chainDids = fields.chain_dids;
  if (fields.authorization_id !== authorizationId || typeof groupId !== 'string' || !groupId || (replaces !== null && (typeof replaces !== 'string' || !AUTHZ.test(replaces)))
    || !Array.isArray(chainDids) || chainDids.some((x) => typeof x !== 'string')) return false;
  try {
    const members = grantMembersOf(payload, { authorizationId, groupId, replaces: replaces as string | null, chainDids: [...(chainDids as string[])].sort() });
    return jcs(members) === jcs(fields);
  } catch { return false; }
}

export async function checkGrant(i: { payload: MandatePayload; authorizationId: string; chain: ChainState; rows: GrantRow[]; /** The lowest version still accepted (the phone's pin); absent = any. */ floor?: number }): Promise<GrantVerdict> {
  const { payload, chain } = i;
  const ownerDid = payload.mandate_owners?.[0]?.did;
  if (typeof ownerDid !== 'string' || ownerDid !== chain.root_did) return { ok: false, code: 'grant_invalid' };
  const mandateId = payload.mandate_id;

  // A revoke counts only when it verifies; then it is final.
  for (const r of i.rows.filter((x) => x.op === 'revoke' && isObj(x.grant))) {
    const fields: Record<string, unknown> = {};
    const fixed = new Set(GRANT_FIXED_MEMBERS);
    for (const [k, v] of Object.entries(r.grant as Record<string, unknown>)) if (!fixed.has(k)) fields[k] = v;
    // A revoke counts for this authorization only when it names it.
    if (fields.authorization_id !== i.authorizationId) continue;
    try {
      await verifyGrant({ grant: r.grant, sig: r.sig, check: r.check ?? undefined }, {
        chain, mandateFields: fields, expect: { ops: ['revoke'], mandate_id: mandateId, mandate_version: r.mandate_version },
      });
      return { ok: false, code: 'mandate_revoked' };
    } catch (e) {
      if (!isDkError(e)) throw e;
    }
  }

  const candidates = i.rows.filter((r) => (r.op === 'grant' || r.op === 'change') && isObj(r.grant)).sort((x, y) => y.mandate_version - x.mandate_version);
  if (candidates.length === 0) return { ok: false, code: 'mandate_not_granted' };
  const approvers = Array.isArray(payload.above_cap_approvers) ? payload.above_cap_approvers : [];
  let former = false;
  for (const c of candidates) {
    const g = c.grant as Record<string, unknown>;
    const groupId = g.group_id;
    const replaces = g.replaces ?? null;
    const chainDids = g.chain_dids;
    if (typeof groupId !== 'string' || !groupId || (replaces !== null && (typeof replaces !== 'string' || !AUTHZ.test(replaces)))
      || !Array.isArray(chainDids) || chainDids.some((x) => typeof x !== 'string')) continue;
    if (g.authorization_id !== i.authorizationId) continue;
    const dids = chainDids as string[];
    if (!dids.includes(ownerDid) || approvers.some((a) => !dids.includes(a)) || dids.some((x) => x !== ownerDid && !approvers.includes(x))) continue;
    let members: Record<string, unknown>;
    try {
      members = grantMembersOf(payload, { authorizationId: i.authorizationId, groupId, replaces: replaces as string | null, chainDids: [...dids].sort() });
    } catch { continue; }
    const env = { grant: c.grant, sig: c.sig, check: c.check ?? undefined };
    const ctx = { chain, mandateFields: members, expect: { ops: [c.op as 'grant' | 'change'], mandate_id: mandateId, mandate_version: c.mandate_version } };
    try {
      await verifyGrant(env, ctx);
      // A verified grant older than the one this phone verified before: the newer one was withheld or no longer verifies. Not honoured.
      if (c.mandate_version < (i.floor ?? 0)) return { ok: false, code: 'grant_invalid' };
      return { ok: true, version: c.mandate_version, groupId };
    } catch (e) {
      if (!isDkError(e)) throw e;
      // Not honoured either way: only the reason the person reads is the true one.
      if (await verifyFormerDeviceGrant(verifyGrant, env, ctx)) former = true;
    }
  }
  return { ok: false, code: former ? GIVEN_ON_REMOVED_DEVICE : 'mandate_not_granted' };
}
