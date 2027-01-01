/**
 * Shared State — singleton that lives at the HTTP server level, reused across MCP connections.
 *
 * Holds one SPClient, one AttestationCache, and one GateStore.
 */

import { ReplacedMandates } from './replaced-mandates';
import { SPClient } from './sp-client';
import { AttestationCache, AsKeyMismatchError, type CachedAuthorization } from './attestation-cache';
import { controlPlaneDevice, deviceKeysEnabled } from './device-decisions';
import { makeGrantGate } from './mandate-grants';
import { gateStoreHold, type BodyHold } from './mandate-bodies';
import { GateStore, type GateContent, type GateEntry } from './gate-store';
import { ExecutionLog } from './execution-log';
import { DenialLog } from './denial-log';
import { notifyControlPlane } from './cp-notify';
import { ReceiptArchive, ArchiveWriteError, type ArchivedAttestation } from './receipt-archive';
import { ExecutionJournal } from './execution-journal';
import { ExecutionResultStore } from './execution-result-store';
import { ApprovedArgsStore } from './approved-args-store';
import { ProposalSubmissionStore } from './proposal-submission-store';
import { PreviewLog } from './preview-log';
import { OutcomeOutbox } from './outcome-outbox';
import { ChangeLedger } from './change-notice';
import { MCPGatekeeper } from './gatekeeper';
import { ReportStore } from './report/report-store';
import { SUPPORTED_VERSIONS } from '@hap/core';
import { AsVersionsCheck, COMPAT_NOT_SERVED } from '@hap/core/as-versions';

/** B1 — how long a gated call (or an approved proposal's run) waits for the Authority Server's version answer when none is in yet. */
export const AS_VERSIONS_WAIT_MS = 5_000;

/** B1 — what a gated call is told while the Authority Server's versions are not confirmed (before the first answer, or no answer). */
export const AS_VERSIONS_UNCONFIRMED =
  // Approved 2026-12-29 (text round item 27 B).
  'No action can run yet: the gateway is still checking that its Authority Server fits it. It keeps checking by itself. ' +
  'Tell the person, and try again in a minute. No ticket was requested.';

/** B1 — the close of every "does not fit" refusal (approved 2026-12-29, text round item 28 B). The endpoint details stay in the log. */
export const AS_INCOMPATIBLE_CLOSE =
  'No action under a mandate can run. Tell the person: the gateway or the Authority Server needs an update; the gateway checks again every 10 minutes.';

export interface EnrichedAuthorization extends CachedAuthorization {
  gateContent: GateContent | null;
  // v0.4 fields merged from gate store (may override cache values)
  context?: Record<string, string | number>;
  contextHash?: string;
  /** V9/item 9 — see attestation-cache.ts's `reapprovalNeeded`. */
  needsReapproval?: boolean;
}

export class SharedState {
  readonly spClient: SPClient;
  readonly cache: AttestationCache;
  readonly gateStore: GateStore;
  /** Mandates the person replaced; no longer honoured here (replaced-mandates.ts). */
  readonly replacedMandates: ReplacedMandates;
  readonly executionLog: ExecutionLog;
  readonly denialLog: DenialLog;
  readonly receiptArchive: ReceiptArchive;
  /** The one current evidence-backed report the user's AI has written —
   *  see report/report-store.ts. Vault-encrypted, like the stores above. */
  readonly reportStore: ReportStore;
  /** Which tickets this Gatekeeper has executed — the "one execution per ticket" half of exactly-once. */
  readonly executionJournal: ExecutionJournal;
  /** The content half of what executionJournal records — see execution-result-store.ts. */
  readonly executionResults: ExecutionResultStore;
  /** The approved arguments of a review-path proposal, sealed, from just before its ticket request until it started —
   *  see approved-args-store.ts (re-check R2 F1). */
  readonly approvedArgs: ApprovedArgsStore;
  /** What THIS gateway submitted for each review-mode proposal it created —
   *  see ticket-verify.ts / commitments.ts. */
  readonly proposalSubmissions: ProposalSubmissionStore;
  /** AU3 — local, content-free record of preview reads. See preview-log.ts. */
  readonly previewLog: PreviewLog;
  /** RJ4 — rejection/change-needed/replaced outcomes awaiting one-time
   *  delivery to the AI on its next tool call. See outcome-outbox.ts. */
  readonly outcomeOutbox: OutcomeOutbox;
  /** What each app was last told about the brief and mandates — see change-notice.ts. */
  readonly changeLedger: ChangeLedger;
  readonly gatekeeper: MCPGatekeeper;

  /**
   * V7 + B1 — does the paired Authority Server speak a protocol version this gateway speaks? Read from GET /api/as/compat by
   * {@link startAsVersionsCheck} (once at process start, bin/http.ts), retried while there is no answer
   * (`@hap/core/as-versions`). Only `compatible` lets a gated call through: before the first answer (`checking`) and while the
   * server does not answer (`unreachable`) every gated tool call refuses, exactly like an incompatible server does — "not
   * checked yet" is not "compatible" (gate G5: fail closed when unsure).
   */
  readonly asVersions: AsVersionsCheck;
  /** v0.8: whether the paired Authority Server lists 0.8 among its supportedVersions —
   * read at start-up ({@link checkAsCompat}); false until known. Where the wire
   * shape differs between a 0.7 and a 0.8 AS (today: nothing), this is the switch. */
  asSpeaks08 = false;
  /** v0.8: the paired AS's supportedVersions as read at start-up; null until
   * known. A mandate whose signed version is not in it can no longer be
   * exercised (protocol.md → Version negotiation, rule 3: a v0.8 AS issues no
   * ticket against a v0.7 mandate) and is shown as needing to be signed again
   * before any call is refused for it. */
  asSupportedVersions: string[] | null = null;

  /** The refusal only when it is final for this run (an incompatible server): what the AI's start message names up front. The
   *  passing states (no answer yet) are not put there — the start message lives for the whole session. */
  get asIncompatibleRefusal(): string | null {
    return this.asVersions.state === 'incompatible' ? this.asVersionRefusal : null;
  }

  /**
   * Non-null: every gated tool call MUST refuse with this text before anything else (tool-proxy.ts). Null only once the
   * Authority Server has answered with a version in common.
   */
  get asVersionRefusal(): string | null {
    const v = this.asVersions.verdict;
    switch (this.asVersions.state) {
      case 'compatible': return null;
      case 'incompatible':
        // B1: the server is asked again every 10 minutes, so the old "then restart" is no longer needed. One lead per case, then
        // the same close (approved 2026-12-29, text round item 28 B).
        if (v && !v.compatible && v.listed) {
          return `This gateway and its Authority Server speak different protocol versions (server: [${v.supported.join(', ')}]; gateway: [${SUPPORTED_VERSIONS.join(', ')}]). ` +
            AS_INCOMPATIBLE_CLOSE;
        }
        if (v && !v.compatible && v.answered === COMPAT_NOT_SERVED) {
          return `This Authority Server is older than every protocol version this gateway speaks. ${AS_INCOMPATIBLE_CLOSE}`;
        }
        return `This Authority Server does not say which protocol versions it speaks. ${AS_INCOMPATIBLE_CLOSE}`;
      default:
        return AS_VERSIONS_UNCONFIRMED;
    }
  }

  /**
   * @param dataDir Passed to the AttestationCache so it can enforce AS key
   *   pinning (as-pairing.ts), and to the SPClient so it can enforce opt-in
   *   TLS pinning (as-tls-pin.ts). Optional for backward compat with
   *   existing constructions/tests that pass only a URL — those get
   *   unpinned trust-on-first-use behavior, same as before pinning existed.
   */
  constructor(spUrl: string, gateStorePath?: string, dataDir?: string) {
    this.spClient = new SPClient(spUrl, undefined, dataDir);
    this.asVersions = new AsVersionsCheck({
      fetchCompat: () => this.spClient.getCompat(),
      ours: SUPPORTED_VERSIONS,
      onChange: (state, verdict) => {
        if (verdict) {
          this.asSupportedVersions = verdict.supported;
          this.asSpeaks08 = verdict.supported.includes('0.8');
        }
        if (state === 'incompatible') console.error(`[Suveren MCP] ${this.asVersionRefusal}`);
        else if (state === 'unreachable') console.error('[Suveren MCP] Authority Server versions not confirmed yet (no answer from /api/as/compat); retrying.');
      },
    });
    this.cache = new AttestationCache(this.spClient, dataDir);
    // Device keys (step 13): a mandate of a chain account is cached only with the grant of its owner's device. A gateway with the
    // switch off sets nothing, and the cache is the one of every earlier release.
    if (deviceKeysEnabled()) {
      this.cache.setGrantGate(makeGrantGate({ sp: this.spClient, cp: controlPlaneDevice, bodies: this.bodyHold() }));
      this.cache.useNotStanding(() => controlPlaneDevice.notStanding!());
    }
    // The re-check runs in both modes: an ended mandate stops reads within about five minutes.
    this.cache.startGrantRecheck();
    this.gateStore = new GateStore(gateStorePath);
    this.replacedMandates = new ReplacedMandates(gateStorePath);
    this.cache.useReplacedMandates((id) => this.replacedMandates.has(id));
    // Only with a sign-in: without one the server answers nothing about them.
    this.cache.useStoredGates(() => (this.spClient.isUnlocked() ? this.gateStore.getAll().map(g => g.authorizationId) : []));
    this.cache.usePinnedBounds((id) => this.gateStore.get(id)?.boundsHash);
    this.executionLog = new ExecutionLog(gateStorePath);
    this.denialLog = new DenialLog(gateStorePath);
    this.receiptArchive = new ReceiptArchive(gateStorePath);
    this.reportStore = new ReportStore(gateStorePath);
    this.executionJournal = new ExecutionJournal(gateStorePath);
    this.executionResults = new ExecutionResultStore(gateStorePath);
    this.approvedArgs = new ApprovedArgsStore(gateStorePath);
    this.proposalSubmissions = new ProposalSubmissionStore(gateStorePath);
    this.previewLog = new PreviewLog(gateStorePath);
    this.outcomeOutbox = new OutcomeOutbox(gateStorePath);
    this.changeLedger = new ChangeLedger(gateStorePath);
    // The execution log is deliberately NOT handed to the Gatekeeper: it is a
    // display-only record (see gatekeeper.ts), and the AS is the sole
    // cumulative enforcer.
    this.gatekeeper = new MCPGatekeeper(this.cache);
  }

  /** B1 — start the version check at process start: one check now, retried while the server does not answer. */
  startAsVersionsCheck(): void {
    this.asVersions.start();
  }

  /** One version check now (tests, and a re-check); resolves when it is done, never throws. */
  async checkAsCompat(): Promise<void> {
    await this.asVersions.check();
  }

  /**
   * Archive a signed receipt into the local receipt archive — the subject's
   * own durable copy of the evidence (see receipt-archive.ts).
   *
   * FAIL-CLOSED (V8, reversed from the original "best-effort" contract):
   * callers MUST call this BEFORE executing the downstream tool, and MUST
   * NOT execute it if this throws. The AS's copy of the TICKET is
   * authoritative, but this archive is the subject's ONLY copy of the
   * intent/context plaintext the ticket's hashes commit to, and of the
   * issuer key needed to verify it offline — an execution that ran with no
   * way to produce that evidence later is worse than one that was refused
   * up front.
   *
   * @throws AsKeyMismatchError when the pinned key is unavailable or
   *   mismatched (propagated as-is — callers already react to this
   *   specifically: refuse + lock, not a generic archive failure).
   * @throws ArchiveWriteError for every other failure to produce a complete,
   *   verifiable entry (no public key resolved, or the write itself failed).
   */
  async archiveReceipt(
    receipt: Record<string, unknown>,
    opts: {
      authorizationId: string;
      profileId?: string;
      boundsHash?: string;
      contextHash?: string;
      bounds?: Record<string, string | number>;
      context?: Record<string, string | number>;
      intent?: string;
      attestations?: ArchivedAttestation[];
      /** Review path — the proposal this receipt executed (what was approved). */
      proposal?: Record<string, unknown>;
      /** The preimage of the receipt's contentHash — what actually ran. */
      boundContent?: Record<string, unknown> | string;
      /** Automatic path — the args this gateway executes (hashed into the journal). */
      sentArgs?: Record<string, unknown>;
    },
  ): Promise<void> {
    // Store the AS pubkey alongside so the entry verifies offline even if
    // the AS later disappears. By the time archiveReceipt runs,
    // ticket-verify.ts has already required a clean getPublicKey() to get
    // this far in the normal call path, so this is normally free (5 min
    // cache) — but REQUIRED now (asPublicKey is no longer optional on the
    // archive entry): an entry with no issuer key can never be verified, so
    // failing to resolve one fails the whole write, not just that one field.
    let asPublicKey: string;
    try {
      asPublicKey = await this.cache.getPublicKey();
    } catch (err) {
      if (err instanceof AsKeyMismatchError) throw err;
      throw new ArchiveWriteError(
        `Could not resolve the Authority Server's public key to archive this receipt against: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    try {
      this.receiptArchive.record({
        receipt,
        authorizationId: opts.authorizationId,
        asUrl: this.spClient.url,
        asPublicKey,
        proposal: opts.proposal,
        boundContent: opts.boundContent,
        sentArgs: opts.sentArgs,
        authorization: opts.profileId
          ? {
              profileId: opts.profileId,
              boundsHash: opts.boundsHash,
              contextHash: opts.contextHash ?? this.gateStore.get(opts.authorizationId)?.contextHash,
              bounds: opts.bounds,
              context: opts.context,
              // Fall back to the gate store — the review path's cached auth
              // carries no gate content.
              intent: opts.intent ?? this.gateStore.get(opts.authorizationId)?.gateContent?.intent,
              attestations: opts.attestations ?? [],
            }
          : undefined,
      });
    } catch (err) {
      throw new ArchiveWriteError(`Receipt archive write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // The single place every ticket is archived — so the one place to tell
    // the UI a ticket exists (presence only; fire-and-forget).
    void notifyControlPlane('ticket-recorded');
  }

  /** Where the scope and intent of a mandate granted on another computer land once their sealed body opened and matched (plan 20.19). */
  bodyHold(): BodyHold {
    return gateStoreHold(() => this.gateStore);
  }

  setGateContent(
    path: string,
    authorizationId: string,
    profileId: string,
    content: GateContent,
    opts?: {
      boundsHash?: string;
      contextHash?: string;
      context?: Record<string, string | number>;
      contextLabels?: Record<string, Record<string, string>>;
      expiresAt?: number;
      /** From the mandate this gateway verified (see GateEntry.ownerDid). */
      ownerDid?: string;
      mandateId?: string;
    },
  ): void {
    // Key the entry by the per-ceremony id — twins can never collide.
    this.gateStore.set(authorizationId, {
      authorizationId,
      boundsHash: opts?.boundsHash,
      contextHash: opts?.contextHash,
      path,
      profileId,
      gateContent: content,
      context: opts?.context,
      contextLabels: opts?.contextLabels,
      ...(opts?.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
      ...(opts?.ownerDid ? { ownerDid: opts.ownerDid } : {}),
      ...(opts?.mandateId ? { mandateId: opts.mandateId } : {}),
      storedAt: new Date().toISOString(),
    });
  }

  getGateContent(path: string): GateEntry | null {
    return this.gateStore.get(path);
  }

  /**
   * Why a mandate the AI was told about is missing from its list now (change-notice.ts), or undefined when it is only not
   * confirmed right now. What the cache knows comes first. Otherwise, with a sign-in (then the gate store is open too), a mandate
   * whose gate is no longer stored was ended or removed before this process started: said as "no longer usable".
   */
  whyMandateGone(authorizationId: string): 'revoked' | 'expired' | 'on_hold' | 'unusable' | undefined {
    const known = this.cache.whyGone(authorizationId);
    if (known) return known;
    return this.spClient.isUnlocked() && !this.gateStore.hasAuthorization(authorizationId) ? 'unusable' : undefined;
  }

  /**
   * Join active+complete cached authorizations with gate content from the GateStore.
   * v0.4: also merges context/contextHash from gate store if not present on cached auth.
   */
  getEnrichedAuthorizations(): EnrichedAuthorization[] {
    const authorizations = this.cache.getAllAuthorizations();

    return authorizations
      .map(auth => {
        // Gate content is keyed by the per-ceremony id — one grant, one entry,
        // no fallbacks (fingerprint/path fallbacks were the cross-contamination
        // vector between same-bounds twins).
        const gateEntry = this.gateStore.get(auth.authorizationId) ?? null;

        return {
          ...auth,
          gateContent: gateEntry?.gateContent ?? null,
          context: auth.context ?? gateEntry?.context,
          contextHash: auth.contextHash ?? gateEntry?.contextHash,
          needsReapproval: this.cache.needsReapproval(auth.authorizationId)
            || (this.asSupportedVersions !== null && this.asSupportedVersions.length > 0
              && typeof auth.mandateVersion === 'string'
              && !this.asSupportedVersions.includes(auth.mandateVersion)),
        };
      })
      .filter(auth => auth.gateContent !== null);
  }
}
