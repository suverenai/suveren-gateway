/**
 * The gateway page's side of the shared Tickets page (packages/approval-card/src/pages/tickets/host.ts).
 * Thin wrappers over spClient: the gateway page must look and work exactly as before the page moved.
 * Every member is served here, the computer's own archive included.
 */
import type { TicketsHost } from '@suveren/approval-card/pages-host/tickets/host';
import { spClient } from '../sp-client';
import { deviceClient } from '../device-client';
import { useAuth } from '../../contexts/AuthContext';

function useGatewayViewer() {
  const { activeTeam, groupId, domain } = useAuth();
  return { isAdmin: activeTeam?.isAdmin === true, groupId, domain };
}

export const gatewayTickets: TicketsHost = {
  useViewer: useGatewayViewer,
  getTicketsPage: (o) => spClient.getMyReceiptsPage(o),
  getProposalsForRefusals: (domain) => spClient.getMyProposals(domain, 'all'),
  getMandateTitles: async () => {
    const titles: Record<string, string> = {};
    for (const item of await spClient.getMyAttestations()) {
      if (item.authorization_id && item.title) titles[item.authorization_id] = item.title;
    }
    return titles;
  },
  // `/health` carries the Authority Server's base URL; unreadable = no link, never a wrong one.
  getAuthorityServerUrl: async () => {
    const d = await fetch('/health').then(r => r.json());
    return typeof d.spUrl === 'string' ? d.spUrl.replace(/\/$/, '') : '';
  },

  getTeamTicketsPage: (groupId, o) => spClient.listTeamReceiptsPage(groupId, o),
  listUsers: () => spClient.listUsers(),

  getLastSeenTicketsAt: () => spClient.getLastSeenTicketsAt(),
  // The sidebar's badge listens for this: moved after the persisted cutoff is.
  markTicketsSeen: async (ts) => {
    const persisted = await spClient.markTicketsSeen(ts);
    window.dispatchEvent(new Event('suveren:tickets-seen-changed'));
    return persisted;
  },
  fetchEvidenceBundle: () => spClient.fetchEvidenceBundle(),
  getLocalAuthorizations: () => spClient.getLocalAuthorizations(),
  getTicketHeadlines: () => spClient.getTicketHeadlines(),
  getArchivedReceipt: (id) => spClient.getArchivedReceipt(id),
  getReceiptAttachmentPreview: (id, sha256) => spClient.getReceiptAttachmentPreview(id, sha256),
  getToolDisplay: () => spClient.getToolDisplay(),
  getShownSnapshot: shownSnapshotOrPhone,
};

/**
 * This computer's "What you saw" copy; without one, whether the person approved on their PHONE: an approving device decision on the
 * Authority Server's record whose key is an `approve-app` device of the person's own verified device list (never a label or a guess).
 * Any failure keeps today's plain off-device answer.
 */
export async function shownSnapshotOrPhone(id: string): ReturnType<NonNullable<TicketsHost['getShownSnapshot']>> {
  const resp = await spClient.getShownSnapshot(id);
  if (resp.status !== 'off_device') return resp;
  try {
    const [proposal, devices] = await Promise.all([spClient.getProposal(id), deviceClient.devices()]);
    const decisions = (proposal as { deviceDecisions?: Array<{ keyId?: unknown; decision?: unknown }> }).deviceDecisions ?? [];
    if (!devices.ok) return resp;
    const phones = new Set(devices.data.rows.filter((r) => r.kind === 'approve-app').map((r) => r.keyId));
    const onPhone = decisions.some((d) => typeof d.keyId === 'string' && phones.has(d.keyId) && isApproval(d.decision));
    return onPhone ? { status: 'off_device', decidedOn: 'phone' } : resp;
  } catch {
    return resp;
  }
}

function isApproval(decision: unknown): boolean {
  const kind = typeof decision === 'string' ? decision : (decision as { kind?: unknown; decision?: unknown } | null)?.kind ?? (decision as { decision?: unknown } | null)?.decision;
  return kind === 'commit' || kind === 'approve';
}
