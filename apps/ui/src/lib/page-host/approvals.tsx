/**
 * The gateway page's side of the shared Approvals page (packages/approval-card/src/pages/approvals/host.ts).
 * Thin wrappers over spClient and the gateway's own contexts: the page must look and work exactly as it did before it moved.
 * The reads, events and polling below are the ones ProposalReviewPage made itself, unchanged.
 */
import { useState, useCallback, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { ApprovalsHost, ApprovalsOthersState, ApprovalsQueueState, ApprovalsThreadState } from '@suveren/approval-card/pages-host/approvals/host';
import type { ThreadItem } from '@suveren/approval-card/pages-host/approvals/thread';
import { useVisiblePolling } from '@suveren/approval-card/hooks/useVisiblePolling';
import { contentHashForDecision } from '@suveren/approval-card/lib/use-proposal-content';
import { useAuth } from '../../contexts/AuthContext';
import { useSSEEvent } from '../../contexts/EventSourceContext';
import { useApprovalQueue } from '../../contexts/ApprovalQueueContext';
import { useLiveEventsUp, LIVE_BACKUP_MS } from '../../hooks/useLiveEvents';
import { spClient, type Proposal, type ExecutionReceipt } from '../sp-client';
import { useApprovalTeamInfo } from '../approval-team-info';
import { ActionCard } from '../../components/ActionCard';

function useGatewayQueue(): ApprovalsQueueState {
  const { entries, loaded, manifests, titles, refresh, requestOpen, userId } = useApprovalQueue();
  return { entries, loaded, manifests, titles, userId, open: requestOpen, refresh };
}

// ONE way to see an approval: the slide-in panel. `?open=<id>` (from the dashboard) opens it, once.
function useGatewayOpenLink({ loaded, ids, open }: { loaded: boolean; ids: string[]; open(id: string): void }): void {
  const [searchParams, setSearchParams] = useSearchParams();
  useEffect(() => {
    const id = searchParams.get('open');
    if (!id || !loaded) return;
    if (ids.includes(id)) open(id);
    const next = new URLSearchParams(searchParams);
    next.delete('open');
    setSearchParams(next, { replace: true });
  }, [searchParams, loaded, ids, open, setSearchParams]);
}

function useGatewayOthers(): ApprovalsOthersState {
  const { domain, user } = useAuth();
  const userId = user?.id ?? '';
  const live = useLiveEventsUp();

  // Above-cap proposals where I already approved but others haven't yet.
  const [approvedByMeStillPending, setApprovedByMeStillPending] = useState<Proposal[]>([]);
  const fetchApprovedByMe = useCallback(async () => {
    if (!userId) return;
    try {
      // We have no dedicated endpoint for this yet. Derive from the domain proposals that have pendingApprovers (above-cap) and
      // userId in approvedBy: the AS returns all pending proposals, including those with empty pendingDomains.
      const ps = await spClient.getMyProposals(domain);
      const mine = ps.filter(p =>
        p.status === 'pending' &&
        p.pendingApprovers &&
        p.pendingApprovers.includes(userId) &&
        p.approvedBy &&
        userId in p.approvedBy,
      );
      setApprovedByMeStillPending(mine);
    } catch {
      // keep previous state
    }
  }, [userId, domain]);

  useSSEEvent('proposal-approved', fetchApprovedByMe);
  useSSEEvent('proposal-rejected', fetchApprovedByMe);
  useSSEEvent('as-changed', fetchApprovedByMe);
  useVisiblePolling(fetchApprovedByMe, live ? LIVE_BACKUP_MS : 30_000, `${userId}:${domain}`);

  // Above-cap proposals I CREATED, still pending (2026-10-15, real-gateway e2e). Primary source: the AS's own creator-scoped
  // query (suveren-as#89, GET /api/proposals?creator=me) — works across every device. `getProposalsCreatedByMe` returns `null`
  // on a 400, the one way to tell an OLDER AS that doesn't support the mode yet from "genuinely nothing pending" — only THEN
  // fall back to the gateway's own local submission record. Never both at once — one list replaces the other outright, so a
  // proposal can never appear twice.
  const [myPendingProposals, setMyPendingProposals] = useState<Proposal[]>([]);
  const fetchMyPendingProposals = useCallback(async () => {
    try {
      const fromAS = await spClient.getProposalsCreatedByMe();
      if (fromAS !== null) {
        setMyPendingProposals(fromAS);
        return;
      }
      setMyPendingProposals(await spClient.getMyPendingProposals());
    } catch {
      // keep previous state
    }
  }, []);

  useSSEEvent('proposal-added', fetchMyPendingProposals);
  useSSEEvent('proposal-approved', fetchMyPendingProposals);
  useSSEEvent('proposal-rejected', fetchMyPendingProposals);
  useSSEEvent('as-changed', fetchMyPendingProposals);
  useVisiblePolling(fetchMyPendingProposals, live ? LIVE_BACKUP_MS : 30_000);

  useEffect(() => {
    void fetchApprovedByMe();
    void fetchMyPendingProposals();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const seen = new Set<string>();
  const proposals: Proposal[] = [];
  for (const p of [...approvedByMeStillPending, ...myPendingProposals]) {
    if (!seen.has(p.id)) {
      seen.add(p.id);
      proposals.push(p);
    }
  }
  const refresh = useCallback(async () => { await Promise.all([fetchApprovedByMe(), fetchMyPendingProposals()]); }, [fetchApprovedByMe, fetchMyPendingProposals]);
  return { proposals, refresh };
}

function useGatewayThread(status: 'pending' | 'all'): ApprovalsThreadState {
  const { domain } = useAuth();
  const live = useLiveEventsUp();
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [receipts, setReceipts] = useState<ExecutionReceipt[]>([]);
  const [loading, setLoading] = useState(true);

  const fetchThread = useCallback(async () => {
    try {
      const { proposals: ps, receipts: rs } = await spClient.getThread({ domain, status, sinceDays: 7 });
      setProposals(ps);
      setReceipts(rs);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, [domain, status]);

  useSSEEvent('as-changed', fetchThread);
  useVisiblePolling(fetchThread, live ? LIVE_BACKUP_MS : 30_000, `${domain}:${status}`);
  // A refusal after approval arrives later, from the Authority Server: read the list again when the gateway says so.
  useSSEEvent('denial-recorded', fetchThread);
  useSSEEvent('execution-failed', fetchThread);
  return { proposals, receipts, loading, refresh: fetchThread };
}

/** One entry of the "All" view: a waiting proposal is the approval card, the rest are records (the gateway's local archive). */
function GatewayThreadItemView({ item, onDecided }: { item: ThreadItem; onDecided: () => void }) {
  const { manifests, toolDisplay, titles, userId } = useApprovalQueue();
  // The tool is namespaced `<integrationId>__<tool>`, which is the only link back from a proposal to the connector that produced it.
  const linksForTool = (tool: string) => manifests.find(m => m.id === tool.split('__')[0])?.proposalLinks;
  return (
    <ActionCard
      proposalLinks={item.kind === 'proposal' ? linksForTool(item.proposal.tool) : undefined}
      toolDisplay={item.kind === 'proposal' ? toolDisplay[item.proposal.tool] : undefined}
      manifests={manifests}
      currentUserId={userId}
      item={item}
      mandateTitle={item.kind === 'proposal' ? (item.proposal.authorizationId ? titles[item.proposal.authorizationId] : undefined) : undefined}
      onDecided={onDecided}
    />
  );
}

export const gatewayApprovals: ApprovalsHost = {
  useQueue: useGatewayQueue,
  useOpenLink: useGatewayOpenLink,
  useOthers: useGatewayOthers,
  useThread: useGatewayThread,
  ThreadItemView: GatewayThreadItemView,
  useTeamInfo: useApprovalTeamInfo,
  cancel: async (proposal) => { await spClient.rejectProposal(proposal.id, { reason: 'cancelled by creator' }); },
  // No `shown_hash`: the "Others" card does not render the AU10 preview/request-context pipeline (ApprovalBody) that produces
  // one — nothing here is a "what was shown" read to fingerprint, so it is omitted rather than invented. `content_hash` still
  // applies (PE1): the proposal's own content fingerprint, independent of any rendering.
  withdraw: async (proposal) => {
    const contentHash = await contentHashForDecision(proposal);
    await spClient.withdrawProposal(proposal.id, undefined, contentHash);
  },
};
