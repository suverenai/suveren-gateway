/**
 * The host seam of the approval card.
 *
 * The card and the code that decrypts proposal content know nothing about the
 * gateway's control-plane URL, router, session or event stream. Whoever renders
 * them — the gateway page (apps/ui) or the phone app (apps/approve) — calls
 * `configureApprovalHost(...)` once, before the first render, with:
 *   - `data`: the reads the card needs (and the one decrypt call);
 *   - a few React hooks (session, server events, navigation, simulation flag);
 *   - a link component.
 *
 * The card never calls `fetch` itself. Everything it shows comes from `data`
 * or from the proposal it was given as a prop. The card shows only what is
 * bound (the proposal) plus the host's own local data; nothing in this seam
 * lets a caller add free text for the approver.
 *
 * Hook members are called during render, always in the same order, so a host
 * must pass stable functions (module-level, not created per render).
 */
import type { ComponentType, ReactNode } from 'react';
import type {
  CumulativeUsageEntry,
  EnrichedAuthorizationEntry,
  GateContentEntry,
  IntegrationManifest,
  PreviewResponse,
  ProfileConfig,
  ProfileSummary,
  Proposal,
  ReceiptPage,
  RequestContextResponse,
  ShownSnapshotPayload,
  SignInGroup,
} from './types';
import type { AttachmentPreviewResult } from './lib/attachment-sealed';
import type { ApproveGate } from './lib/approve-gate';
import type { HostRoute } from './pages/route';
import type { TicketsHost } from './pages/tickets/host';
import type { MandatesHost } from './pages/mandates/host';
import type { ApprovalsHost } from './pages/approvals/host';

/** A sealed payload as it travels on the wire (proposal `content`, a change-needed note). */
export interface SealedWire {
  ciphertext: string;
  keys: Record<string, { ct: string; enc: string }>;
}

export interface ApprovalHostData {
  /** Opens a sealed payload with THIS device's own key. Rejects when this device has no wrap for it. */
  decryptProposalContent(wire: SealedWire): Promise<{ plaintext: string; context?: unknown }>;
  decryptIntent(params: { intentCiphertext: string; encryptedKey: { ct: string; enc: string }; approverId: string }): Promise<string>;
  getGateContent(path: string): Promise<GateContentEntry | null>;
  getAttestationIntent(authorizationId: string): Promise<{
    intentCiphertext: string;
    encryptedKey: { ct: string; enc: string };
    approversFrozen: string[];
  } | null>;
  getProposal(id: string): Promise<Proposal>;
  saveShownSnapshot(id: string, snapshot: ShownSnapshotPayload): Promise<{ shownHash: string }>;
  getProposalAttachmentPreview(id: string, sha256: string): Promise<AttachmentPreviewResult>;
  getProposalPreview(id: string): Promise<PreviewResponse>;
  getProposalRequestContext(id: string): Promise<RequestContextResponse>;
  /**
   * The line the gateway adds at the end of the message, from the gateway's own function, for a proposal whose sealed card context
   * carries none (a v0.7 mandate). Only the gateway page has it; a phone reads the line from the sealed context.
   */
  getProposalAddedLine?(id: string): Promise<{ field: string; text: string } | null>;
  /** The area catalog. On the gateway page only versions this gateway ships, so nothing here can offer or suggest another one. */
  listProfiles(): Promise<ProfileSummary[]>;
  /**
   * The version a new or changed mandate for this area goes under; rejects with the sentence for the person when there is none. `team`: the team's id, null for a personal account. Needed
   * by a host with a mandate screen (`useOpenMandateScreen`). The phone has none: a computer chooses the version and the phone signs
   * exactly the profile that computer sealed into the give.
   */
  profileToGive?(profileId: string, team: string | null): Promise<{ id: string }>;
  /** The full profile (schema) for an id. */
  getProfile(id: string): Promise<any>;
  getEnrichedAuthorizations(): Promise<EnrichedAuthorizationEntry[]>;
  getIntegrationManifests(): Promise<{ manifests: IntegrationManifest[]; signInGroups?: SignInGroup[]; builtins?: IntegrationManifest[] }>;
  getLabelManifests(): Promise<IntegrationManifest[]>;
  getMyReceiptsPage(options?: { before?: string; profile?: string; limit?: number }): Promise<ReceiptPage>;
  getAuthorizationUsage(authorizationId: string): Promise<CumulativeUsageEntry[] | null>;
  getTeamProfileConfig(groupId: string, profileId: string): Promise<ProfileConfig | null>;
  /**
   * The intent of a mandate, for a host that has no gate content of its own (the phone): the sealed body the Authority Server stores
   * for the owner's devices, opened with this device's key and CHECKED against the intent hash of the mandate the person signed.
   * Resolves null when there is none or the check fails: nothing is shown then. A host with gate content (the gateway page) leaves
   * it out; it is only asked after the gateway's own paths found nothing.
   */
  getMandateIntent?(authorizationId: string): Promise<string | null>;
}

export interface ApprovalHostSession {
  mode: 'personal' | 'team';
  group: { id: string; name: string; isPersonal?: boolean } | null;
  groupId: string | null;
  domain: string;
}

/** The pieces of a hand-off to the host's own mandate screen, written in this order. */
export type MandateScreenHandoff = Array<[key: string, value: string]>;

export interface ApprovalHost {
  data: ApprovalHostData;
  /** Who is looking: the active workspace and domain. */
  useSession(): ApprovalHostSession;
  /** Calls `handler` each time the host's event stream delivers `type`. A host without a stream does nothing. */
  useServerEvent(type: string, handler: (payload: unknown) => void): void;
  /** True when the mandate is given with a device touch (chain account): the card says "Give this mandate" and "Approve". Absent = today's words. */
  useGiveWording?(): boolean;
  /**
   * A host that holds no connector manifests (the phone): the headline sentences built into the host's own code. Never anything that
   * came with a request. The card then takes a headline from these alone, and only for a tool in the proposal's own area; a scope
   * value, which such a host has not compared with the mandate, counts as the AI's text. Absent = the manifests the card was given.
   */
  builtInHeadlines?: IntegrationManifest[];
  /** The gateway-wide simulation flag; null until known. */
  useSimulationMode(): boolean | null;
  /**
   * Returns the function that opens the host's mandate screen pre-filled
   * ("Edit before signing", "Change it myself"), or null when the host has no
   * such screen — then those two links are not shown.
   */
  useOpenMandateScreen(): ((handoff: MandateScreenHandoff) => void) | null;
  /**
   * A device-key gateway: the ONE give driver (the give page uses the same) for an AI-proposed mandate, run IN PLACE on the card from
   * exactly the arguments the card opened and shows — prepare, Touch ID or the phone, the progress lines, the result stamp. Null when
   * the host does not give mandates this way (no chain, no args yet, the phone app).
   */
  useMandateGive?(proposal: { id: string; tool: string }, args: Record<string, unknown> | null, o: { onClose: () => void; onGiven: () => void }): MandateGive | null;
  /**
   * The device check an approval needs (B3), for this proposal. Null: the host asks for none (the phone app already approves with
   * its own touch, a gateway without device keys): the card approves as it always did. Called on every card, in the same order.
   */
  useApproveGate?(proposal: Proposal): ApproveGate | null;
  /** A link to a page of the host (`to` is a host path). */
  Link: ComponentType<{ to: string; className?: string; children?: ReactNode }>;
  /**
   * The shared pages (Tickets, Mandates, Approvals): one implementation for the gateway page and the phone app (one UI for all
   * devices). Absent on a host that renders no pages (the card fixture).
   */
  pages?: PageHost;
}

/** What every shared page needs, plus one section per page. */
export interface PageHost {
  /** The page's route (filters in the query); a hook, called during render. */
  useRoute(): HostRoute;
  /** Who is looking: the signed-in account id (to tell "mine" from a colleague's). Null while unknown. */
  useViewerId(): string | null;
  /** 'computer' = the gateway page (has this computer's local archive); 'phone' = the phone app (Authority Server only). */
  surface: 'computer' | 'phone';
  tickets: TicketsHost;
  mandates: MandatesHost;
  approvals: ApprovalsHost;
}

/** The configured page host. Throws when none was set: fail visibly. */
export function pageHost(): PageHost {
  const p = approvalHost().pages;
  if (!p) throw new Error('approval-card: this host renders no pages (configureApprovalHost without `pages`)');
  return p;
}

/** A give the card runs in place (see `useMandateGive`). */
export interface MandateGive {
  /** Starts it (Touch ID here, or the phone where this computer cannot give it). */
  start: () => void;
  /** Started and not back at the offer: the card shows `footer` instead of its buttons. */
  active: boolean;
  /** It did not go through (refused, stopped, a touch that failed): the reason, shown at the top of the card with the mandate readable
   *  below it and one full-width pinned button (DEC-88). Null while it runs or once it is given. */
  problem: string | null;
  /** The give's own footer: the touch wait, each step the gateway reports, the result stamp, or a refusal.
   *  `onGiven` (from the card) runs the moment the mandate is live, BEFORE the proposal is closed, so the card stays on screen with the stamp. */
  footer: ReactNode;
  /** How this computer gives it: with Touch ID (or Windows Hello) here, or on the phone (no check key). Null until the gateway has checked the plan. */
  via?: 'touch' | 'phone' | null;
  /** The duration the give would sign (the checked plan's ttl_seconds), or null until it is checked: the give button names it. */
  seconds?: number | null;
  /** The footer waits for the person to choose or type (the unlock password, or Windows Hello again after a cancel): the mandate stays
   *  readable above it instead of being hidden as during a running touch. */
  keepsCard?: boolean;
}

let configured: ApprovalHost | null = null;

export function configureApprovalHost(host: ApprovalHost): void {
  configured = host;
}

/** The configured host. Throws when none was set: fail visibly, never serve a guess. */
export function approvalHost(): ApprovalHost {
  if (!configured) throw new Error('approval-card: configureApprovalHost() was not called before the card rendered');
  return configured;
}

/** Shorthand for the data side. */
export function hostData(): ApprovalHostData {
  return approvalHost().data;
}
