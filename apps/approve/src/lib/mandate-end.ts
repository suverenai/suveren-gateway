/**
 * Ending a mandate on the phone (device-keys plan 4.4 "Who signs": a `revoke` may be signed by any active device, without a check;
 * mockup B2, DEC-88). Final: a revoked mandate stays revoked.
 *
 * The list is this person's own authorizations (`GET /api/mandates/mine`), each checked the way a card is: the signed mandate under the
 * pinned Authority Server key, the owner is this person, and the newest grant of exactly that mandate verifies against THIS phone's
 * chain (grant-check.ts). Only those are offered. The revoke names the members of that verified grant (what the owner granted, not what
 * the Authority Server says) and is signed with the phone's device key; no touch (S13 screen 4: "You do not need your touch").
 */
import { profileIdentity } from '@suveren/approval-card/lib/profile-identity';
import {
  b64uEncode, buildGrant, randomBytes, signedBytes, verifyGrant, verifyReceipt, type MandateGrant,
} from '@hap/core/device-keys';
import { GRANT_FIXED_MEMBERS } from '@hap/core/mandate-grant';
import type { MandatePayload } from '@hap/core/browser';
import { Driver } from './driver';
import { verifyMandateBlob } from './mandate-check';
import { checkGrantPinned, grantRowsOf, revokeMatchesMandate } from './grant-check';
import { openMandateBody } from './mandate-intent';
import type { DeviceKeyStore } from './key-store';
import type { AsApi } from './as-api';
import type { AccountStore } from './account-store';
import type { DeviceSession } from './session';
import { errorText } from '../texts';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface OwnMandate {
  authorizationId: string;
  mandateId: string;
  version: number;
  title: string;
  expiresAt: number;
  /** When the Authority Server signed it (seconds): the page's "signed <date>". */
  issuedAt?: number;
  /** The area of the signed mandate and the hashes it signed: what a limit shown from the list is checked against (mandate-limits.ts). */
  profileId?: string;
  profileHash?: string;
  boundsHash?: string;
  /** The signed `scope_hash`: the sealed scope below is shown only when it hashes to this (mandate-scope.ts). */
  scopeHash?: string;
  /** The scope of the opened sealed body, NOT yet checked against `scopeHash` (needs the checked area); absent when no body opened. */
  sealedScope?: Record<string, unknown> | null;
  /** The signed mandate names approvers other than its owner (a team's mandate); false says nothing: a team mandate may have none. */
  team?: boolean;
  /** The commitment of the signed mandate (`review` / `automatic` / `review_above_cap`): the badge in the list. */
  mode: string | null;
  /** The title the computer sealed into the body (opened and checked with the intent); absent without one. */
  sealedTitle?: string;
  /** The members of the newest verified grant: what the revoke names. */
  fields: Record<string, unknown>;
  /** The device of this chain that gave that grant, when it is not this phone (the notice "given on …", mockup F2); else null. */
  givenOn: string | null;
  /** The key id of the device that gave it (this phone's own included): what stops when that device is removed. */
  givenByKey?: string;
  givenAt: number | null;
  /**
   * On-hold mockup v2, case 2: given on THIS phone at least 10 minutes ago (and within the last day), and none of the person's
   * computers has answered with a receipt that verifies: that computer's name. Null otherwise.
   */
  notReceivedBy?: string | null;
  /** When this phone gave it (seconds), for "Given N minutes ago"; set together with `notReceivedBy`. */
  givenHereAt?: number | null;
}

/**
 * A mandate of this person the phone cannot honour after its own check (On-hold mockup v2): the check's code, mapped by the shared
 * `heldReason`. Only own mandates whose signed copy verifies under the pinned Authority Server key; anything else says nothing.
 */
export interface HeldOwn { authorizationId: string; title: string; profileName: string; code: string }

/** How long after the phone's own give the "not received yet" note may appear (mockup v2, case 2: a proposal). */
export const NOT_RECEIVED_NOTE_AFTER_S = 600;

/**
 * A mandate of this person that the Authority Server lists as ended (Revoked tab). What the phone verified of it: the signed mandate
 * (pinned key, this person owns it) and either a revoke that verifies against this phone's chain (`end` set: which device, when) or,
 * without one, the person's own grant of it on the chain (`end` null: only the Authority Server says it is ended).
 */
export interface EndedOwn {
  authorizationId: string;
  title: string;
  profileId: string;
  profileHash: string;
  boundsHash?: string;
  scopeHash?: string;
  team?: boolean;
  mode: string | null;
  expiresAt: number;
  issuedAt: number;
  end: { by: string; at: number } | null;
}

export interface EndDeps { keys: DeviceKeyStore; api: AsApi; accounts: AccountStore; session: DeviceSession; now: () => number }

/** How many mandates are read and verified side by side. */
export const READ_CONCURRENCY = 6;

/** `fn` over `items` with at most `limit` running at once; the results keep the order of `items`. A rejection of `fn` rejects the whole. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** A mandate whose signed end date has passed (Expired tab): what the phone verified of it (signed mandate, owner, the person's own grant on the chain). */
export type ExpiredOwn = Omit<EndedOwn, 'end'>;

/** The signed mandate names approvers other than its owner: a team's mandate. Otherwise nothing signed says where it applies. */
const teamOf = (full: MandatePayload, ownerDid: string): boolean => (Array.isArray(full.above_cap_approvers) ? full.above_cap_approvers : []).some((a) => a !== ownerDid);

type Outcome = { item?: OwnMandate; ended?: EndedOwn; expired?: ExpiredOwn; held?: HeldOwn };

/**
 * This person's mandates the phone can end: each one checked (the file header). The mandates are read and verified side by side
 * (at most {@link READ_CONCURRENCY} at a time, each one's own reads in the same order as before); the checks are the same. `only: 'active'`
 * (the badge and the End screen) skips the ended and expired ones and the sealed bodies.
 */
export async function readOwnMandates(d: EndDeps, opts: { only?: 'active' } = {}): Promise<{ ok: true; items: OwnMandate[]; ended: EndedOwn[]; expired: ExpiredOwn[]; held: HeldOwn[]; list: unknown[] } | { ok: false; code: string }> {
  const s = d.session.current();
  const bearer = d.session.bearer();
  const account = await d.accounts.read();
  if (!s || !bearer || !account) return { ok: false, code: 'session_ended' };
  const mine = await d.api.mine(bearer);
  if (!mine.ok) return { ok: false, code: mine.status === 401 ? 'session_ended' : mine.code };
  const list = Array.isArray(mine.data.mandates) ? mine.data.mandates : [];
  const ctx: ReadCtx = { chain: s.chain, rootDid: account.root_did, keyId: account.key_id, bearer, asKey: account.as_key };
  // The gateway's Mandates page title: the mandate's own title, else the area's display name (the shared profileIdentity fallback chain).
  const outcomes = await mapLimit(list, READ_CONCURRENCY, async (row): Promise<Outcome | null> => {
    if (!isObj(row) || typeof row.authorization_id !== 'string') return null;
    if (row.status === 'revoked') {
      if (opts.only === 'active') return null;
      const ended = await endedMandate(d, row, ctx);
      return ended ? { ended } : null;
    }
    if (row.status === 'expired') {
      if (opts.only === 'active') return null;
      const expired = await expiredMandate(d, row, ctx);
      return expired ? { expired } : null;
    }
    return activeMandate(d, row, ctx, opts.only !== 'active');
  });
  const items: OwnMandate[] = [];
  const ended: EndedOwn[] = [];
  const expired: ExpiredOwn[] = [];
  const held: HeldOwn[] = [];
  for (const o of outcomes) {
    if (!o) continue;
    if (o.item) items.push(o.item);
    if (o.ended) ended.push(o.ended);
    if (o.expired) expired.push(o.expired);
    if (o.held) held.push(o.held);
  }
  items.sort((a, b) => a.expiresAt - b.expiresAt);
  return { ok: true, items, ended, expired, held, list };
}

/**
 * The list's title for a mandate, else the name of its area. The area is the SIGNED mandate's (`signedProfileId`), never the list's
 * `profileId`, which is the Authority Server's word; on the phone `profileIdentity` names it from the checked catalog only.
 */
const titleOf = (row: Record<string, unknown>, signedProfileId: string): string => (typeof row.title === 'string' && row.title.trim() ? row.title.trim() : profileIdentity(signedProfileId).name);

interface ReadCtx { chain: import('@hap/core/device-keys').ChainState; rootDid: string; keyId: string; bearer: string; asKey: Parameters<typeof verifyMandateBlob>[1] }

/** The newest of an authorization's signed mandates that verifies (`at`: the time it is verified at; 0 reads a mandate past its end). The blobs are verified side by side. */
async function newestVerified(d: EndDeps, authorizationId: string, ctx: ReadCtx, at: number): Promise<{ full: MandatePayload | null; revoked: boolean } | null> {
  const m = await d.api.mandates(authorizationId, ctx.bearer);
  if (!m.ok) return null;
  const blobs = (Array.isArray(m.data.mandates) ? m.data.mandates : []).filter((e): e is Record<string, unknown> & { blob: string } => isObj(e) && typeof e.blob === 'string');
  const verdicts = await Promise.all(blobs.map((e) => verifyMandateBlob(e.blob, ctx.asKey, at)));
  let full: MandatePayload | null = null;
  for (const v of verdicts) if (v.ok && (!full || v.full.issued_at > full.issued_at)) full = v.full;
  return { full, revoked: Boolean(m.data.revoked) };
}

async function activeMandate(d: EndDeps, row: Record<string, unknown>, ctx: ReadCtx, withBody: boolean): Promise<Outcome | null> {
  const authorizationId = row.authorization_id as string;
  const read = await newestVerified(d, authorizationId, ctx, d.now());
  if (!read || read.revoked) return null;
  const full = read.full;
  if (!full || full.mandate_owners?.[0]?.did !== ctx.rootDid) return null;
  // The grants and the sealed bodies of the mandate are asked at the same time: the body is only used when the grant verifies.
  const bodiesRead = withBody ? d.api.mandateBodies(full.mandate_id, ctx.bearer).catch(() => null) : null;
  const g = await d.api.grants(full.mandate_id, ctx.bearer);
  const rows = g.ok ? grantRowsOf(g.data) : null;
  if (!rows) return null;
  const rowTitle = titleOf(row, full.profile_id);
  const heldAs = (code: string): Outcome => ({ held: { authorizationId, title: rowTitle, profileName: profileIdentity(full.profile_id).name, code } });
  if (rows.length === 0) return heldAs('mandate_not_granted');
  const verdict = await checkGrantPinned(d.accounts, { payload: full, authorizationId, chain: ctx.chain, rows }).catch(() => null);
  if (!verdict) return null;
  if (!verdict.ok) return heldAs(verdict.code);
  const granted = rows.find((r) => r.mandate_version === verdict.version && (r.op === 'grant' || r.op === 'change') && isObj(r.grant));
  if (!granted) return null;
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(granted.grant as Record<string, unknown>)) if (!(GRANT_FIXED_MEMBERS as readonly string[]).includes(k)) fields[k] = v;
  const g0 = granted.grant as Record<string, unknown>;
  const by = typeof g0.key_id === 'string' && g0.key_id !== ctx.keyId ? ctx.chain.devices[g0.key_id] ?? null : null;
  // Given here: has a computer taken it in? Asked only between 10 minutes and a day after the give (mockup v2, case 2).
  let notReceivedBy: string | null = null;
  let givenHereAt: number | null = null;
  const at = typeof g0.granted_at === 'number' ? g0.granted_at : null;
  const age = at === null ? -1 : d.now() - at;
  const receiptsRead = g0.key_id === ctx.keyId && age >= NOT_RECEIVED_NOTE_AFTER_S && age < 86400 ? d.api.receipts(full.mandate_id, ctx.bearer).catch(() => null) : null;
  const sealed = bodiesRead ? await openMandateBody(d, ctx.bearer, full, verdict.version, bodiesRead) : null;
  if (receiptsRead) {
    const r = await receiptsRead;
    let received = false;
    for (const e of r && r.ok && Array.isArray(r.data.receipts) ? r.data.receipts : []) {
      if (!isObj(e)) continue;
      try { const rec = await verifyReceipt({ receipt: e.receipt, sig: e.sig }, { chain: ctx.chain, grant: g0 as unknown as MandateGrant }); if (ctx.chain.devices[rec.key_id]?.kind === 'gateway') { received = true; break; } } catch { /* counts for nothing */ }
    }
    if (r && r.ok && !received) {
      const computer = Object.values(ctx.chain.devices).find((x) => x.kind === 'gateway' && x.removed_seq == null);
      if (computer) { notReceivedBy = computer.label; givenHereAt = at; }
    }
  }
  return {
    item: {
      authorizationId, mandateId: full.mandate_id, version: verdict.version,
      // The title the computer sealed into the body, else the list's, as before. NOT authenticated (security review F2): it passed only
      // the intent-hash check, so a server that knows the intent text could seal another title. Sealing is off in 0.51.2
      // (SEAL_MANDATE_TITLE); before it is switched on, the title needs a hash in the signed grant members, or must not be called checked.
      title: sealed?.title ?? rowTitle,
      ...(sealed?.title ? { sealedTitle: sealed.title } : {}),
      expiresAt: full.expires_at, issuedAt: full.issued_at,
      profileId: full.profile_id, profileHash: full.profile_hash, boundsHash: full.bounds_hash, scopeHash: full.scope_hash,
      mode: typeof full.commitment_mode === 'string' ? full.commitment_mode : null, fields,
      team: teamOf(full, ctx.rootDid),
      ...(sealed ? { sealedScope: sealed.scope } : {}),
      givenByKey: typeof g0.key_id === 'string' ? g0.key_id : undefined,
      givenOn: by ? by.label : null, givenAt: by && typeof g0.granted_at === 'number' ? g0.granted_at : null,
      notReceivedBy, givenHereAt,
    },
  };
}

/**
 * An expired mandate of this person (Expired tab): listed only when the signed mandate verifies under the pinned key, is this person's,
 * its SIGNED end date has passed (the list's word "expired" is not enough), and the person's own grant of it verifies on this phone's
 * chain (not revoked, not older than the pinned version). Its area is then named by the same checked data as an active one's.
 */
async function expiredMandate(d: EndDeps, row: Record<string, unknown>, ctx: ReadCtx): Promise<ExpiredOwn | null> {
  const authorizationId = row.authorization_id as string;
  const read = await newestVerified(d, authorizationId, ctx, 0);
  if (!read) return null;
  const full = read.full;
  if (!full || full.mandate_owners?.[0]?.did !== ctx.rootDid || full.expires_at > d.now()) return null;
  const g = await d.api.grants(full.mandate_id, ctx.bearer);
  const rows = g.ok ? grantRowsOf(g.data) : null;
  if (!rows) return null;
  const verdict = await checkGrantPinned(d.accounts, { payload: full, authorizationId, chain: ctx.chain, rows }).catch(() => null);
  if (!verdict || !verdict.ok) return null;
  return {
    authorizationId, title: titleOf(row, full.profile_id), profileId: full.profile_id, profileHash: full.profile_hash, boundsHash: full.bounds_hash, scopeHash: full.scope_hash,
    mode: typeof full.commitment_mode === 'string' ? full.commitment_mode : null, expiresAt: full.expires_at, issuedAt: full.issued_at,
    team: teamOf(full, ctx.rootDid),
  };
}

/**
 * An ended mandate of this person (the Revoked tab). Listed only when the signed mandate verifies under the pinned key and is this
 * person's, and the phone can show a reason to believe it was theirs: a revoke that verifies against THIS phone's chain (signed by any
 * active device of it, this phone included), or at least their own verified grant. A row with neither is not listed.
 */
async function endedMandate(
  d: EndDeps, row: Record<string, unknown>, ctx: ReadCtx,
): Promise<EndedOwn | null> {
  const authorizationId = row.authorization_id as string;
  const m = await d.api.mandates(authorizationId, ctx.bearer);
  if (!m.ok) return null;
  let full: MandatePayload | null = null;
  const blobs = (Array.isArray(m.data.mandates) ? m.data.mandates : []).filter((e): e is Record<string, unknown> & { blob: string } => isObj(e) && typeof e.blob === 'string');
  // an ended mandate may be past its end: read who owns it and what it says, the signature still checked
  const verdicts = await Promise.all(blobs.map((e) => verifyMandateBlob(e.blob, ctx.asKey, 0)));
  for (const v of verdicts) if (v.ok && v.full.mandate_owners?.[0]?.did === ctx.rootDid && (!full || v.full.issued_at > full.issued_at)) full = v.full;
  if (!full) return null;
  const mandateId = full.mandate_id;
  const g = await d.api.grants(mandateId, ctx.bearer);
  const rows = g.ok ? grantRowsOf(g.data) : null;
  if (!rows) return null;
  const shown = (end: EndedOwn['end']): EndedOwn => ({
    authorizationId, title: titleOf(row, full!.profile_id), profileId: full!.profile_id, profileHash: full!.profile_hash, boundsHash: full!.bounds_hash, scopeHash: full!.scope_hash,
    mode: typeof full!.commitment_mode === 'string' ? full!.commitment_mode : null, expiresAt: full!.expires_at, issuedAt: full!.issued_at, team: teamOf(full!, ctx.rootDid), end,
  });
  for (const r of rows) {
    if (r.op !== 'revoke' || !isObj(r.grant) || typeof r.mandate_version !== 'number') continue;
    const rg = r.grant as Record<string, unknown>;
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rg)) if (!(GRANT_FIXED_MEMBERS as readonly string[]).includes(k)) fields[k] = v;
    // The revoke must name THIS authorization: a revoke of another one of the same mandate does not end it.
    if (fields.authorization_id !== authorizationId) continue;
    // ... and its members must be the ones rebuilt from THIS signed mandate: a revoke of another payload under the same id ends nothing here.
    if (!revokeMatchesMandate(full, authorizationId, fields)) continue;
    try {
      await verifyGrant({ grant: rg, sig: r.sig, check: r.check ?? undefined }, { chain: ctx.chain, mandateFields: fields, expect: { ops: ['revoke'], mandate_id: mandateId, mandate_version: r.mandate_version } });
    } catch { continue; }
    const by = typeof rg.key_id === 'string' ? ctx.chain.devices[rg.key_id] : undefined;
    if (!by) continue;
    return shown({ by: by.label, at: typeof rg.granted_at === 'number' ? rg.granted_at : 0 });
  }
  // No revoke of the phone's chain: the end is only the Authority Server's word. Listed only when the person's own grant verifies,
  // which is the case when the check finds a revoke-free grant (it answers "revoked" for a verified revoke, handled above).
  const verdict = await checkGrantPinned(d.accounts, { payload: full, authorizationId, chain: ctx.chain, rows }).catch(() => null);
  return verdict && verdict.ok ? shown(null) : null;
}

export type EndState =
  | { step: 'idle' }
  | { step: 'confirm'; item: OwnMandate }
  | { step: 'sending'; item: OwnMandate }
  | { step: 'done'; item: OwnMandate }
  | { step: 'failed'; item: OwnMandate; error: string };

export class EndDriver extends Driver<EndState> {
  constructor(private readonly d: EndDeps) {
    super({ step: 'idle' });
  }

  open(item: OwnMandate): void { this.set({ step: 'confirm', item }); }
  close(): void { this.set({ step: 'idle' }); }

  /** Sign the revoke of the newest verified grant and store it. No touch. */
  async end(): Promise<void> {
    const st = this.get();
    if (st.step !== 'confirm' && st.step !== 'failed') return;
    const item = st.item;
    this.set({ step: 'sending', item });
    const d = this.d;
    try {
      const s = d.session.current();
      const bearer = d.session.bearer();
      const account = await d.accounts.read();
      if (!s || !bearer || !account) { this.set({ step: 'failed', item, error: errorText('session_ended') }); return; }
      const grant = buildGrant({
        op: 'revoke', owner_did: account.root_did, key_id: account.key_id, chain_seq: s.chain.head.seq, chain_head: s.chain.head.hash,
        mandate_id: item.mandateId, mandate_version: item.version, granted_at: d.now(), nonce: b64uEncode(randomBytes(16)),
      }, item.fields) as MandateGrant;
      const sig = b64uEncode(await d.keys.sign(signedBytes(grant)));
      await verifyGrant({ grant, sig }, { chain: s.chain, mandateFields: item.fields, expect: { ops: ['revoke'], mandate_id: item.mandateId, mandate_version: item.version } });
      const res = await d.api.postGrant(item.mandateId, { grant, sig }, bearer);
      d.session.noteUse();
      if (!res.ok) { this.set({ step: 'failed', item, error: errorText(res.status === 0 ? 'as_unreachable' : 'end_failed') }); return; }
      this.set({ step: 'done', item });
    } catch {
      this.set({ step: 'failed', item, error: errorText('end_failed') });
    }
  }
}
