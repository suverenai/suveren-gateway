/**
 * SP API Client — fetches attestations, public key, and pending attestations from the SP.
 *
 * In container mode, the control-plane pushes the session cookie to the MCP server
 * via the internal /internal/configure endpoint. All SP requests include this cookie.
 */

import { compatNotServed } from '@hap/core/as-versions';
import type { ContentBinding } from '@hap/core';
import { readRefusal } from '@hap/core/refusal';
import { notifyControlPlane } from './cp-notify';
import { clientVersionHeaders } from './client-version';
import { readPairing } from './as-pairing';
import { resolvePinTls } from './as-config';
import { fetchAs, AsTlsMismatchError, type AsFetchPinning } from './as-tls-pin';
import { cpEncryptContent, type ProposalContentWire, type UnreadableReader, type CardContextInput } from './cp-content-client';

/** Why the client currently has no session — distinguishes the default
 *  boot-locked state from one that WAS active and ended, and carries the
 *  REAL reason (not always 'expired') so the agent is told the truth — see
 *  locked-notice.ts. */
export type SPLockReason = 'expired' | 'locked' | 'reconnecting' | 'device-refused' | 'device-alarm' | 'as-key-mismatch' | 'as-tls-mismatch' | 'as-url-changed' | 'managed-wrong-team' | null;

export interface SPAttestationResponse {
  domain: string;
  blob: string;
  expires_at: number;
}

export interface SPAttestationsResult {
  authorization_id: string;
  bounds_hash?: string;   // v0.4
  scope_hash?: string;    // v0.7 (was context_hash)
  /** Gateway-internal field name, kept stable across the v0.7 rename —
   *  populated from the wire's `mandates` key (GET /api/mandates answers
   *  `mandates`, was `attestations` at GET /api/attestations). */
  attestations: (SPAttestationResponse & { commitment?: string })[];
  complete: boolean;
  frame?: Record<string, string | number>;
  bounds?: Record<string, string | number>;  // v0.4
  profile_id?: string;
  path?: string;
  required_domains?: string[];
  attested_domains?: string[];
  deferred_commitment_domains?: string[];
  /** v0.6 — true when the AS has revoked this attestation (drop it from the cache). */
  revoked?: boolean;
  revoked_at?: number;
  /** The title the person gave this mandate when signing it; absent on a mandate that has none. */
  title?: string | null;
}

/** RJ1 — the three ways a reject can resolve. Absent on an on-disk row ⇒
 *  'rejected' (every row predating this never had an outcome). */
export type ProposalOutcome = 'rejected' | 'change_needed' | 'replaced';

export interface SPProposal {
  id: string;
  authorizationId: string;
  profileId: string;
  path: string;
  pendingDomains: string[];
  committedBy: Record<string, { userId: string; at: number }>;
  rejectedBy: { domain: string; userId: string; at: number; outcome?: ProposalOutcome; note?: string; noteEncrypted?: { ciphertext: string; keys: Record<string, { ct: string; enc: string }> } } | null;
  tool: string;
  /**
   * PE1: present only on a legacy (pre-encryption) row. An encrypted row
   * carries `content` instead and `toolArgs` is absent — see
   * resolveProposalToolArgs (lib/proposal-content.ts), the one place that
   * should ever read either field.
   */
  toolArgs?: Record<string, unknown>;
  /** PE1: the sealed toolArgs — present iff `toolArgs` is absent. */
  content?: ProposalContentWire;
  /** PE1: the fingerprint over JCS(toolArgs) — present on every row, legacy or encrypted. */
  contentHash?: string;
  executionContext: Record<string, string | number>;
  /**
   * `refused` (2026-10-12 fix, AS docs/architecture.md §3.4): the Authority
   * Server refused the ticket for an APPROVED proposal — a bound exceeded,
   * discovered after approval — and the proposal can never be executed. The
   * old bug this fixes: the AS used to leave it `executed` in this case
   * (though no ticket was ever issued), which `check-pending-commitments`
   * then reported as a quiet success. An AS without the fix never sends this
   * value — see `refusal`'s doc comment for how this gateway stays correct
   * even talking to one.
   */
  status: 'pending' | 'committed' | 'rejected' | 'expired' | 'executed' | 'refused';
  /** Set by the Authority Server on a waiting proposal whose mandate is dead (see mandateEndedProposalText). */
  mandateEnded?: 'revoked' | 'expired';
  executionResult: unknown | null;
  createdAt: number;
  expiresAt: number;
  /** Set iff status === 'refused' — the AS's own code/message for why. */
  refusal?: { code: string; message: string; at: number };
  // Phase 6 fields
  pendingApprovers?: string[];
  approvedBy?: Record<string, { receiptId: string; at: number }>;
  approverRejectedBy?: { userId: string; reason?: string; at: number; outcome?: ProposalOutcome; note?: string; noteEncrypted?: { ciphertext: string; keys: Record<string, { ct: string; enc: string }> } };
  createdBy?: string;
  /**
   * Device decisions on file (device-keys plan 6.3): only a device session is
   * given them. Each is `{ decision, sig }` as the person's device signed it;
   * the rest of an entry (who, which device) is the Authority Server's word and
   * is never read. Verified by lib/device-decisions.ts, never taken on trust.
   */
  deviceDecisions?: Array<{ decision?: unknown; sig?: unknown } & Record<string, unknown>>;
}

/** Phase 6: authorization summary from the SP, used for above-cap detection. */
export interface SPAuthorizationSummary {
  authorization_id: string;
  bounds_hash?: string;
  profile_id: string;
  above_cap?: boolean;
  approvers_frozen?: string[];
  created_by?: string;
  group_id?: string | null;
  commitment_mode?: 'automatic' | 'review' | null;
  version?: number;
  /**
   * Team-wide count per cumulative bound (and action type), sent only to an
   * active member of the mandate's group. `used` is what the Authority Server
   * checks the bound against: every action type the bound governs.
   */
  cumulative_usage?: Array<{
    field: string;
    action_type?: string;
    kind: 'cumulative_count' | 'cumulative_sum';
    window: string;
    used: number;
    limit?: number | null;
  }>;
}

export interface SPPendingItem {
  authorization_id: string;
  profile_id: string;
  path: string;
  frame: Record<string, string | number>;
  required_domains: string[];
  attested_domains: string[];
  missing_domains: string[];
  created_at: string;
  earliest_expiry: string | null;
  remaining_seconds: number | null;
}

export class SPReceiptError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly body: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SPReceiptError';
  }
}

/**
 * The Authority Server answered 503 and said why in its own words (the rules of a mandate could not be checked just now):
 * that sentence is what the AI is told, on both execution paths. A bare 503 with no message is an outage, handled as before.
 */
export function asRetryLaterMessage(err: unknown): string | null {
  if (!(err instanceof SPReceiptError) || err.statusCode !== 503) return null;
  const first = (err.body as { errors?: Array<{ message?: unknown }> } | undefined)?.errors?.[0];
  return typeof first?.message === 'string' && first.message.length > 0 ? first.message : null;
}

/**
 * The Authority Server refused to CREATE a proposal. Same message as the plain
 * Error this replaced (it extends Error), plus what the refusal said.
 * Since the "no dead proposals" change the server refuses a proposal that
 * could never be ticketed — `MANDATE_REVOKED`, `MANDATE_EXPIRED`,
 * `CUMULATIVE_LIMIT_EXCEEDED` — in the ticket route's envelope
 * `{ approved: false, errors: [{ code, message }] }`. Read `errors[0]`,
 * never the message, to tell them apart (see `refusal`).
 */
export class SPProposalError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly body: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SPProposalError';
  }

  /** The first structured error of the envelope, if the server sent one. */
  get refusal(): { code: string; message?: string; [k: string]: unknown } | undefined {
    const r = readRefusal(this.body, '');
    return r.code ? { ...r.facts, code: r.code, ...(r.message ? { message: r.message } : {}) } : undefined;
  }
}

/**
 * Retry policy for the receipt pre-flight. Only engaged when the AS can dedup
 * a retried request: an `idempotencyKey` (synchronous path) or a `proposalId`
 * (review path — the AS replays the original receipt to the same caller once
 * the proposal committed). Retrying without either risks double-counting, so
 * their absence keeps the old single-attempt behaviour. Delays are kept
 * small (this is on the hot path before every gated tool call) and are
 * injectable so tests can run with zero backoff.
 */
export interface ReceiptRetryConfig {
  /** Total attempts including the first. 1 disables retries. */
  maxAttempts: number;
  /** Backoff before attempt N (1-indexed for retries: delays[0] precedes attempt 2). */
  delaysMs: number[];
}

const DEFAULT_RECEIPT_RETRY: ReceiptRetryConfig = {
  maxAttempts: 3,
  delaysMs: [100, 300],
};

const sleep = (ms: number): Promise<void> =>
  ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();

export class SPClient {
  private sessionCookie = '';
  private apiKey = '';
  private readonly receiptRetry: ReceiptRetryConfig;
  /** Set when a call comes back 401 while we held a session — distinct from
   *  never having logged in. Cleared the moment a fresh cookie is configured. */
  private lockReason: SPLockReason = null;
  /** Single-flight per client instance: only the FIRST 401 after a session
   *  was active tells the control plane. Concurrent in-flight calls that were
   *  all sent under the same now-dead cookie would otherwise all report it. */
  private sessionExpiredNotified = false;
  /** Same single-flight shape, for a TLS pin mismatch (as-tls-pin.ts). */
  private tlsMismatchNotified = false;

  constructor(
    private baseUrl: string,
    receiptRetry: Partial<ReceiptRetryConfig> = {},
    /** Where as-pairing.json / config.json live — needed to read the TLS pin
     *  and the pin-tls setting on every call. Optional so existing
     *  constructions (and this class's own unit tests) that pass only a
     *  baseUrl keep working unpinned, exactly as before pin-tls existed. */
    private dataDir?: string,
  ) {
    this.receiptRetry = { ...DEFAULT_RECEIPT_RETRY, ...receiptRetry };
  }

  /** Opt-in TLS pinning (as-tls-pin.ts) for every call THIS client makes.
   *  Re-read live on each call rather than cached — same reasoning as
   *  AttestationCache.getPublicKey's pin check: a pin or setting change
   *  must take effect on the very next call, not the next restart. Never
   *  allowed to CAPTURE a new pin here — only the control plane's sign-in
   *  exchange (as-challenge.ts) does that; this client only enforces. */
  private tlsPinning(): AsFetchPinning {
    if (!this.dataDir) return { enforce: false };
    const pin = readPairing(this.dataDir);
    return {
      enforce: resolvePinTls(this.dataDir),
      pinnedSpkiHex: pin && pin.asUrl === this.baseUrl ? pin.tlsSpkiPinHex : undefined,
    };
  }

  /** The AS base URL this client talks to (for provenance records). */
  get url(): string {
    return this.baseUrl;
  }

  setApiKey(key: string): void {
    this.apiKey = key;
  }

  setSessionCookie(cookie: string): void {
    this.sessionCookie = cookie;
    // A freshly configured cookie means the control plane just (re)authenticated
    // us — any prior "the session ended" state no longer applies. Both
    // single-flight notify flags reset here: without resetting
    // tlsMismatchNotified, a SECOND relay episode after re-signing-in never
    // notified the control plane again (it had already fired once, in a
    // process that never restarts), so the UI kept showing "signed in" while
    // every gated call was silently refusing.
    this.lockReason = null;
    this.sessionExpiredNotified = false;
    this.tlsMismatchNotified = false;
  }

  /**
   * Drop the session because the control plane learned (by whatever path —
   * one of OUR calls 401ing, its own AS proxy 401ing, or an AS key mismatch)
   * that it ended. Idempotent: safe to call redundantly from the
   * control-plane's push.
   *
   * @param reason Defaults to 'expired' for the original caller (a 401 really
   *   does mean the session ended) — but the control plane's own lock
   *   procedures (session-lock.ts) know the REAL reason and must pass it, or
   *   an agent told "your sign-in ended, sign in again" for an AS key
   *   mismatch would be sent to a sign-in that is itself refused.
   */
  clearSession(reason: Exclude<SPLockReason, null> = 'expired'): void {
    this.sessionCookie = '';
    this.lockReason = reason;
  }

  /** Why we are currently locked, if known. `null` means the default
   *  boot-locked case (nobody has signed in yet this run). */
  getLockReason(): SPLockReason {
    return this.sessionCookie === '' ? this.lockReason : null;
  }

  /**
   * Has anyone signed in yet this run?
   *
   * The control-plane pushes the session cookie on login, so its absence means
   * the vault is locked — the gateway is up and answering, but it cannot read
   * authorizations or credentials. Callers MUST distinguish that from "this
   * user has no authorizations": the two look identical from the outside, and
   * reporting the latter sends someone off to create authorizations when all
   * they needed to do was enter their API key.
   */
  isUnlocked(): boolean {
    return this.sessionCookie !== '';
  }

  private async fetch(path: string, init?: RequestInit): Promise<Response> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      // Identify the caller so the AS can answer "what is deployed against
      // me?" and name a version in an upgrade instruction. Advisory only —
      // never used for authorization. Sent on every call, not just receipts,
      // so the picture is not skewed toward one endpoint.
      ...clientVersionHeaders(),
      ...(init?.headers as Record<string, string>),
    };

    if (this.sessionCookie) {
      // A gateway that signed in by its device key holds a bearer token
      // (`Bearer <token>`, pushed by the control plane); every other gateway
      // holds the AS session cookie, sent exactly as before.
      if (this.sessionCookie.startsWith('Bearer ')) headers['Authorization'] = this.sessionCookie;
      else headers['Cookie'] = this.sessionCookie;
    }

    if (this.apiKey) {
      headers['X-API-Key'] = this.apiKey;
    }

    // The credential THIS request is sent with: a 401 answers it, not whatever is held when the answer arrives.
    const sentWith = this.sessionCookie;
    let res: Response;
    try {
      const result = await fetchAs(url, { ...init, headers }, this.tlsPinning());
      res = result.res;
    } catch (err) {
      if (err instanceof AsTlsMismatchError) {
        // Caught at the transport layer — no bytes of this request's
        // headers/body (including any session cookie / X-API-Key) reached
        // the network. Lock exactly like a 401 below, but with the real
        // reason, and tell the control plane so it locks the whole gateway
        // (createAsTlsMismatchLock in session-lock.ts) rather than just this
        // one client silently refusing call after call.
        this.sessionCookie = '';
        this.lockReason = 'as-tls-mismatch';
        if (!this.tlsMismatchNotified) {
          this.tlsMismatchNotified = true;
          void notifyControlPlane('as-tls-mismatch');
        }
      }
      throw err;
    }

    // The AS answering 401 to a request WE sent under an active session means
    // the session ended server-side (30-day expiry, or revoked on
    // suspension/deletion/key change) — never that we were never logged in
    // (that case has no cookie to lose). Clear our copy immediately so every
    // OTHER in-flight or subsequent call also reads "locked" without waiting
    // for the control plane's round trip, and tell the control plane once so
    // it can lock the whole gateway and tell the human. A network error or a
    // 5xx never reaches here as a 401 — those stay fail-closed but NOT locked.
    // An answer to a credential that was dropped or replaced meanwhile says nothing new: it must not end the new session, nor
    // overwrite the reason already told (a second 401 turned `reconnecting` into `expired`, "press Connect").
    if (res.status === 401 && sentWith !== '' && sentWith === this.sessionCookie) {
      // A device session (a bearer token) ending never locks the gateway: the control plane keeps the vault open and signs in
      // again by its key (device-signin.ts sessionLost). Say that, not "sign-in ended", until the new token arrives.
      const wasDeviceSession = sentWith.startsWith('Bearer ');
      this.sessionCookie = '';
      this.lockReason = wasDeviceSession ? 'reconnecting' : 'expired';
      if (!this.sessionExpiredNotified) {
        this.sessionExpiredNotified = true;
        void notifyControlPlane('session-expired');
      }
    }

    return res;
  }

  /**
   * Get SP public key.
   */
  async getPublicKey(): Promise<string> {
    const res = await this.fetch('/api/as/pubkey');
    if (!res.ok) throw new Error(`SP pubkey request failed: ${res.status}`);
    const data = await res.json() as { publicKey: string };
    return data.publicKey;
  }

  /**
   * GET /api/as/compat — what this Authority Server speaks (protocol.md ->
   * Version negotiation). Unauthenticated, so a gateway can check it at
   * startup before any session exists (V7: fail closed when the AS does
   * not list our protocol version among `supportedVersions`, rather than
   * discovering it call-by-call once a tool is actually invoked).
   */
  async getCompat(): Promise<{ protocolVersion?: unknown; supportedVersions?: unknown }> {
    const res = await this.fetch('/api/as/compat');
    // B1: no endpoint at all is an answer — a server older than every version this gateway speaks (as-versions.ts).
    if (res.status === 404) throw compatNotServed(404);
    if (!res.ok) throw new Error(`SP compat request failed: ${res.status}`);
    // A pre-v0.7 AS answers this path too, but without `supportedVersions`
    // at all — the caller (shared-state.ts#checkAsCompat) reads this
    // defensively rather than assuming the v0.7 shape.
    return res.json() as Promise<{ protocolVersion?: unknown; supportedVersions?: unknown }>;
  }

  /**
   * WS3 defence-in-depth (work-plan "Added 2026-10-11 — an account is
   * Personal OR in one team"): the account's active TEAM id, or null when
   * it currently has none (Personal mode) — `GET /api/groups/me`. Used only
   * by AttestationCache.refreshActiveWorkspace, never on the hot tool-call
   * path (it makes a live AS call).
   */
  async getActiveTeamGroupId(): Promise<string | null> {
    const res = await this.fetch('/api/groups/me');
    if (!res.ok) throw new Error(`SP groups/me request failed: ${res.status}`);
    const data = await res.json() as { group?: { id?: string } | null };
    return data.group?.id ?? null;
  }

  /**
   * The account's own Personal group id — `GET /api/groups`, the entry
   * with `isPersonal`. Same caller/purpose as {@link getActiveTeamGroupId}:
   * together they resolve "the active workspace" (the active team if any,
   * else Personal) without the gateway ever guessing at an id shape.
   */
  async getPersonalGroupId(): Promise<string | null> {
    const res = await this.fetch('/api/groups');
    if (!res.ok) throw new Error(`SP groups request failed: ${res.status}`);
    const data = await res.json() as { groups?: Array<{ id?: string; isPersonal?: boolean }> };
    // null must mean "the account has no Personal workspace" (a team-only Authority Server), never "could not tell":
    // an answer without a `groups` list is not an answer.
    if (!Array.isArray(data.groups)) throw new Error('SP groups answer has no groups list');
    const personal = data.groups.find(g => g.isPersonal);
    return personal?.id ?? null;
  }

  /**
   * Get all mandates for an authorization id.
   *
   * v0.7: moved from GET /api/attestations (which now answers 410) to
   * GET /api/mandates.
   */
  async getAttestations(authorizationId: string): Promise<SPAttestationsResult> {
    const res = await this.fetch(`/api/mandates?authorization_id=${encodeURIComponent(authorizationId)}`);
    if (!res.ok) throw new Error(`SP mandates request failed: ${res.status}`);
    // v0.7: the response key is `mandates` (was `attestations`) — map onto
    // this gateway's own stable internal field name at the boundary.
    const body = await res.json() as Omit<SPAttestationsResult, 'attestations'> & {
      mandates?: SPAttestationsResult['attestations'];
      attestations?: SPAttestationsResult['attestations'];
    };
    return { ...body, attestations: body.mandates ?? body.attestations ?? [] };
  }

  /**
   * What became of each of the caller's mandates in the active workspace
   * (GET /api/mandates/mine: `status` is active | pending | revoked | expired).
   * Only so a list can say "the last one was revoked"; nothing is authorised from it.
   */
  async getMyMandateStatuses(): Promise<Array<{ profileId: string; status: string; createdAt: number }>> {
    const res = await this.fetch('/api/mandates/mine');
    if (!res.ok) throw new Error(`SP mandates request failed: ${res.status}`);
    const data = await res.json() as { mandates?: Array<{ profileId: string; status: string; createdAt: number }> };
    return data.mandates ?? [];
  }

  /**
   * Get pending mandates for a domain.
   *
   * v0.7: moved from GET /api/attestations/pending (which now answers 410)
   * to GET /api/mandates/pending.
   */
  async getPendingAttestations(domain: string): Promise<SPPendingItem[]> {
    const res = await this.fetch(`/api/mandates/pending?domain=${encodeURIComponent(domain)}`);
    if (!res.ok) throw new Error(`SP pending request failed: ${res.status}`);
    const data = await res.json() as { pending: SPPendingItem[] };
    return data.pending;
  }

  /**
   * Request a signed receipt from the SP.
   *
   * v0.4:
   * - For automatic-mode attestations, this is the pre-flight check before
   *   tool execution — the SP enforces bounds/limits and returns a signed
   *   receipt on success.
   * - For review-mode attestations, the gateway first submits a proposal,
   *   waits for domain owners to commit, then calls postReceipt with the
   *   `proposalId` (and the original `toolArgs`). The SP verifies the
   *   proposal match, atomically transitions it to `executed`, and signs a
   *   receipt bound to the proposal.
   *
   * Response envelope (v0.4):
   *   { approved: true, receipt: {...} }                     — on success
   *   { approved: false, errors: [{code, message, ...}] }    — on rejection
   *
   * Errors throw SPReceiptError with the structured `errors` array in `body`.
   */
  async postReceipt(data: {
    /** The per-ceremony authorization id — the receipt's grant reference. */
    authorizationId: string;
    /** Optional cross-check: must match the record's fingerprint when sent. */
    boundsHash?: string;
    /** v0.8 (protocol.md → Ticket Request Schema, rule 1): the signed `mandate_id`
     *  of the mandate being exercised; the AS resolves by it and refuses a
     *  `boundsHash` that disagrees. Sent whenever this gateway knows it. */
    mandateId?: string;
    profileId: string;
    action: string;
    actionType?: string;
    executionContext: Record<string, unknown>;
    amount?: number;
    proposalId?: string;
    toolArgs?: Record<string, unknown>;
    /**
     * v0.4 M3 — replay protection. A stable key for THIS logical tool call,
     * generated once by the caller and reused across retries. The AS dedups
     * on it: if a transient failure hides a response after the AS already
     * committed, the retry returns the original receipt instead of counting
     * a second time. Supplying it also enables the retry loop below; without
     * it we fall back to a single attempt (retrying blind would double-count).
     */
    idempotencyKey?: string;
    /**
     * v0.5 Content Provenance (optional). A content fingerprint the Gatekeeper
     * computed from the action's content per the profile's content_binding. The
     * AS signs it into the receipt verbatim and NEVER receives the content
     * itself — only this hash. Omitted when the profile declares no binding.
     */
    contentHash?: string;
    /**
     * How to reproduce {@link contentHash}. Required iff contentHash is set.
     * This is the whole wire payload for the binding (the AS signs it verbatim
     * into the receipt, see `receiptData.contentBinding` in its receipt route):
     * `{version, kind}` for a v1 binding, plus `fields` for a v0.6 declared-
     * field binding — that is exactly what `computeContentBinding` produces.
     * A verifier reads `required_fields`/`appliesTo` from the published
     * profile, so they are not sent, and the hash preimage never is.
     */
    contentBinding?: Pick<ContentBinding, 'version' | 'kind' | 'fields'>;
    /**
     * PE1 (review path only): the fingerprint — sha256: + hex over
     * hap-core JCS(toolArgs) — of the toolArgs this gateway resolved
     * (decrypted, or read plain on a legacy row) and is about to execute.
     * The AS compares it against its own stored `content_hash` and refuses
     * (no content echoed) on a mismatch — see computeProposalContentHash.
     */
    proposalContentHash?: string;
  }): Promise<{ receipt: Record<string, unknown>; idempotent: boolean }> {
    const { proposalContentHash, ...rest } = data;
    const body = JSON.stringify({
      ...rest,
      // v0.8 wire name is `proposalContentHash`; today's AS reads the
      // Suveren-internal `proposal_content_hash`. Both are sent through the
      // transition (same value); the AS of Track B reads the normative one.
      ...(proposalContentHash ? { proposal_content_hash: proposalContentHash, proposalContentHash } : {}),
    });
    // Retries are only safe when the AS can dedup them: an idempotencyKey on
    // the synchronous path, or a proposalId on the review path (the AS replays
    // the original receipt to the same caller after the proposal committed).
    // Neither → one shot.
    const maxAttempts =
      data.idempotencyKey || data.proposalId ? this.receiptRetry.maxAttempts : 1;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const isLast = attempt === maxAttempts;

      let res: Response;
      try {
        // v0.7: moved from POST /api/as/receipt, which now answers 410.
        res = await this.fetch('/api/as/ticket', { method: 'POST', body });
      } catch (err) {
        // Network-level failure (connection refused, reset, DNS). The request
        // may or may not have reached the AS — but because it carried the
        // idempotency key, retrying is safe: a committed receipt comes back
        // unchanged, an un-received one is processed for the first time.
        lastError = err;
        if (isLast) throw err;
        await sleep(this.receiptRetry.delaysMs[attempt - 1] ?? 0);
        continue;
      }

      const respBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;

      // 5xx is a transient server fault — retry with the same key.
      if (res.status >= 500 && !isLast) {
        lastError = new SPReceiptError(
          `SP receipt request failed: ${res.status}`,
          res.status,
          respBody,
        );
        await sleep(this.receiptRetry.delaysMs[attempt - 1] ?? 0);
        continue;
      }

      // Any 4xx (limit exceeded, approval_required, mismatch, not-authorized)
      // is a definitive answer from the AS — fail closed, never retry.
      if (!res.ok || respBody.approved === false) {
        throw new SPReceiptError(readRefusal(respBody, `SP receipt request failed: ${res.status}`).message, res.status, respBody);
      }

      // `idempotent: true` means the AS did NOT issue a new ticket — it
      // replayed the original for a request it had already served (same
      // idempotencyKey, or a proposal already `executed`). The caller must
      // treat that as "you may already have run this", not as a fresh grant.
      // v0.7: the success body's key is `ticket` (was `receipt`); this
      // client's own return field name (`receipt`) stays, for every
      // existing caller that destructures it.
      return {
        receipt: respBody.ticket as Record<string, unknown>,
        idempotent: respBody.idempotent === true,
      };
    }

    // Unreachable in practice — the loop either returns, throws, or continues.
    throw lastError ?? new Error('postReceipt: retries exhausted');
  }

  /**
   * Submit a proposal for deferred commitment review.
   * Phase 6: accepts optional pendingApprovers and createdBy for above-cap routing.
   *
   * PE1: toolArgs is encrypted (via the control plane's vault + the AS's
   * registered public keys — cp-content-client.ts) before it ever reaches
   * this method's request body; only the sealed `content` is sent, never
   * `tool_args`. `recipientUserIds` are who besides the submitter (added by
   * the control plane itself) must be able to read it back: the mandate
   * owner, every pending approver (above-cap path), or every active member
   * holding a pending domain (deferred-domain path) — decision 3 of the
   * PE1 brief. `unreadableFor` is G4: anyone in that set with no registered
   * end-to-end key — the proposal is still created for everyone who CAN
   * read it; the caller reports who cannot.
   */
  async submitProposal(data: {
    authorizationId: string;
    profileId: string;
    path: string;
    pendingDomains: string[];
    tool: string;
    toolArgs: Record<string, unknown>;
    executionContext: Record<string, string | number>;
    recipientUserIds: string[];
    // Phase 6
    pendingApprovers?: string[];
    createdBy?: string;
    /** v0.8 — the normative proposal object names the mandate, its bounds
     *  hash and the action type beside the readable fields (protocol.md →
     *  Proposals — what the Authority Server receives). */
    mandateId?: string;
    boundsHash?: string;
    actionType?: string;
    /** v0.8 — present only under a 0.8 mandate: name `readers`,
     *  `unreadable` and `encrypted_keys` by DID (the owner plus the signed
     *  deciders); `keys` stays keyed by account id for 0.40 gateways. */
    readers?: { ownerDid: string; deciders: string[] };
    /** Device keys, step 8: the gateway's own display rules, execution mapping, linked record and version, sealed beside the content. */
    cardContext?: CardContextInput;
  }): Promise<{ proposal: SPProposal; unreadableFor: string[]; unreadableReaders?: UnreadableReader[] }> {
    const { content, unreadableFor, unreadableReaders } = await cpEncryptContent(data.toolArgs, data.recipientUserIds, data.readers, data.cardContext);

    const res = await this.fetch('/api/proposals', {
      method: 'POST',
      body: JSON.stringify({
        authorization_id: data.authorizationId,
        profile_id: data.profileId,
        path: data.path,
        pending_domains: data.pendingDomains,
        tool: data.tool,
        // v0.8 normative object, beside the Suveren-internal fields today's AS
        // reads: `content` carries `encrypted_keys`/`readers`/`unreadable` with
        // the legacy `keys`/`hash`; the fingerprint travels as
        // `proposalContentHash`; the operation as `action` + `actionType`.
        content,
        proposalContentHash: content.hash,
        action: data.tool,
        ...(data.actionType ? { actionType: data.actionType } : {}),
        ...(data.mandateId ? { mandateId: data.mandateId } : {}),
        ...(data.boundsHash ? { boundsHash: data.boundsHash } : {}),
        execution_context: data.executionContext,
        executionContext: data.executionContext,
        // Phase 6
        ...(data.pendingApprovers && data.pendingApprovers.length > 0
          ? { pending_approvers: data.pendingApprovers }
          : {}),
        ...(data.createdBy ? { created_by: data.createdBy } : {}),
      }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({})) as Record<string, unknown>;
      throw new SPProposalError(readRefusal(body, `SP proposal submission failed: ${res.status}`).message, res.status, body);
    }

    // A proposal now exists and a human has to act on it — but this process
    // talks to the Authority Server directly, so the control plane (which owns
    // the tab badge and the desktop notification) would otherwise never know.
    // Content-free, fire-and-forget: the ping must never delay or fail a
    // proposal that was created successfully.
    void notifyControlPlane('proposal-added');

    const body = await res.json() as { proposal: SPProposal };
    return { proposal: body.proposal, unreadableFor, ...(unreadableReaders && unreadableReaders.length > 0 ? { unreadableReaders } : {}) };
  }

  /**
   * Phase 6: Fetch the authorization summary by its per-ceremony id.
   * Used to read aboveCap and approversFrozen at action time.
   */
  async getAuthorizationSummary(authorizationId: string): Promise<SPAuthorizationSummary | null> {
    const res = await this.fetch(`/api/authorizations/${encodeURIComponent(authorizationId)}`);
    if (res.status === 404) return null;
    if (!res.ok) return null;
    return res.json() as Promise<SPAuthorizationSummary>;
  }

  /**
   * One proposal by id, whatever its status — `GET /api/proposals/:id`
   * (the AS admits the creator, an approver, or the authorization's owner;
   * this gateway only ever calls it for an id it itself submitted, via
   * proposalSubmissions, so the creator case always applies). Used by the
   * `/internal/my-pending-proposals` stand-in (bin/http.ts) — see that
   * route's doc comment for why it exists at all: the AS has no endpoint
   * to list "proposals I created" scoped by creator, only `?domain=`,
   * `?status=committed/rejected`, and `?approver=me`, none of which ever
   * match an above-cap proposal that has no pendingDomains unless the
   * caller also happens to be a pendingApprover.
   */
  async getProposal(id: string): Promise<SPProposal | null> {
    const res = await this.fetch(`/api/proposals/${encodeURIComponent(id)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`SP proposal request failed: ${res.status}`);
    const data = await res.json() as { proposal: SPProposal };
    return data.proposal;
  }

  /**
   * Get proposals that have been fully committed and are ready for execution.
   */
  async getCommittedProposals(): Promise<SPProposal[]> {
    const res = await this.fetch('/api/proposals?status=committed');
    if (!res.ok) throw new Error(`SP committed proposals request failed: ${res.status}`);
    const data = await res.json() as { proposals: SPProposal[] };
    return data.proposals;
  }

  /**
   * RJ4 — the same proposals a human just rejected, sent back for a change,
   * or replaced with their own mandate (all three outcomes live under
   * `status: 'rejected'`, see `ProposalOutcome`). Polled on the SAME tick as
   * {@link getCommittedProposals} (bin/http.ts) so the outcome outbox learns
   * about them without a second AS polling loop.
   */
  async getRejectedProposals(): Promise<SPProposal[]> {
    const res = await this.fetch('/api/proposals?status=rejected');
    if (!res.ok) throw new Error(`SP rejected proposals request failed: ${res.status}`);
    const data = await res.json() as { proposals: SPProposal[] };
    return data.proposals;
  }

  /**
   * Look up ONE proposal by id, whatever its status. `null` when the AS has no
   * such proposal (or the caller may not see it).
   *
   * Distinct from {@link getCommittedProposals}, which answers only "is this
   * ready to execute?". Asking "what happened to this proposal?" through that
   * list makes pending, executed, rejected and a wrong id look identical —
   * which is how a caller ends up retrying work that already ran.
   */
  async getProposalById(id: string): Promise<SPProposal | null> {
    const res = await this.fetch(`/api/proposals/${encodeURIComponent(id)}`);
    if (res.status === 404 || res.status === 403) return null;
    if (!res.ok) throw new Error(`SP proposal request failed: ${res.status}`);
    const data = await res.json() as { proposal: SPProposal };
    return data.proposal ?? null;
  }

  /**
   * A person's device chain as the Authority Server holds it (`GET /api/devices/chain`,
   * device sessions only). The answer is the Authority Server's word: the caller verifies
   * every entry with hap-core against a root DID it got from a signed mandate. `null`
   * when the Authority Server has no chain for that DID.
   */
  async getDeviceChain(did: string): Promise<{ entries: unknown[]; head: { seq: number; hash: string } | null } | null> {
    const res = await this.fetch(`/api/devices/chain?did=${encodeURIComponent(did)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`SP device chain request failed: ${res.status}`);
    const data = await res.json() as { entries?: unknown; head?: { seq?: unknown; hash?: unknown } | null };
    if (!Array.isArray(data.entries)) throw new Error('SP device chain answer is not a chain');
    const h = data.head;
    return {
      entries: data.entries,
      head: h && typeof h.seq === 'number' && typeof h.hash === 'string' ? { seq: h.seq, hash: h.hash } : null,
    };
  }

  /**
   * The grants stored for a mandate (device-keys plan 4.4, step 13): `{ grant, sig, check }` as the owner's device signed
   * them, with the version and op. Everything is carried by the Authority Server and verified by the caller with hap-core;
   * nothing here is believed. `[]` when the Authority Server holds none (or lets this session read none).
   */
  async getMandateGrants(mandateId: string): Promise<Array<{ mandate_version: number; op: string; grant: unknown; sig: unknown; check: unknown }>> {
    const res = await this.fetch(`/api/mandates/${encodeURIComponent(mandateId)}/grants`);
    if (!res.ok) throw new Error(`SP mandate grants request failed: ${res.status}`);
    const data = await res.json() as { grants?: unknown };
    if (!Array.isArray(data.grants)) throw new Error('SP mandate grants answer is not a list');
    return data.grants.filter((g): g is { mandate_version: number; op: string; grant: unknown; sig: unknown; check: unknown } =>
      typeof g === 'object' && g !== null && typeof (g as { mandate_version?: unknown }).mandate_version === 'number' && typeof (g as { op?: unknown }).op === 'string');
  }

  // NOTE: v0.3 used POST /api/proposals/{id}/resolve with action: 'executed'
  // to mark a proposal as executed after the gateway ran the tool. In v0.4
  // the committed→executed transition is atomic with receipt issuance, so
  // this helper was removed. Use postReceipt({ proposalId }) instead.
}
