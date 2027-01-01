/**
 * Attestation Cache — local cache of attestations and SP public key.
 *
 * Fetches from SP on-demand and caches with TTL awareness.
 */

import { GIVEN_ON_REMOVED_DEVICE } from '@hap/core/mandate-grant';
import { computeBoundsHash, decodeMandateBlob, getProfile, verifyMandateSignature, type Subject } from '@hap/core';
import { SPClient, type SPAttestationsResult, type SPPendingItem } from './sp-client';
import { readPairing, fingerprintOf } from './as-pairing';
import { issuerFromPublicKeyHex } from './issuer-from-hex';
import type { GrantGate } from './mandate-grants';
import { notifyControlPlane } from './cp-notify';
import type { AgentProfile } from '@hap/core';

/**
 * A profile that reads exactly these keys, in the object's own order: for a mandate whose profile this gateway does not ship. The
 * hash is still compared with the signed bounds_hash, so the limits taken are exactly the signed lines (a different set of keys,
 * order or values gives a different hash); only the schema's own checks (types, ranges) are not applied.
 */
/** Recheck R4 F2: a kept mandate the Authority Server no longer serves. Approved 2026-12-30 (text round addendum 2, C1 B). */
export const MANDATE_UNKNOWN_AT_SERVER_TEXT =
  'the server does not know this mandate any more. It cannot be used. If the person still wants it, they give it again on the Mandates page.';
/** Recheck R4 F2: the server says it ended, without a signed proof. Approved 2026-12-30 (text round addendum 2, C2 B). */
export const MANDATE_ENDED_AT_SERVER_TEXT = 'this mandate has ended. It cannot be used. If the person still wants it, they give it again.';
/** Recheck R4 F1: the one step after a refusal of the signed limits. Approved 2026-12-30 (text round addendum 2, C3 C). */
const SIGNED_LIMITS_NEXT_STEP = ' Nothing ran. Tell the person; their IT should look at it.';

function profileOfKeys(id: string, bounds: Record<string, unknown>): AgentProfile {
  // a key that is not a plain field name could split one signed line into another key and value: such limits are not read
  const keyOrder = Object.keys(bounds).filter(k => /^[A-Za-z0-9_]+$/.test(k));
  return {
    id, boundsSchema: { keyOrder, fields: Object.fromEntries(keyOrder.map(k => [k, { type: typeof bounds[k] === 'number' ? 'number' : 'string' }])) },
  } as unknown as AgentProfile;
}

/**
 * Thrown by {@link AttestationCache.getPublicKey} when the Authority Server
 * at the pinned URL presents a signing key that does not match the one
 * pinned at pairing. Callers MUST treat this as a fail-closed refusal, not a
 * transient fetch error — see gatekeeper.ts, which turns it into a denied
 * `GatekeeperResult` and locks the gateway.
 */
export class AsKeyMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AsKeyMismatchError';
  }
}

/**
 * True when the SIGNED commitment_mode requires review but the AS supplied no
 * pending approvers — an inconsistency between the signature and the AS's
 * unsigned routing metadata (a possible commitment-mode downgrade). The
 * Gatekeeper MUST refuse to auto-execute in this case (fail-closed).
 *
 * SECURITY FIX (2026-10-15, companion to the suveren-as fix for the #86
 * review_above_cap regression): `review_above_cap` is deliberately EXCLUDED
 * from `requiresReview` here. Before the AS fix, review_above_cap ALWAYS
 * carried a (wrong) deferred commitment domain, so this never fired for it;
 * after the AS fix, a review_above_cap authorization NEVER carries one — by
 * design, not as a downgrade. protocol.md's Review-Above-Cap Mode
 * (Normative Rule 6) has the Gatekeeper request a ticket SYNCHRONOUSLY for
 * every call; only an AS-returned `APPROVAL_REQUIRED` (a 409 on the ticket
 * request itself, handled separately in tool-proxy.ts) turns a specific call
 * into a proposal. Treating "no deferred domain" as a downgrade for
 * review_above_cap would fail-closed on every single call under it.
 */
export function isCommitmentDowngrade(
  auth: Pick<CachedAuthorization, 'signedCommitmentMode' | 'deferredCommitmentDomains'>,
): boolean {
  const requiresReview = auth.signedCommitmentMode === 'review';
  return requiresReview && (auth.deferredCommitmentDomains ?? []).length === 0;
}

export interface CachedAuthorization {
  // Per-ceremony identity — THE key for every SP lookup (receipt, proposals,
  // intent, revoke) and for joining local gate content.
  authorizationId: string;
  /** The title the person gave this mandate, as the AI may name it to them. Undefined when it has none. */
  title?: string;
  // Content fingerprint. May collide across grants with identical bounds.
  // Use only for hash-equality checks (e.g. the receipt cross-check).
  boundsHash?: string;
  contextHash?: string;         // v0.4
  profileId: string;
  path: string;
  frame: Record<string, string | number>;     // v0.3 compat (= bounds for v0.4)
  bounds?: Record<string, string | number>;   // v0.4 bounds
  context?: Record<string, string | number>;  // v0.4 context (from local store)
  attestations: Array<{ domain: string; blob: string; expiresAt: number }>;
  requiredDomains: string[];
  attestedDomains: string[];
  deferredCommitmentDomains: string[];
  /**
   * Commitment mode read from the SIGNED attestation payload — NOT from the
   * AS's unsigned JSON. The routing decision (review vs automatic) is enforced
   * against this so a compromised/buggy AS cannot downgrade 'review' →
   * 'automatic' via inconsistent unsigned metadata. Undefined for legacy
   * (v0.3/v0.4) attestations whose payload omits commitment_mode.
   */
  signedCommitmentMode?: 'automatic' | 'review' | 'review_above_cap';
  /**
   * v0.8 — the HAP `mandate_id` from the SIGNED mandate payload. Sent on every
   * ticket request (`mandateId`) so a revoked mandate and its replacement —
   * which share a `bounds_hash` — cannot be confused, and checked against the
   * ticket the AS signs (protocol.md → Ticket Payload, rule 4). Undefined for
   * a record whose blob could not be decoded.
   */
  mandateId?: string;
  /**
   * v0.8 — every signed `mandate_id` among the authorization's decodable
   * blobs (one per domain, plus a renewal beside an expiring one). A ticket
   * must name one of them (ticket-verify.ts); the Authority Server picks the
   * live one. Empty when no blob decodes.
   */
  mandateIds?: string[];
  /** v0.8 — the signed `version` of the mandate named by {@link mandateId}. */
  mandateVersion?: string;
  /**
   * The latest `expires_at` of the signed mandates this entry honours (from the signed payload, not the Authority Server's
   * plain field). Stored with the local gate so that an ended mandate can be told apart from one the server merely stops serving.
   */
  signedExpiresAt?: number;
  /**
   * v0.8 (protocol.md → Proposals, rule 2) — who a proposal under this grant
   * is encrypted to, read from the SIGNED payload of the most recently issued
   * decodable mandate (the one the Authority Server checks a proposal
   * against: `latestMandatePayloadFor`): its `version`, the owner's DID
   * (`mandate_owners[0].did`) and the signed deciders (`above_cap_approvers`).
   * Undefined when no blob decodes.
   */
  proposalReaders?: { version: string; ownerDid: string; deciders: string[] };
  /**
   * v0.6 Identity Assurance — the signed verified-identity overlay from the
   * attestation (one per owner). Used to render the verification footer's
   * identity line. Absent ⇒ low/pseudonymous (no name).
   */
  subjects?: Subject[];
  complete: boolean;
  /**
   * WS3 defence-in-depth (work-plan "Added 2026-10-11 — an account is
   * Personal OR in one team"): which group this authorization was created
   * under — from `GET /api/authorizations/:id`'s `group_id` (the same
   * field Phase 6's above-cap routing already reads). Undefined when that
   * lookup hasn't succeeded yet or failed — never guessed, so an unknown
   * groupId never triggers the foreign-workspace check below.
   */
  groupId?: string;
}

/** Verdicts of a check that could not be MADE (the Authority Server or the control plane unreachable): not a refusal. */
const TRANSIENT_CHECKS: readonly string[] = ['grants_unavailable', 'chain_unavailable', 'device_state_unavailable', 'body_unavailable'];

export class AttestationCache {
  private spPublicKey: string | null = null;
  private spPublicKeyFetchedAt = 0;
  private readonly SP_PUBKEY_TTL = 300; // 5 minutes

  /** Cache of authorizations by path (e.g., "payment-routine") */
  private authorizations = new Map<string, CachedAuthorization>();
  private lastSync = 0;
  /**
   * Re-approval UX (V9/item 9) — authorization ids the AS has told us, via a
   * VERSION_UNSUPPORTED ticket refusal, carry only pre-0.7 mandate blobs.
   * Learned lazily (only once an execution is actually attempted under
   * them — nothing proactively re-verifies every cached blob's version),
   * never cleared explicitly: re-approving replaces the authorization with
   * a NEW id (the existing edit/replace ceremony), so the flagged id
   * simply drops out of the active set on its own once revoked. In-memory
   * only, same lifetime as the cache it annotates — a restart re-learns it
   * on the next attempted execution, which is the gateway's only source for
   * this fact to begin with.
   */
  private reapprovalNeeded = new Set<string>();

  /**
   * Device keys (plan 4.4, step 13): with a gate set, a mandate enters this cache only when the grant of its owner's device
   * verified for it (lib/mandate-grants.ts); a blob without one is dropped from what is gated with, and the authorization
   * is not cached at all when none holds. Unset (switch off, or no chain): nothing changes.
   */
  private grantGate: GrantGate | null = null;
  /** Authorizations the gate refused, with the reason: shown to the person, never honoured. In memory, like the cache. */
  private withheld = new Map<string, { code: string; text: string; profileId?: string; ownerDid?: string; mandateId?: string; /** Never held on this computer: known from the Authority Server's list only ({@link syncNotStanding}). */ listedByServer?: true }>();
  /**
   * Why the last `syncAuthorization` of an id gave nothing although no check refused it: the Authority Server did not serve it
   * (`unknown`), SAID it is revoked (`revoked`, an unsigned flag), a revoke signed by the owner's device verified here
   * (`revoked_verified`), no live blob is left (`expired`, again the server's say-so), or the person replaced it on this gateway
   * (`replaced`). Only a verified ending lets the re-sync delete the stored gate (gate-resync.ts).
   */
  private ending = new Map<string, 'unknown' | 'revoked' | 'revoked_verified' | 'expired' | 'expired_signed' | 'replaced'>();
  /** Owner and mandate id of the last successful sync of each id, for the held-back entry of a gate the server stops serving. */
  private lastKnown = new Map<string, { ownerDid?: string; mandateId?: string }>();

  /**
   * An entry is only as old as its last successful check. Rechecked every GRANT_RECHECK_MS (the owner's revoke,
   * a newer version, a rolled back chain reach this gateway within about that time) and dropped from every read once GRANT_MAX_AGE_MS
   * passed without one (the Authority Server unreachable: nothing could be ticketed then anyway). Five minutes: a revocation is not
   * faster than a person's next request, and the check costs two calls per mandate; fifteen: three missed rechecks.
   */
  static readonly GRANT_RECHECK_MS = 5 * 60_000;
  static readonly GRANT_MAX_AGE_MS = 15 * 60_000;
  /**
   * Test hook: SUVEREN_GRANT_RECHECK_MS may only SHORTEN the interval (never below 1 s); a larger or invalid value is
   * ignored, so the five-minute limit cannot be lengthened from the environment.
   */
  static recheckIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
    return AttestationCache.shortenOnly(env.SUVEREN_GRANT_RECHECK_MS, AttestationCache.GRANT_RECHECK_MS);
  }
  /** Test hook, same rule: SUVEREN_GRANT_MAX_AGE_MS may only shorten the 15 minutes (never below 1 s). */
  static maxAgeMs(env: NodeJS.ProcessEnv = process.env): number {
    return AttestationCache.shortenOnly(env.SUVEREN_GRANT_MAX_AGE_MS, AttestationCache.GRANT_MAX_AGE_MS);
  }
  private static shortenOnly(raw: string | undefined, dflt: number): number {
    const n = Number(raw);
    return raw !== undefined && Number.isFinite(n) && n >= 1000 && n < dflt ? Math.floor(n) : dflt;
  }
  private verifiedAt = new Map<string, number>();
  private recheckTimer: ReturnType<typeof setInterval> | null = null;

  setGrantGate(gate: GrantGate | null): void {
    this.grantGate = gate;
  }

  private stale(id: string): boolean {
    // Device keys on or off: an entry the Authority Server has not confirmed for 15 minutes is not honoured (memory only).
    const at = this.verifiedAt.get(id);
    return at === undefined || Date.now() - at > AttestationCache.maxAgeMs();
  }

  /** Re-run the gate over every cached authorization (what the timer does). A refusal drops the entry; an error leaves it until it is stale. */
  async recheckAll(): Promise<void> {
    // Without a gate (device keys off) the re-check still runs: the Authority Server's answer drops an ended mandate
    // (revoked) here too. A failed check keeps the entry until it is not confirmed for GRANT_MAX_AGE_MS (then it is hidden, not deleted).
    // Held-back mandates too: a refusal drops the entry from `authorizations`, so without them here a mandate that was held back and
    // then ended (revoked or replaced) would stay on the page's held-back list until the gateway restarts.
    // And stored gates the server never answered about (the re-sync after the sign-in failed on them): without them such a mandate
    // neither comes back nor is its revocation ever learned.
    const unanswered = this.storedGateIds().filter(id => !this.ending.has(id) && !this.authorizations.has(id) && !this.withheld.has(id));
    // As the re-sync does before it asks: which workspace is active, so a mandate of another one is not honoured.
    if (unanswered.length > 0) await this.refreshActiveWorkspace();
    for (const id of new Set([...this.authorizations.keys(), ...[...this.withheld].filter(([, w]) => !w.listedByServer).map(([id]) => id), ...unanswered])) {
      try { await this.syncAuthorization(id); } catch { /* kept until stale */ }
    }
    await this.syncNotStanding();
  }

  startGrantRecheck(): void {
    if (this.recheckTimer) return;
    this.recheckTimer = setInterval(() => { void this.recheckAll(); }, AttestationCache.recheckIntervalMs());
    this.recheckTimer.unref?.();
  }

  stopGrantRecheck(): void {
    if (this.recheckTimer) clearInterval(this.recheckTimer);
    this.recheckTimer = null;
  }

  /** Why the last sync of this id gave nothing although no check refused it (see {@link ending}), or undefined. */
  endingOf(authorizationId: string): 'unknown' | 'revoked' | 'revoked_verified' | 'expired' | 'expired_signed' | 'replaced' | undefined {
    return this.ending.get(authorizationId);
  }

  /**
   * The re-sync keeps a stored gate whose mandate the Authority Server no longer serves, or says is ended, without proof
   * (recheck R4 F2): it is not honoured (nothing is cached for it) and it is listed as held back with this verdict, so the page and
   * the AI can say why. The timer's re-check asks again; once the server serves it again and every check holds, it gates again.
   */
  holdNotServed(authorizationId: string, profileId: string, stored?: { ownerDid?: string; mandateId?: string }): void {
    const e = this.ending.get(authorizationId);
    // who owns it and which mandate it is, from what this gateway knew of it (the page names the person's own mandate as theirs);
    // after a restart only the stored gate's own record of the mandate it verified knows (gate-store.ts GateEntry.ownerDid)
    const prev = this.withheld.get(authorizationId);
    const known = this.lastKnown.get(authorizationId);
    const ownerDid = prev?.ownerDid ?? known?.ownerDid ?? stored?.ownerDid;
    const mandateId = prev?.mandateId ?? known?.mandateId ?? stored?.mandateId;
    const who = { ...(ownerDid ? { ownerDid } : {}), ...(mandateId ? { mandateId } : {}) };
    this.authorizations.delete(authorizationId);
    if (e === 'revoked' || e === 'expired') {
      this.withheld.set(authorizationId, { code: 'mandate_ended_at_server', profileId, ...who, text: MANDATE_ENDED_AT_SERVER_TEXT });
    } else {
      this.withheld.set(authorizationId, { code: 'mandate_unknown_at_server', profileId, ...who, text: MANDATE_UNKNOWN_AT_SERVER_TEXT });
    }
  }

  /** Whether the verdict on file is the re-sync's own hold of a kept gate (see {@link holdNotServed}). */
  isNotServedHold(authorizationId: string): boolean {
    const c = this.withheld.get(authorizationId)?.code;
    return c === 'mandate_unknown_at_server' || c === 'mandate_ended_at_server';
  }

  /** Why an authorization is not honoured on this gateway (the last check refused it), or undefined. */
  withheldReason(authorizationId: string): { code: string; text: string } | undefined {
    return this.withheld.get(authorizationId);
  }

  /** Every mandate this gateway holds back, with the gateway's own verdict (for the page's "held back" list; read-only). */
  withheldList(): Array<{ authorizationId: string; code: string; profileId?: string; ownerDid?: string; mandateId?: string; listedByServer?: true }> {
    return [...this.withheld.entries()].map(([authorizationId, w]) => ({ authorizationId, code: w.code, profileId: w.profileId, ownerDid: w.ownerDid, mandateId: w.mandateId, ...(w.listedByServer ? { listedByServer: true as const } : {}) }));
  }

  /** Where {@link syncNotStanding} asks (the control plane, which verifies each one); unset without device keys. */
  private notStanding: (() => Promise<Array<{ authorizationId: string; code: string; mandateId?: string; profileId: string; ownerDid: string }>>) | null = null;
  useNotStanding(ask: typeof this.notStanding): void { this.notStanding = ask; }

  /**
   * The person's mandates no device of their account stands behind any more, those this computer never held included: after a recovery on a
   * new computer, and after a device was removed, they are listed as held back (never as usable), so the page offers "Give again" and the AI
   * can say what happened. Only ever adds a refusal. When it cannot be asked, what was listed stays.
   */
  async syncNotStanding(o: { /** Answer after this long with what is known; the asking goes on behind it. */ waitMs?: number; /** Not asked again when the last answer is younger. */ maxAgeMs?: number } = {}): Promise<void> {
    if (!this.notStanding) return;
    for (const id of this.withheld.keys()) if (this.withheld.get(id)?.listedByServer && this.isReplaced(id)) this.withheld.delete(id);
    if (o.maxAgeMs !== undefined && Date.now() - this.notStandingAt < o.maxAgeMs) return;
    // One question at a time. A caller that needs the state as it is now (after an end) waits for the next one, not for one already on its way.
    const run = o.maxAgeMs !== undefined && this.notStandingRun ? this.notStandingRun : (this.notStandingRun ?? Promise.resolve()).then(() => this.askNotStanding());
    this.notStandingRun = run;
    void run.finally(() => { if (this.notStandingRun === run) this.notStandingRun = null; });
    if (o.waitMs === undefined) return run;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([run, new Promise<void>(r => { timer = setTimeout(r, o.waitMs); timer.unref?.(); })]);
    clearTimeout(timer);
  }
  private notStandingAt = 0;
  private notStandingRun: Promise<void> | null = null;

  private async askNotStanding(): Promise<void> {
    if (!this.notStanding) return;
    let list: Awaited<ReturnType<NonNullable<typeof this.notStanding>>>;
    try { list = await this.notStanding(); } catch { return; }
    this.notStandingAt = Date.now();
    const now = new Set(list.map(m => m.authorizationId));
    // Given again, ended or expired meanwhile: no longer one that waits for the person.
    for (const [id, w] of this.withheld) if (w.listedByServer && !now.has(id)) this.withheld.delete(id);
    for (const m of list) {
      // An entry of this list follows its newest verdict; one this computer's own check made stays.
      if (this.withheld.get(m.authorizationId)?.listedByServer && this.withheld.get(m.authorizationId)!.code !== m.code) this.withheld.delete(m.authorizationId);
      if (this.withheld.has(m.authorizationId) || this.authorizations.has(m.authorizationId) || this.isReplaced(m.authorizationId) || this.removedHere.has(m.authorizationId)) continue;
      this.withheld.set(m.authorizationId, {
        code: m.code, profileId: m.profileId, ownerDid: m.ownerDid, ...(m.mandateId ? { mandateId: m.mandateId } : {}), listedByServer: true,
        text: 'no device in the person\'s account stands behind it any more. The person gives it again on the gateway page.',
      });
    }
  }

  /**
   * The person removed a kept, not-used mandate from this computer (C4, "Remove from this computer"): everything this cache holds
   * of it goes, so the timer's re-check no longer asks the server about it. Only for the re-sync's own hold ({@link isNotServedHold});
   * the caller checks that first (kept-gates.ts). Returns whether it was such a hold.
   */
  forgetKept(authorizationId: string): boolean {
    if (!this.isNotServedHold(authorizationId)) return false;
    // The removal wins over a sync already on its way: from now on this id is never asked about, cached or held again here.
    this.removedHere.add(authorizationId);
    this.dropAll(authorizationId);
    return true;
  }

  /** Ids the person removed from this computer ({@link forgetKept}). In memory: their stored gate is gone from disk. */
  private removedHere = new Set<string>();

  /** The person gives this id on this computer again (gate-content-route.ts: a give or a renewal keeps the id): the removal no longer holds. */
  clearRemoved(authorizationId: string): void {
    this.removedHere.delete(authorizationId);
  }

  private dropAll(authorizationId: string): void {
    this.withheld.delete(authorizationId);
    this.authorizations.delete(authorizationId);
    this.ending.delete(authorizationId);
    this.lastKnown.delete(authorizationId);
    this.verifiedAt.delete(authorizationId);
  }

  /**
   * Mandates the person replaced (replaced-mandates.ts): treated exactly like
   * a revoked mandate — never listed, never matched — even while the Authority
   * Server still serves them because their revoke has not gone through yet.
   */
  private isReplaced: (authorizationId: string) => boolean = () => false;

  /**
   * What this gateway itself stored for an authorization when it was given (the gate store): the signed bounds_hash it accepted.
   * A later answer must name the same limits; the server cannot swap in another mandate it signed (review of #412).
   */
  private pinnedBoundsHash: (authorizationId: string) => string | undefined = () => undefined;

  /** The authorizations whose gate is stored on this computer (the gate store). */
  private storedGateIds: () => string[] = () => [];

  /** Wire the gate store's ids (shared-state.ts). */
  useStoredGates(ids: () => string[]): void {
    this.storedGateIds = ids;
  }

  /** Wire the gate store's pins (shared-state.ts). */
  usePinnedBounds(pin: (authorizationId: string) => string | undefined): void {
    this.pinnedBoundsHash = pin;
  }

  /** Wire the replaced-mandates store (shared-state.ts). */
  useReplacedMandates(isReplaced: (authorizationId: string) => boolean): void {
    this.isReplaced = isReplaced;
  }

  /** Drop a replaced mandate from the cache now (it was just recorded). */
  dropReplaced(authorizationId: string): void {
    this.authorizations.delete(authorizationId);
    this.withheld.delete(authorizationId);
  }

  /**
   * WS3 defence-in-depth (work-plan "Added 2026-10-11 — an account is
   * Personal OR in one team"): the account's current active workspace's
   * group id — its active team, else its Personal group. `null` = not yet
   * known (before the first {@link refreshActiveWorkspace}, or every
   * lookup it tried failed) — filtering is then SKIPPED rather than
   * refusing everything, because the Authority Server itself is the
   * fail-closed authority at ticket time (decision 6, WS2); this is a
   * second, narrower check for a window a buggy/stale cache entry could
   * otherwise slip through in, not a replacement for that enforcement.
   */
  private activeWorkspaceGroupId: string | null = null;

  /**
   * TR7 (work-plan "Added 2026-10-14"): the account's own Personal group id
   * — learned alongside {@link activeWorkspaceGroupId} so {@link isTeamGroup}
   * can tell a TEAM-owned authorization apart from a Personal one without a
   * live AS call on the hot read path. `null` = not yet known, same
   * "skip rather than guess" posture as `activeWorkspaceGroupId`.
   */
  private personalGroupId: string | null = null;

  /**
   * True once the Authority Server ANSWERED that this account has no Personal workspace (a team-only, self-hosted
   * server: every account is in the company team). Then every workspace an authorization names is a team. Never set
   * on a failed or malformed answer, and never on a hosted account (it always has a Personal workspace).
   */
  private personalKnownAbsent = false;

  /**
   * Re-resolve {@link activeWorkspaceGroupId} and {@link personalGroupId}
   * from the Authority Server. Called by the resync-gates flow (http.ts's
   * `/internal/resync-gates`), never on the hot tool-call path — it makes up
   * to two AS calls (`getActiveTeamGroupId` + `getPersonalGroupId`, the
   * second already needed for both values). Leaves the previous value(s) in
   * place on any failure (network error, unexpected shape): losing a
   * known-good value on a transient blip would turn this defence-in-depth
   * check into a false refusal of every cached mandate, which is worse than
   * leaving it momentarily stale.
   */
  async refreshActiveWorkspace(): Promise<void> {
    let activeTeam: string | null = null;
    try {
      activeTeam = await this.spClient.getActiveTeamGroupId();
      if (activeTeam) this.activeWorkspaceGroupId = activeTeam;
    } catch {
      // leave the previous value — see doc comment above.
    }
    // TR7 (work-plan "Added 2026-10-14"): the Personal group id, learned
    // regardless of whether the account is currently active in a team — an
    // account active in a team still HAS a Personal group, and isTeamGroup
    // needs it to tell a cached authorization's own groupId apart from
    // Personal, independent of which workspace is active right now. Also
    // doubles as activeWorkspaceGroupId's own fallback when there is no
    // active team, same as before this existed.
    try {
      const personalId = await this.spClient.getPersonalGroupId();
      if (personalId) {
        this.personalGroupId = personalId;
        this.personalKnownAbsent = false;
        if (!activeTeam) this.activeWorkspaceGroupId = personalId;
      } else if (personalId === null) {
        this.personalKnownAbsent = true;
      }
    } catch {
      // leave the previous value.
    }
  }

  /**
   * True only when `groupId` is KNOWN (not undefined) and the active
   * workspace is ALSO known (not null) and they differ. Either side
   * unknown ⇒ false: this check only ever narrows what gets selected, it
   * never substitutes for the Authority Server's own enforcement.
   */
  private isForeignWorkspace(groupId: string | undefined): boolean {
    return groupId !== undefined && this.activeWorkspaceGroupId !== null && groupId !== this.activeWorkspaceGroupId;
  }

  /**
   * TR7 — is `groupId` a TEAM group (not the account's own Personal
   * workspace)? `undefined` ("don't know") when either `groupId` itself or
   * the account's Personal group id hasn't been learned yet — callers MUST
   * treat that the same as Personal (read enforcement has no Authority
   * Server backstop to fail closed to, unlike {@link isForeignWorkspace}'s
   * ticket-time safety net, so an unknown status must never be read as
   * "team" — that would apply a ceiling nobody has actually confirmed).
   */
  isTeamGroup(groupId: string | undefined): boolean | undefined {
    if (groupId === undefined) return undefined;
    // Team only (no Personal workspace on this server): every known workspace is a team.
    if (this.personalGroupId === null && this.personalKnownAbsent) return true;
    if (this.personalGroupId === null) return undefined;
    return groupId !== this.personalGroupId;
  }

  /**
   * @param dataDir Where to look for a pinned key (as-pairing.json). Optional
   *   and defaults to "no pin enforced" — kept optional so existing
   *   constructions (and this class's own unit tests) that pass only an
   *   SPClient keep working unpinned, exactly as before pinning existed.
   */
  constructor(private spClient: SPClient, private dataDir?: string) {}

  /**
   * Get the SP public key, fetching from SP if not cached or expired, then —
   * when a pin exists for this exact AS URL — verifying the live key still
   * matches it.
   *
   * Trust-on-first-use before any pairing exists (or when no `dataDir` was
   * given): the fetched key is cached and returned, same as before pinning.
   * Once paired, a live key that differs from the pin throws
   * {@link AsKeyMismatchError} — fail closed, never silently re-pin.
   */
  async getPublicKey(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    if (!(this.spPublicKey && (now - this.spPublicKeyFetchedAt) < this.SP_PUBKEY_TTL)) {
      this.spPublicKey = await this.spClient.getPublicKey();
      this.spPublicKeyFetchedAt = now;
    }

    if (this.dataDir) {
      const pin = readPairing(this.dataDir);
      // Only enforced when the pin is FOR THIS URL — a pin from a
      // since-abandoned AS is handled by the AS-URL-change boot check
      // (shared-state.ts / http.ts), which clears the pin entirely; it is
      // never compared here.
      if (pin && pin.asUrl === this.spClient.url && pin.publicKeyHex !== this.spPublicKey) {
        throw new AsKeyMismatchError(
          `The Authority Server at ${this.spClient.url} presented a signing key that does not match ` +
          `the one pinned at pairing (pinned fingerprint ${fingerprintOf(pin.publicKeyHex)}). ` +
          'Refusing to trust it. Re-pair (sign in again) only if you expect this key to have changed.',
        );
      }
    }

    return this.spPublicKey;
  }

  /**
   * The pinned Authority Server, as a `did:key` — what hap-core 0.12's
   * `verifyMandateSignature` / `verifyTicketSignature` take as
   * `trustedIssuers` (they resolve the verification key from the artifact's
   * OWN `issuer` DID, never from a key supplied alongside it — protocol.md ->
   * *Ticket Verification* step 1). This derives the same did:key from the
   * same pinned hex key {@link getPublicKey} already enforces, so a mandate
   * or ticket whose signature verifies under a DIFFERENT key — even one that
   * encodes a valid did:key of its own — still fails: the issuer named on the
   * artifact must BE the pinned key, not merely resolve to some key.
   */
  async getTrustedIssuer(): Promise<string> {
    const hex = await this.getPublicKey();
    return issuerFromPublicKeyHex(hex);
  }

  /**
   * Get a cached authorization by path. If not cached, returns null.
   * Use syncAuthorization() to fetch from SP.
   */
  getAuthorization(path: string): CachedAuthorization | null {
    const auth = this.authorizations.get(path);
    if (!auth) return null;

    // A replaced mandate is no longer honoured here, whatever the AS still serves.
    if (this.isReplaced(auth.authorizationId)) {
      this.authorizations.delete(path);
      return null;
    }

    // WS3 defence-in-depth: never hand back a mandate of another workspace
    // — drop it from the cache so the next sync re-learns it clean.
    if (this.isForeignWorkspace(auth.groupId)) {
      this.invalidate(path); // known, not merely unconfirmed
      return null;
    }

    // Not confirmed for too long: not honoured, but kept in memory so the next successful re-check brings it back.
    if (this.stale(path)) return null;

    // Check if all attestations have expired
    const now = Math.floor(Date.now() / 1000);
    const hasValid = auth.attestations.some(a => a.expiresAt > now);
    if (!hasValid) {
      this.authorizations.delete(path);
      return null;
    }

    return auth;
  }

  /**
   * The Authority Server flags this authorization revoked. Proof of that is a revoke the owner's device signed: the grant gate
   * finds and verifies it (and records it as final). Without device keys, or when no such revoke verifies, the flag is the
   * server's say-so only. Never throws: a check that cannot be made is no proof.
   */
  private async revokeVerified(authorizationId: string, attestations: Array<{ blob: string }>): Promise<boolean> {
    if (!this.grantGate || attestations.length === 0) return false;
    try {
      const g = await this.grantGate({ authorizationId, attestations });
      return !g.ok && g.code === 'mandate_revoked';
    } catch {
      return false;
    }
  }

  /**
   * The Authority Server's plain limits, accepted only when they are the signed ones. The hash is computed with this gateway's own
   * copy of the profile (its key order) and must equal the `bounds_hash` of every mandate blob used. That hash is the owner's own
   * statement when a device grant verified it (`grantVerified`); otherwise it is trusted only with the signature of the Authority
   * Server this gateway is paired with, checked here. A key that cannot be fetched (or does not match the pin) throws: no verdict.
   */
  private async signedBounds(
    profileId: string, plain: unknown, attestations: Array<{ blob: string }>, grantVerified: boolean, pinned?: string,
  ): Promise<{ ok: true; bounds: Record<string, string | number>; boundsHash: string } | { ok: false; code: string; text: string }> {
    const no = (code: string, text: string) => ({ ok: false as const, code, text });
    if (!plain || typeof plain !== 'object' || Array.isArray(plain)) return no('bounds_missing', `the Authority Server sent no limits for this mandate.${SIGNED_LIMITS_NEXT_STEP}`);
    const profile = getProfile(profileId) ?? profileOfKeys(profileId, plain as Record<string, unknown>);
    const named = (plain as Record<string, unknown>).profile;
    if (named !== undefined && named !== profileId) return no('bounds_mismatch', 'the Authority Server names another profile than the one signed into this mandate.');
    let hash: string;
    try { hash = computeBoundsHash(plain as Record<string, string | number>, profile); } catch { return no('bounds_mismatch', `the limits the Authority Server sent are not the ones signed into this mandate.${SIGNED_LIMITS_NEXT_STEP}`); }
    if (attestations.length === 0) return no('bounds_unverifiable', 'no signed mandate was sent with these limits.');
    let issuer: string | undefined;
    for (const a of attestations) {
      let m: ReturnType<typeof decodeMandateBlob>;
      try { m = decodeMandateBlob(a.blob); } catch { return no('bounds_unverifiable', 'the signed mandate cannot be read.'); }
      if (m.payload.bounds_hash !== hash) return no('bounds_mismatch', `the limits the Authority Server sent are not the ones signed into this mandate.${SIGNED_LIMITS_NEXT_STEP}`);
      // The profile the limits are read with is the one signed into the mandate, not the server's label for it.
      if (m.payload.profile_id !== profileId) return no('bounds_mismatch', 'the Authority Server names another profile than the one signed into this mandate.');
      // The limits this gateway accepted when the mandate was given here: another mandate served under this id is refused.
      if (pinned && m.payload.bounds_hash !== pinned) return no('bounds_mismatch', 'the Authority Server sent another mandate than the one given on this computer.');
      if (!grantVerified) {
        try { issuer ??= await this.getTrustedIssuer(); } catch (e) {
          // Another key at the pinned address: the gateway locks (as on the ticket path) and nothing is decided here.
          if (e instanceof AsKeyMismatchError) void notifyControlPlane('as-key-mismatch');
          throw e;
        }
        try { await verifyMandateSignature(m, { trustedIssuers: [issuer] }); } catch {
          return no('mandate_signature_invalid', `this mandate is not signed by the Authority Server this gateway is paired with.${SIGNED_LIMITS_NEXT_STEP}`);
        }
      }
    }
    // Only the keys the hash covers (the profile's key order): an extra key the server adds is not signed, so it is not kept.
    const src = plain as Record<string, string | number>;
    const signed = Object.fromEntries((profile.boundsSchema?.keyOrder ?? []).filter(k => k in src).map(k => [k, src[k]]));
    return { ok: true, bounds: signed, boundsHash: hash };
  }

  /**
   * Fetch attestation data from SP for a frame hash and cache it.
   */
  async syncAuthorization(authorizationId: string): Promise<CachedAuthorization | null> {
    // Removed from this computer by the person (C4): not asked about again; and a sync that was already on its way leaves nothing behind.
    if (this.removedHere.has(authorizationId)) return null;
    const got = await this.syncFromServer(authorizationId);
    if (this.removedHere.has(authorizationId)) { this.dropAll(authorizationId); return null; }
    return got;
  }

  private async syncFromServer(authorizationId: string): Promise<CachedAuthorization | null> {
    const result = await this.spClient.getAttestations(authorizationId);
    this.ending.delete(authorizationId);
    // Not served: nothing of it is honoured from now on (not even until it would be stale).
    if (!result.profile_id) { this.ending.set(authorizationId, 'unknown'); this.authorizations.delete(authorizationId); return null; }
    // An answer for another authorization than the one asked for is no answer (a mix-up here would honour the wrong grant).
    if (result.authorization_id !== undefined && result.authorization_id !== authorizationId) { this.ending.set(authorizationId, 'unknown'); this.authorizations.delete(authorizationId); return null; }

    // v0.6 — drop a REVOKED authorization so it is never listed or matched. A
    // revoked-but-unexpired attestation can't issue a receipt, so matching it for
    // a new action only produces dead proposals. Remove any cached copy too.
    if (result.revoked) {
      this.authorizations.delete(authorizationId);
      // an ended mandate is not "held back"; but the re-sync's own hold of a kept gate stays until the gate is resolved
      if (!this.isNotServedHold(authorizationId)) this.withheld.delete(authorizationId);
      this.ending.set(authorizationId, await this.revokeVerified(authorizationId, result.attestations) ? 'revoked_verified' : 'revoked');
      return null;
    }
    // Replaced by a mandate the person approved: same as revoked on this gateway.
    if (this.isReplaced(authorizationId)) {
      this.authorizations.delete(authorizationId);
      this.withheld.delete(authorizationId);
      this.ending.set(authorizationId, 'replaced');
      return null;
    }

    // Lockstep guard: an AS without per-ceremony identity would silently
    // reintroduce fingerprint-merge behavior. Fail loudly, never quietly.
    if (!result.authorization_id) {
      throw new Error(
        'Authority Server response lacks authorization_id — the AS predates ' +
        'per-ceremony identity. Update the Authority Server (lockstep deploy).',
      );
    }

    // WS3 defence-in-depth: learn which group this authorization belongs
    // to from the SAME per-id summary Phase 6's above-cap routing already
    // calls (getAuthorizationSummary → GET /api/authorizations/:id). A
    // failure here (network blip, older AS, or — in a unit test — a fake
    // SPClient that doesn't implement this method at all) must not drop
    // the mandates data this function already fetched successfully above
    // — groupId just stays undefined, which the foreign-workspace check
    // below treats as "unknown, don't filter" rather than as a refusal.
    // try/catch, not `.then().catch()`: a missing method throws
    // SYNCHRONOUSLY on the call itself, before any Promise exists to
    // attach a rejection handler to.
    let groupId: string | undefined;
    try {
      const summary = await this.spClient.getAuthorizationSummary(authorizationId);
      groupId = summary?.group_id ?? undefined;
    } catch {
      groupId = undefined;
    }

    // Ended by time: the Authority Server serves only blobs that have not expired (getAuthzAttestations). A mandate with none
    // left has run out; it is not "held back" (the page would say it does not match what its owner confirmed). Nothing to check.
    const nowSec0 = Math.floor(Date.now() / 1000);
    if (!result.attestations.some(a => a.expires_at > nowSec0)) {
      this.authorizations.delete(result.authorization_id);
      if (!this.isNotServedHold(result.authorization_id)) this.withheld.delete(result.authorization_id);
      this.ending.set(authorizationId, 'expired');
      return null;
    }

    // Device keys: only the blobs whose owner-signed grant verifies are used below. None: not honoured, not cached.
    let attestations = result.attestations;
    let grantVerified = false;
    if (this.grantGate) {
      const g = await this.grantGate({ authorizationId: result.authorization_id, attestations, groupId });
      if (!g.ok) {
        // A check that could not be MADE (the Authority Server or the control plane unreachable) does not end what was verified a
        // moment ago: the entry stays until it is stale (GRANT_MAX_AGE_MS). Every other refusal drops it at once.
        const transient = TRANSIENT_CHECKS.includes(g.code);
        if (!transient) this.authorizations.delete(result.authorization_id);
        let ownerDid: string | undefined;
        let mandateId: string | undefined;
        for (const a of attestations) {
          try { const p = decodeMandateBlob(a.blob).payload; ownerDid = p.mandate_owners?.[0]?.did; mandateId = p.mandate_id; if (ownerDid) break; } catch { /* names nobody */ }
        }
        this.withheld.set(result.authorization_id, { code: g.code, text: g.text, profileId: result.profile_id, ownerDid, mandateId });
        return null;
      }
      this.withheld.delete(result.authorization_id);
      if (!g.skipped) {
        grantVerified = true;
        const granted = new Set(g.granted.map(x => x.blob));
        attestations = attestations.filter(a => granted.has(a.blob));
        // The group is what the owner SIGNED into the grant, not what the Authority Server's summary said.
        groupId = g.granted[0]?.groupId ?? groupId;
      }
    }

    // The limits this gateway enforces and tells the AI are the SIGNED ones only (recheck R4 F1): the Authority Server's plain copy
    // counts only when it hashes to the bounds_hash of every mandate used here. A mismatch is not honoured at all.
    const checked = await this.signedBounds(result.profile_id, result.bounds ?? result.frame, attestations, grantVerified, this.pinnedBoundsHash(result.authorization_id));
    if (!checked.ok) {
      this.authorizations.delete(result.authorization_id);
      this.withheld.set(result.authorization_id, { code: checked.code, text: checked.text, profileId: result.profile_id });
      return null;
    }
    const bounds = checked.bounds;
    // The end date is the SIGNED one (or the server's, when earlier): a later plain expires_at never keeps a mandate alive.
    attestations = attestations.map(a => {
      try {
        const e = decodeMandateBlob(a.blob).payload.expires_at;
        return typeof e === 'number' && e < a.expires_at ? { ...a, expires_at: e } : a;
      } catch { return a; }
    });
    if (!attestations.some(a => a.expires_at > Math.floor(Date.now() / 1000))) {
      this.authorizations.delete(result.authorization_id);
      if (!this.isNotServedHold(result.authorization_id)) this.withheld.delete(result.authorization_id);
      // The SIGNED end date has passed (whatever later date the server sends): a verified ending, the re-sync may remove the gate.
      this.ending.set(authorizationId, 'expired_signed');
      return null;
    }

    // Read the commitment mode from the SIGNED payload (all of an authorization's
    // attestations share it). This — not the AS's unsigned deferred_commitment_domains
    // — is the authoritative review-vs-automatic signal.
    let signedCommitmentMode: CachedAuthorization['signedCommitmentMode'];
    let subjects: CachedAuthorization['subjects'];
    let mandateId: string | undefined;
    const firstBlob = attestations[0]?.blob;
    if (firstBlob) {
      try {
        const payload = decodeMandateBlob(firstBlob).payload;
        signedCommitmentMode = payload.commitment_mode;
        subjects = payload.subjects; // v0.6 Identity Assurance — signed verified identity
      } catch {
        signedCommitmentMode = undefined; // undecodable → no enforcement signal (treated as legacy)
      }
    }
    // v0.8 — the mandate ids of this grant. The one sent on a ticket request
    // is the first LIVE blob's (an expired renewal predecessor may still be
    // listed); every decodable id is accepted back on the ticket.
    const mandateIds: string[] = [];
    let mandateVersion: string | undefined;
    const nowSec = Math.floor(Date.now() / 1000);
    for (const a of attestations) {
      if (!a.blob) continue;
      try {
        const id = decodeMandateBlob(a.blob).payload.mandate_id;
        if (typeof id !== 'string') continue;
        if (!mandateIds.includes(id)) mandateIds.push(id);
        if (mandateId === undefined && a.expires_at > nowSec) {
          mandateId = id;
          const v = decodeMandateBlob(a.blob).payload.version;
          if (typeof v === 'string') mandateVersion = v;
        }
      } catch {
        // undecodable — not a mandate this gateway can name
      }
    }
    mandateId ??= mandateIds[0];
    let signedExpiresAt: number | undefined;
    for (const a of attestations) {
      try {
        const e = decodeMandateBlob(a.blob).payload.expires_at;
        if (typeof e === 'number' && Number.isFinite(e)) signedExpiresAt = Math.max(signedExpiresAt ?? e, e);
      } catch { /* undecodable: says no end date */ }
    }

    let proposalReaders: CachedAuthorization['proposalReaders'];
    let latestIssuedAt = -Infinity;
    for (const a of attestations) {
      if (!a.blob) continue;
      try {
        const p = decodeMandateBlob(a.blob).payload;
        const ownerDid = p.mandate_owners?.[0]?.did;
        if (typeof p.version !== 'string' || typeof ownerDid !== 'string') continue;
        const issuedAt = typeof p.issued_at === 'number' ? p.issued_at : 0;
        if (issuedAt < latestIssuedAt) continue;
        latestIssuedAt = issuedAt;
        proposalReaders = { version: p.version, ownerDid, deciders: [...(p.above_cap_approvers ?? [])] };
      } catch {
        // undecodable — names no readers
      }
    }

    const auth: CachedAuthorization = {
      authorizationId: result.authorization_id,
      title: typeof result.title === 'string' && result.title.trim() ? result.title.trim() : undefined,
      boundsHash: checked.boundsHash,  // the signed one (the server's plain bounds_hash is not used)
      contextHash: result.scope_hash,  // v0.7: wire field renamed context_hash -> scope_hash
      profileId: result.profile_id,
      path: result.profile_id,
      frame: bounds,                   // compat alias
      bounds,                          // verified against the signed bounds_hash
      attestations: attestations.map(a => ({
        domain: a.domain,
        blob: a.blob,
        expiresAt: a.expires_at,
      })),
      requiredDomains: result.required_domains ?? [],
      attestedDomains: result.attested_domains ?? [],
      deferredCommitmentDomains: result.deferred_commitment_domains ?? [],
      signedCommitmentMode,
      mandateId,
      mandateIds,
      mandateVersion,
      signedExpiresAt,
      proposalReaders,
      subjects,
      complete: result.complete,
      groupId,
    };

    // Key by the per-ceremony id — grants can never merge or overwrite.
    this.authorizations.set(auth.authorizationId, auth);
    this.verifiedAt.set(auth.authorizationId, Date.now());
    this.lastKnown.set(auth.authorizationId, { ownerDid: auth.proposalReaders?.ownerDid, mandateId: auth.mandateId });
    // Honoured again: a refusal of an earlier check (e.g. limits that did not match) no longer holds, with or without device keys.
    this.withheld.delete(auth.authorizationId);
    return auth;
  }

  /**
   * Get all cached authorizations (both active and pending).
   */
  getAllAuthorizations(): CachedAuthorization[] {
    const now = Math.floor(Date.now() / 1000);
    const results: CachedAuthorization[] = [];

    for (const [path, auth] of this.authorizations) {
      // WS3 defence-in-depth — see isForeignWorkspace's doc comment.
      if (this.isForeignWorkspace(auth.groupId)) {
        this.invalidate(path); // of another workspace: known, not merely unconfirmed
        continue;
      }
      if (this.stale(path)) continue; // hidden until a re-check confirms it again (see above)
      if (this.isReplaced(auth.authorizationId)) {
        this.authorizations.delete(path);
        continue;
      }
      const hasValid = auth.attestations.some(a => a.expiresAt > now);
      if (hasValid) {
        results.push(auth);
      } else {
        this.authorizations.delete(path);
      }
    }

    return results;
  }

  /**
   * Fetch pending attestations from SP for a domain.
   */
  async getPendingAttestations(domain: string): Promise<SPPendingItem[]> {
    return this.spClient.getPendingAttestations(domain);
  }

  /**
   * Cache an authorization directly (e.g., from SP response after creation).
   */
  cacheAuthorization(auth: CachedAuthorization): void {
    if (this.isReplaced(auth.authorizationId)) return;
    // Key by the per-ceremony id — grants can never merge or overwrite.
    this.authorizations.set(auth.authorizationId, auth);
    this.verifiedAt.set(auth.authorizationId, Date.now());
    this.ending.delete(auth.authorizationId);
  }

  /**
   * Remove a cached authorization by path. Called when the SP reports the
   * attestation has been revoked, so subsequent list calls reflect reality.
   */
  invalidate(path: string, code?: unknown): void {
    this.authorizations.delete(path);
    // Why it went, for the change note ({@link whyGone}): the server's own word, else only that it is not usable here.
    if (code === 'MANDATE_REVOKED') this.ending.set(path, 'revoked');
    else if (code === 'MANDATE_EXPIRED') this.ending.set(path, 'expired');
    else if (!this.ending.has(path)) this.ending.set(path, 'unknown');
  }

  /**
   * Why a mandate is not honoured here any more, when that is KNOWN: an ending the server or the owner's device said, the person's
   * replacement, or a check that refused it. `undefined`: nothing ended it; it was just not confirmed lately (no sign-in, the
   * server unreachable) or never asked about since the start. Words for the AI only; nothing is authorised from it.
   */
  whyGone(authorizationId: string): 'revoked' | 'expired' | 'on_hold' | 'unusable' | undefined {
    if (this.isReplaced(authorizationId)) return 'revoked';
    const held = this.withheld.get(authorizationId);
    if (held?.code === 'mandate_revoked') return 'revoked';
    // Nobody ended it: the device it was given on left the account, and the person can give it again.
    if (held?.code === GIVEN_ON_REMOVED_DEVICE) return 'on_hold';
    const ending = this.ending.get(authorizationId);
    if (ending === 'revoked' || ending === 'revoked_verified' || ending === 'replaced') return 'revoked';
    if (ending === 'expired' || ending === 'expired_signed') return 'expired';
    if (ending === 'unknown' || this.removedHere.has(authorizationId)) return 'unusable';
    if (held && !TRANSIENT_CHECKS.includes(held.code)) return 'unusable';
    // Cached and honoured, but not in the AI's list (hidden for another reason): not usable for it.
    return this.getAuthorization(authorizationId) ? 'unusable' : undefined;
  }

  /** Flag an authorization as needing re-approval (V9/item 9) — see
   *  {@link reapprovalNeeded}'s doc comment. */
  markNeedsReapproval(authorizationId: string): void {
    this.reapprovalNeeded.add(authorizationId);
  }

  /** Whether this authorization was flagged by {@link markNeedsReapproval}. */
  needsReapproval(authorizationId: string): boolean {
    return this.reapprovalNeeded.has(authorizationId);
  }
}
