/**
 * The wire types of the Tickets page: what the gateway's own archive answers (moved from apps/ui/src/lib/sp-client.ts, which
 * re-exports them). Pure types.
 */
import type { ShownSnapshotPayload } from '../../types';

/** Ticket headline values from this gateway's own archive, keyed by ticket id (UI spec §13.4). */
export interface TicketHeadlineMaps {
  /** Automatic tickets: what this gateway sent. */
  automatic: Record<string, Record<string, unknown>>;
  /** Review-path tickets: the approved toolArgs archived when this gateway executed them. */
  approved: Record<string, Record<string, unknown>>;
}


// ─── AU10 §8.4 — "What you saw" snapshot ───────────────────────────────────


/** `GET /proposal-status/:id/shown-snapshot` — the ticket view's "What you saw". */
export type ShownSnapshotResponse =
  /** `decidedOn: 'phone'`: no local copy because the person approved on their phone (a device decision by an approve-app key). */
  | { status: 'off_device'; decidedOn?: 'phone' }
  | { status: 'ok'; snapshot: ShownSnapshotPayload; shownHash: string; storedAt: number; verifiedLocally: boolean };








/**
 * Per-grant values held locally (never at the Authority Server, which has
 * only their hashes). `archived` distinguishes the durable evidence copy from
 * the live gate store.
 */
export interface LocalAuthorization {
  authorizationId: string;
  profileId?: string;
  boundsHash?: string;
  contextHash?: string;
  bounds?: Record<string, string | number>;
  context?: Record<string, string | number>;
  intent?: string;
  archived: boolean;
}

/**
 * Whether a receipt's Ed25519 signature checked out ON THIS MACHINE, against
 * the issuer key archived when it was issued.
 *
 * `unverifiable` (no archived key) is kept distinct from `invalid` (the check
 * ran and failed): showing "no key" as a failure would cry tamper, and showing
 * a failure as "no key" would hide one.
 */
export type SignatureStatus = 'valid' | 'valid-legacy' | 'invalid' | 'unverifiable';

/** One receipt-archive entry: the signed receipt as issued, plus its grant. */
export interface LocalReceiptEntry {
  entry: {
    archivedAt: number;
    authorizationId: string;
    asUrl: string;
    asPublicKey?: string;
    receipt: Record<string, unknown>;
    proposal?: Record<string, unknown>;
    boundContent?: Record<string, unknown> | string;
    /** Automatic path (UI spec §14) — exactly the args this gateway executed. */
    sentArgs?: Record<string, unknown>;
    /** Set instead of `sentArgs` when they were too large to keep. */
    sentArgsOmitted?: 'too_large';
  };
  authorization: LocalAuthorization | null;
  signature: SignatureStatus;
  /**
   * The archived args (sentArgs, or an approved ticket's proposal.toolArgs)
   * checked by the gateway against the hash in its own execution journal —
   * "matches what this gateway executed". Absent from an older control plane.
   */
  sentArgsCheck?: SentArgsCheck;
  /** What the tool answered (§14.2), kept on this device; null when not kept. */
  result?: TicketResult | null;
}

export type SentArgsCheck = 'match' | 'mismatch' | 'unchecked';

export interface TicketResult {
  ok: boolean;
  text: string;
  structuredContent?: Record<string, unknown>;
  truncated?: boolean;
}


