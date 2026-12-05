/**
 * The shared pages fixture: ?page=tickets|mandates|approvals&surface=gateway|phone (see main.tsx).
 * The SAME shared page (packages/approval-card/src/pages/*) drawn through a memory PageHost. surface=gateway implements every member of the
 * hosts; surface=phone leaves out exactly what apps/approve/src/lib/page-host/*.ts leaves out (tickets: no archive, no evidence, no
 * last-seen, no team; mandates: no archive, no team, no new/edit/extend/copy, End instead of Revoke; approvals: no team names, no
 * Cancel/Withdraw, no tickets in "All", records say "The details are on the computer…"). Invented data only (Muster names, example.com);
 * the areas are the real profiles (`__PROFILES__`). Extra params: ?filter=automatic|approved (tickets), ?view=me|others|all is chosen on
 * the page itself.
 */
import { StrictMode, useMemo, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { AgentProfile } from '@hap/core';
import { configureApprovalHost, type ApprovalHost, type PageHost } from '../../../packages/approval-card/src/host';
import { fixtureHost } from '../../../packages/approval-card/src/fixture/fixture-host';
import type { ExecutionReceipt, Proposal, EnrichedAuthorizationEntry, CumulativeUsageEntry, ReceiptPage } from '../../../packages/approval-card/src/types';
import type { TicketsHost } from '../../../packages/approval-card/src/pages/tickets/host';
import type { MandatesHost, MandateRow, MandateActions } from '../../../packages/approval-card/src/pages/mandates/host';
import type { ApprovalsHost, ApprovalsQueueState } from '../../../packages/approval-card/src/pages/approvals/host';
import type { ThreadItem } from '../../../packages/approval-card/src/pages/approvals/thread';
import type { HostRoute } from '../../../packages/approval-card/src/pages/route';
import { TicketsPage } from '../../../packages/approval-card/src/pages/tickets/TicketsPage';
import { MandatesPage } from '../../../packages/approval-card/src/pages/mandates/MandatesPage';
import { ApprovalsPage } from '../../../packages/approval-card/src/pages/approvals/ApprovalsPage';
import { ApprovalRow } from '../../../packages/approval-card/src/components/ApprovalRow';
import { phoneApprovals, PhoneApprovalsProvider } from '../src/lib/page-host/approvals';

declare const __PROFILES__: Record<string, AgentProfile>;

const params = new URLSearchParams(location.search);
const surface = params.get('surface') === 'phone' ? 'phone' : 'gateway';
const page = params.get('page') ?? 'tickets';
const phone = surface === 'phone';
const NOW = Math.floor(Date.now() / 1000);
const H = 3600, D = 86400;
const ME = 'user-me';

const email = __PROFILES__['email@0.11'];
const customers = __PROFILES__['customers@0.12'];
const deploy = __PROFILES__['deploy@0.12'];
const profiles = [email, customers, deploy];

const EMAIL_AUTH = 'auth-email-1', CRM_AUTH = 'auth-crm-1', DEPLOY_AUTH = 'auth-deploy-1', OLD_AUTH = 'auth-email-old';
const titles: Record<string, string> = { [EMAIL_AUTH]: 'Muster Studio enquiries', [CRM_AUTH]: 'Leads and customers', [DEPLOY_AUTH]: 'Website releases', [OLD_AUTH]: 'Private email' };

// ─── tickets ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
let n = 0;
function ticket(o: { profile: AgentProfile; auth: string; action: string; actionType: string; ago: number; reviewed?: boolean; ctx?: Record<string, unknown>; limits?: Record<string, string | number>; daily?: number }): ExecutionReceipt {
  n += 1;
  return {
    id: `rcpt-${String(n).padStart(4, '0')}-3f9a1c7e`, groupId: 'g1', userId: ME, attestationHash: `sha256:${String(n).padStart(8, 'a')}`, authorizationId: o.auth,
    profileId: o.profile.id, path: 'x', action: o.action, actionType: o.actionType, limits: o.limits, executionContext: o.ctx ?? {},
    cumulativeState: { daily: { amount: 0, count: o.daily ?? 1 }, monthly: { amount: 0, count: (o.daily ?? 1) + 12 } },
    timestamp: NOW - o.ago, signature: 'sig', ...(o.reviewed ? { proposalId: `prop-${n}` } : {}),
  } as ExecutionReceipt;
}
const sendLimits = { send_daily_max: 20, send_weekly_max: 60, recipient_max: 1 };
const receipts: ExecutionReceipt[] = [
  ticket({ profile: email, auth: EMAIL_AUTH, action: 'email__send_email', actionType: 'send', ago: 600, reviewed: true, ctx: { recipient_count: 1 }, limits: sendLimits, daily: 3 }),
  ticket({ profile: customers, auth: CRM_AUTH, action: 'records__create_record', actionType: 'write', ago: 3 * H, ctx: {}, daily: 7 }),
  ticket({ profile: email, auth: EMAIL_AUTH, action: 'email__send_email', actionType: 'send', ago: 5 * H, reviewed: true, ctx: { recipient_count: 1 }, limits: sendLimits, daily: 2 }),
  ticket({ profile: deploy, auth: DEPLOY_AUTH, action: 'deploy__release', actionType: 'release', ago: 20 * H, reviewed: true, daily: 1 }),
  ticket({ profile: customers, auth: CRM_AUTH, action: 'records__update_record', actionType: 'write', ago: 30 * H, daily: 4 }),
  ticket({ profile: customers, auth: CRM_AUTH, action: 'records__create_record', actionType: 'write', ago: 31 * H, daily: 3 }),
  ticket({ profile: email, auth: EMAIL_AUTH, action: 'email__send_email', actionType: 'send', ago: 3 * D, reviewed: true, ctx: { recipient_count: 1 }, limits: sendLimits, daily: 1 }),
  ticket({ profile: deploy, auth: DEPLOY_AUTH, action: 'deploy__release', actionType: 'release', ago: 6 * D, reviewed: true, daily: 1 }),
  ticket({ profile: customers, auth: CRM_AUTH, action: 'records__create_record', actionType: 'write', ago: 9 * D, daily: 2 }),
];
const base: Omit<Proposal, 'id' | 'status'> = {
  authorizationId: EMAIL_AUTH, profileId: email.id, path: 'email/send', pendingDomains: ['owner'], committedBy: {}, rejectedBy: null, tool: 'email__send_email',
  toolArgs: { to: 'maria.muster@example.com', subject: 'Offer for the studio rental', body: 'Hello Maria, here is the offer we talked about.' },
  executionContext: { recipient_count: 1 }, executionResult: null, createdAt: NOW - 2 * H, expiresAt: NOW + 20 * H, createdBy: ME,
};
const refused: Proposal = {
  ...base, id: 'prop-refused', status: 'refused',
  toolArgs: { to: 'a@example.com,b@example.com,c@example.com', subject: 'Newsletter to the whole list', body: 'Dear all' }, executionContext: { recipient_count: 3 },
  refusal: { code: 'BOUND_EXCEEDED', message: 'Recipients per email is 1; this email had 3.', at: NOW - 4 * H, field: 'recipient_max', expected: 1, actual: 3 },
};
// ?older=N: N older pages behind the first, one ticket each; the last one holds the word "quokka" (the search must find it by reading on).
const olderPages = Number(params.get('older') ?? '0');
const tickets = (o?: { before?: string }): Promise<ReceiptPage> => {
  if (!olderPages) return Promise.resolve({ receipts, nextBefore: null });
  const k = o?.before ? Number(o.before.slice(1)) : 0;
  if (k === 0) return Promise.resolve({ receipts, nextBefore: 'o1' });
  const t = ticket({ profile: customers, auth: CRM_AUTH, action: 'records__create_record', actionType: 'write', ago: (10 + k) * D, ctx: { note: k === olderPages ? 'quokka' : `older-${k}` } });
  return new Promise((r) => setTimeout(() => r({ receipts: [t], nextBefore: k < olderPages ? `o${k + 1}` : null }), 250));
};

const phoneTicketsHost: TicketsHost = {
  useViewer: () => ({ isAdmin: false, groupId: null, domain: ME }),
  getTicketsPage: tickets,
  getProposalsForRefusals: async () => [refused],
  getMandateTitles: async () => titles,
  getAuthorityServerUrl: async () => 'https://as.example.com',
};
const gatewayTicketsHost: TicketsHost = {
  ...phoneTicketsHost,
  useViewer: () => ({ isAdmin: true, groupId: 'g1', domain: 'owner' }),
  getTeamTicketsPage: (_g, o) => tickets(o),
  listUsers: async () => [{ id: ME, name: 'Anna Muster', email: 'anna@example.com' }],
  getLastSeenTicketsAt: async () => Date.now() - 4 * H * 1000,
  markTicketsSeen: async (ts) => ts,
  fetchEvidenceBundle: async () => ({ bundle: {}, filename: 'evidence.json' }),
  getLocalAuthorizations: async () => ({
    authorizations: {
      [EMAIL_AUTH]: { authorizationId: EMAIL_AUTH, profileId: email.id, bounds: sendLimits, context: { allowed_recipients: 'hello@example.com' }, intent: 'Answer enquiries that reach the studio address, with a short reply that a person has read first.', archived: false },
      [CRM_AUTH]: { authorizationId: CRM_AUTH, profileId: customers.id, bounds: { write_daily_max: 50 }, context: { contact_type: 'customer,lead' }, intent: 'Keep the contacts current.', archived: false },
    },
    signatures: Object.fromEntries(receipts.map((r) => [r.id, 'valid' as const])),
  }),
  getTicketHeadlines: async () => ({
    automatic: Object.fromEntries(receipts.filter((r) => !r.proposalId).map((r) => [r.id, { name: 'Peter Beispiel', title: 'Call back about the order' }])),
    approved: Object.fromEntries(receipts.filter((r) => r.proposalId).map((r) => [r.id, { to: 'maria.muster@example.com', subject: 'Offer for the studio rental' }])),
  }),
  getArchivedReceipt: async (id) => {
    const r = receipts.find((x) => x.id === id);
    if (!r) return null;
    return {
      entry: { archivedAt: r.timestamp * 1000, authorizationId: r.authorizationId ?? '', asUrl: 'https://as.example.com', receipt: r as unknown as Record<string, unknown>, sentArgs: { to: 'maria.muster@example.com', subject: 'Offer for the studio rental', ...(params.get('evil') ? { image_url: 'https://tracker.example/pixel.png?who=approver', photo: 'https://tracker.example/photo.jpg', inline_image: 'data:image/gif;base64,R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs=' } : {}) } },
      authorization: null, signature: 'valid', sentArgsCheck: 'match', result: { ok: true, text: 'Email sent to maria.muster@example.com.' },
    };
  },
  getToolDisplay: async () => ({}),
  getShownSnapshot: async () => ({ status: 'off_device' }),
};

// ─── mandates ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
const row = (o: { id: string; profile: AgentProfile; title: string; frame: Record<string, string | number>; created: number; expires: number; status?: string; review?: boolean }): MandateRow => ({
  authorization_id: o.id, profile_id: o.profile.id, path: 'x', title: o.title, sp_status: o.status ?? 'active', frame: { profile: o.profile.id, ...o.frame },
  required_domains: ['owner'], attested_domains: ['owner'], missing_domains: [], deferred_commitment_domains: o.review ? ['owner'] : [],
  created_at: new Date((NOW - o.created) * 1000).toISOString(), earliest_expiry: new Date((NOW + o.expires) * 1000).toISOString(),
  remaining_seconds: o.expires, approvers_frozen: [], above_cap: false,
});
const mandateRows: MandateRow[] = [
  row({ id: EMAIL_AUTH, profile: email, title: titles[EMAIL_AUTH], created: 10 * D, expires: 20 * D, review: true, frame: { read_access: 'unlimited', recipient_max: 1, send_daily_max: 20, send_weekly_max: 60, setup_daily_max: 0 } }),
  row({ id: CRM_AUTH, profile: customers, title: titles[CRM_AUTH], created: 15 * D, expires: 9 * D, frame: { read_access: 'unlimited', export_access: 'none', write_daily_max: 50, delete_daily_max: 0, setup_daily_max: 0 } }),
  row({ id: DEPLOY_AUTH, profile: deploy, title: titles[DEPLOY_AUTH], created: 5 * D, expires: 2 * D, review: true, frame: { release_daily_max: 2, rollback_allowed: 'no' } }),
  row({ id: OLD_AUTH, profile: email, title: titles[OLD_AUTH], created: 60 * D, expires: -3 * D, status: 'expired', frame: { read_access: 'none', recipient_max: 3, send_daily_max: 5, send_weekly_max: 20 } }),
];
const INTENTS: Record<string, string> = {
  [EMAIL_AUTH]: 'Answer enquiries that reach the studio address, with a short reply that a person has read first.',
  [CRM_AUTH]: 'Keep the contacts current: check whether a person or company is already known, create leads, and log each touchpoint as a short, factual activity.',
  [DEPLOY_AUTH]: 'Put the reviewed website build live, at most twice a day.',
  [OLD_AUTH]: 'Send the daily summary to my own addresses only, never to anyone else.',
};
const usage = (id: string): CumulativeUsageEntry[] | null =>
  id === EMAIL_AUTH ? [{ field: 'send_daily_max', action_type: 'send', kind: 'cumulative_count', window: 'daily', used: 3, limit: 20 }, { field: 'send_weekly_max', action_type: 'send', kind: 'cumulative_count', window: 'weekly', used: 11, limit: 60 }]
    : id === CRM_AUTH ? [{ field: 'write_daily_max', action_type: 'write', kind: 'cumulative_count', window: 'daily', used: 7, limit: 50 }]
    : id === DEPLOY_AUTH ? [{ field: 'release_daily_max', action_type: 'release', kind: 'cumulative_count', window: 'daily', used: 1, limit: 2 }] : null;

function useGatewayActions(): MandateActions {
  const [revoking] = useState<string | null>(null);
  return useMemo(() => ({
    revokingId: revoking, copyingId: null,
    onRevoke: () => undefined, onExtend: () => undefined, onCopy: () => undefined,
    headerActions: <button type="button" className="btn btn-primary">+ New mandate</button>,
  }), [revoking]);
}
function usePhoneActions(): MandateActions {
  // The phone's usePhoneActions: End (signed on the phone) for the person's own mandates; no new / extend / copy / archive.
  return useMemo(() => ({ endWord: true, canRevoke: () => true, onRevoke: () => undefined }), []);
}
const phoneMandatesHost: MandatesHost = { listMine: async () => mandateRows, useActions: usePhoneActions };
const gatewayMandatesHost: MandatesHost = {
  listMine: async () => mandateRows,
  listTeam: async () => [],
  useIsTeamAdmin: () => false,
  getApproverKeys: async () => [],
  archive: { list: async () => [], set: async () => [] },
  listReplaced: async () => [],
  useActions: useGatewayActions,
};

// ─── approvals ────────────────────────────────────────────────────────────────────────────────────────────────────────────
const prop = (id: string, o: Partial<Proposal>): Proposal => ({ ...base, id, ...o } as Proposal);
const waitingForMe: Proposal[] = [
  prop('w1', { status: 'pending', createdAt: NOW - 5 * H, toolArgs: { to: 'maria.muster@example.com', subject: 'Offer for the studio rental', body: 'Hello Maria, here is the offer.' } }),
  prop('w2', { status: 'pending', createdAt: NOW - 25 * 60, authorizationId: DEPLOY_AUTH, profileId: deploy.id, path: 'deploy/release', tool: 'deploy__release', toolArgs: { repo: 'muster/website', environment: 'production', ref: 'main' }, executionContext: {} }),
];
const waitingOnOthers: Proposal[] = [
  prop('o1', { status: 'pending', createdAt: NOW - 3 * H, pendingApprovers: ['user-boss'], createdBy: ME, authorizationId: CRM_AUTH, profileId: customers.id, path: 'customers/write', tool: 'records__create_record', toolArgs: { title: 'Large customer import', count: 400 }, executionContext: {} }),
];
const decided: Proposal[] = [
  prop('d1', { status: 'executed', createdAt: NOW - 30 * H, toolArgs: { to: 'peter.beispiel@example.com', subject: 'Invitation', body: 'Hi' } }),
  prop('d2', { status: 'rejected', createdAt: NOW - 3 * D, rejectedBy: { domain: 'owner', userId: ME, at: NOW - 3 * D }, toolArgs: { to: 'x@example.com', subject: 'Discount for everyone', body: 'Hi' } }),
  refused,
  prop('d3', { status: 'expired', createdAt: NOW - 8 * D, expiresAt: NOW - 7 * D, authorizationId: DEPLOY_AUTH, profileId: deploy.id, tool: 'deploy__release', path: 'deploy/release', toolArgs: { repo: 'muster/website', environment: 'production' }, executionContext: {} }),
];
const threadItems = (status: 'pending' | 'all'): { proposals: Proposal[]; receipts: ExecutionReceipt[] } =>
  status === 'pending' ? { proposals: waitingForMe, receipts: [] } : { proposals: [...waitingForMe, ...decided], receipts: phone ? [] : receipts.slice(0, 3) };

const queueManifests = [] as never[];
function useQueue(): ApprovalsQueueState {
  return {
    entries: waitingForMe.map((p) => ({ id: p.id, proposal: p, route: 'queue' as const })), loaded: true, userId: ME, manifests: queueManifests, titles,
    open: () => undefined, refresh: () => undefined,
  };
}
const gatewayThreadItem = ({ item }: { item: ThreadItem; onDecided: () => void }) => {
  if (item.kind === 'receipt') return <div className="av3-row"><div className="appr-item-head av3-row-head"><span className="av3-row-title">{item.receipt.action}</span><span className="av3-row-meta"><b>Ticket</b></span></div></div>;
  const p = item.proposal;
  if (p.status === 'pending') return <ApprovalRow proposal={p} manifests={[]} titles={titles} onOpen={() => undefined} />;
  return <div className="av3-row" data-testid="thread-record-row"><div className="appr-item-head av3-row-head"><span className="av3-row-title">{String((p.toolArgs as { subject?: string } | undefined)?.subject ?? p.tool)}</span><span className="av3-row-meta"><b>{p.status}</b></span></div></div>;
};
const phoneApprovalsHost: ApprovalsHost = {
  ...phoneApprovals,
  useQueue,
  useOthers: () => ({ proposals: waitingOnOthers, refresh: () => undefined }),
  useThread: (status) => ({ ...threadItems(status), loading: false, refresh: () => undefined }),
};
const gatewayApprovalsHost: ApprovalsHost = {
  useQueue,
  useOpenLink: () => undefined,
  useOthers: () => ({ proposals: waitingOnOthers, refresh: () => undefined }),
  useThread: (status) => ({ ...threadItems(status), loading: false, refresh: () => undefined }),
  ThreadItemView: gatewayThreadItem,
  useTeamInfo: () => ({ requiredApprovals: 1, nameOf: () => 'Bea Boss', aboveCapReason: { fieldLabel: 'Recipients per email', cap: 1, value: 400 } }),
  cancel: async () => undefined,
  withdraw: async () => undefined,
};

// ─── the hosts ────────────────────────────────────────────────────────────────────────────────────────────────────────────
function useRoute(): HostRoute {
  const [p, setP] = useState(() => new URLSearchParams(params.get('filter') ? { filter: params.get('filter')! } : {}));
  return useMemo(() => ({ params: p, setParams: (next) => setP(new URLSearchParams(next)), navigate: () => undefined }), [p]);
}
const pages: PageHost = {
  surface: phone ? 'phone' : 'computer',
  useRoute,
  useViewerId: () => ME,
  tickets: phone ? phoneTicketsHost : gatewayTicketsHost,
  mandates: phone ? phoneMandatesHost : gatewayMandatesHost,
  approvals: phone ? phoneApprovalsHost : gatewayApprovalsHost,
};
const enriched: EnrichedAuthorizationEntry[] = mandateRows.map((r) => ({ profileId: r.profile_id, authorizationId: r.authorization_id, bounds: r.frame as Record<string, string | number>, context: {}, intent: INTENTS[r.authorization_id] ?? null, deferredCommitmentDomains: r.deferred_commitment_domains, title: r.title }));

const host: ApprovalHost = {
  ...fixtureHost,
  data: {
    ...fixtureHost.data,
    listProfiles: async () => profiles.map((p) => ({ id: p.id, name: p.name, version: p.version } as never)),
    getProfile: async (id: string) => profiles.find((p) => p.id === id) ?? Promise.reject(new Error('unknown profile')),
    getMyReceiptsPage: async () => ({ receipts, nextBefore: null }),
    getAuthorizationUsage: async (id) => usage(id),
    getLabelManifests: async () => [],
    // The phone: no enriched list, no gate content; it asks the sealed intent instead. The gateway: the opposite.
    getEnrichedAuthorizations: async () => (phone ? [] : enriched),
    getGateContent: async (id) => (phone || !INTENTS[id] ? null : { authorizationId: id, path: 'x', profileId: mandateRows.find((r) => r.authorization_id === id)?.profile_id ?? '', gateContent: { intent: INTENTS[id] }, storedAt: new Date().toISOString() } as never),
    ...(phone ? { getMandateIntent: async (id: string) => INTENTS[id] ?? null } : {}),
    getTeamProfileConfig: async () => null,
  },
  useSession: () => ({ mode: 'personal', group: null, groupId: null, domain: phone ? ME : 'owner' }),
  pages,
};

export async function bootPages(): Promise<void> {
  configureApprovalHost(host);
  if (phone) await import('../src/approve.css');
  const Body = page === 'mandates' ? MandatesPage : page === 'approvals' ? ApprovalsPage : TicketsPage;
  const queue: ApprovalsQueueState = { entries: waitingForMe.map((p) => ({ id: p.id, proposal: p, route: 'queue' as const })), loaded: true, userId: ME, manifests: [], titles, open: () => undefined, refresh: () => undefined };
  // The phone app: <div class="ap-shell">; the gateway: <div class="main-content"><div class="page-inner">.
  const wrap = (c: ReactNode) => phone
    ? <div className="ap-shell"><PhoneApprovalsProvider value={queue}>{page === 'approvals' ? <div className="device-screen">{c}</div> : c}</PhoneApprovalsProvider></div>
    : <div className="main-content"><div className="page-inner">{c}</div></div>;
  createRoot(document.getElementById('root')!).render(<StrictMode>{wrap(<Body />)}</StrictMode>);
}
