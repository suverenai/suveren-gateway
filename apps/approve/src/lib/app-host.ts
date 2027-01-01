/**
 * Wires the SHARED approval card (packages/approval-card) to the phone: ONE card for every device (the gateway page uses the same).
 * The card knows nothing of where it runs; this file is the phone's side of the host seam (host.ts of the package).
 *
 * What the phone can answer: the proposal itself (from the Authority Server, with the phone's session), and opening sealed
 * content with this phone's reading key. Everything the gateway page answers from the gateway's own local data (profiles,
 * connector manifests, receipts, previews, the shown-hash snapshot) the phone does not have, so those reads REJECT and the card
 * shows what it shows when a read fails: the arguments in full, never an invented value. The card context the gateway sealed
 * (display rules, the mapping to the execution context) is opened by content.ts; card-checks.ts rebuilds the execution context from it and
 * turns the display hints into the card's layout (`toolDisplay`), and the card shows its buttons only after those checks passed (stage D2).
 *
 * The card never calls `fetch`. Nothing the AI wrote can reach the person through this seam.
 */
import { createElement, type ReactNode } from 'react';
import { configureApprovalHost, type ApprovalHost, type SealedWire } from '@suveren/approval-card/host';
import { setExactAreaNames } from '@suveren/approval-card/lib/area';
import type { ProfileSummary } from '@suveren/approval-card/types';
import type { DeviceKeyStore } from './key-store';
import type { ProposalReader } from './proposals';
import { openContent, openContext, type ContentWire } from './content';
import type { AsApi } from './as-api';
import type { DeviceSession } from './session';
import type { AccountStore } from './account-store';
import { readMandateIntent } from './mandate-intent';
import { phoneProfiles, phoneReceiptsPage, phoneAuthorizationUsage } from './page-host/mandates';
import { phonePages } from './page-host';
import { PHONE_HEADLINES } from './headline-templates';
import { setPageBound } from './page-host/bound';

/** What the host needs once the phone has a session. Set by the app after sign-in, cleared when the session ends. */
export interface Bound {
  reader: ProposalReader;
  keys: DeviceKeyStore;
  ownKeyId: string;
  userId: string;
  /** The Authority Server client of this session: what the shared pages read (lib/page-host). */
  api?: AsApi;
  /** The session's bearer token (null when signed out), as the shared pages read the Authority Server. */
  bearer?: () => string | null;
  session?: DeviceSession;
  accounts?: AccountStore;
}

let bound: Bound | null = null;

export function bindPhoneHost(b: Bound | null): void {
  bound = b;
  setPageBound(b);
}

function live(): Bound {
  if (!bound) throw new Error('The app is not signed in.');
  return bound;
}

const unavailable = (what: string) => (): Promise<never> => Promise.reject(new Error(`This phone does not have ${what}.`));

function PhoneLink(props: { to: string; className?: string; children?: ReactNode }) {
  // The phone has no pages of the gateway to link to.
  return createElement('span', { className: props.className }, props.children);
}

export const phoneHost: ApprovalHost = {
  data: {
    // `wire` is the whole `content` object of the proposal; its `device_keys` holds this phone's own entry.
    decryptProposalContent: async (wire: SealedWire) => {
      const b = live();
      const { plaintext } = await openContent(wire as unknown as ContentWire, b.ownKeyId, b.keys);
      // The card context (bound to this proposal): the card reads the line the gateway adds at the end of the message from it.
      // A context that cannot be opened is no line; the arguments are shown regardless.
      const ctx = await openContext(wire as unknown as ContentWire, b.ownKeyId, b.keys).catch(() => null);
      return { plaintext, ...(ctx && 'context' in ctx ? { context: ctx.context } : {}) };
    },
    decryptIntent: unavailable('a mandate\'s why'),
    getGateContent: async () => null,
    getAttestationIntent: async () => null,
    // The mandate's intent, from the sealed body the Authority Server stores for this person's devices, checked against what was signed.
    getMandateIntent: (authorizationId) => {
      const b = live();
      if (!b.session || !b.accounts) return Promise.resolve(null);
      return readMandateIntent({ api: b.api!, session: b.session, accounts: b.accounts, keys: b.keys, now: () => Math.floor(Date.now() / 1000) }, authorizationId);
    },
    // The card reads the proposal again on its own timer: that is polling, and polling never counts as use of the session.
    getProposal: async (id) => {
      const r = await live().reader.get(id, false);
      if (!r.ok) throw new Error('The request could not be read.');
      return r.data;
    },
    // Never blocks a decision (the card ignores a failure here): the phone sends no `shown_hash`.
    saveShownSnapshot: unavailable('the shown-hash store'),
    getProposalAttachmentPreview: unavailable('attachment previews'),
    getProposalPreview: unavailable('previews'),
    getProposalRequestContext: unavailable('the record behind this request'),
    listProfiles: phoneProfiles.list,
    getProfile: phoneProfiles.get,
    getEnrichedAuthorizations: async () => [],
    getIntegrationManifests: async () => ({ manifests: [] }),
    getLabelManifests: async () => [],
    getMyReceiptsPage: phoneReceiptsPage,
    getAuthorizationUsage: phoneAuthorizationUsage,
    getTeamProfileConfig: async () => null,
  },
  useSession: () => ({ mode: 'personal', group: null, groupId: null, domain: bound?.userId ?? '' }),
  // No event stream: the list refreshes by timer and on the person's action.
  useServerEvent: () => { /* nothing */ },
  // Unknown on a phone: the card treats null as "not known yet".
  // The headline's sentences: built into this app, never sent with a request (headline-templates.ts says why).
  builtInHeadlines: PHONE_HEADLINES,
  useSimulationMode: () => null,
  useOpenMandateScreen: () => null,
  Link: PhoneLink,
  pages: phonePages,
};

/** Call once, before the first render. */
export function configurePhoneHost(): void {
  // A ticket's profile id is the Authority Server's: an area is named only when the checked catalog has that exact id.
  setExactAreaNames(true);
  configureApprovalHost(phoneHost);
}
