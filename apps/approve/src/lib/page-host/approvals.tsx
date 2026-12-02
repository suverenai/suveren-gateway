/**
 * The phone's side of the shared Approvals page (packages/approval-card/src/pages/approvals/host.ts).
 * Reads the Authority Server only, through the session's reader (pageBound().reader, the phone's own limits and session).
 * A part the phone cannot serve is left out: no team names (the server's team routes refuse a phone session), no Cancel or
 * Withdraw (a phone decision is a signed device decision, made on the card, never here), no tickets in "All".
 *
 * "For me" is the list the phone already kept (fast refresh, gives, held cards, badge, push): the screen that owns that logic
 * (screens/Requests.tsx, App.tsx) hands it to the page through `PhoneApprovalsProvider`; nothing of it moved or was dropped.
 */
import { createContext, useCallback, useContext, useState } from 'react';
import type { ApprovalsHost, ApprovalsOthersState, ApprovalsQueueState, ApprovalsThreadState } from '@suveren/approval-card/pages-host/approvals/host';
import { THREAD_STATUS_LABEL, type ThreadItem } from '@suveren/approval-card/pages-host/approvals/thread';
import { useVisiblePolling } from '@suveren/approval-card/hooks/useVisiblePolling';
import { ApprovalRow } from '@suveren/approval-card/components/ApprovalRow';
import { ApprovalSummary } from '@suveren/approval-card/components/ApprovalSummary';
import { AreaIcon } from '@suveren/approval-card/components/AreaIcon';
import { areaName, ageLabel } from '@suveren/approval-card/lib/core-objects';
import { useAreaCatalog } from '@suveren/approval-card/lib/area-catalog';
import { areaIcon } from '@suveren/approval-card/lib/area';
import type { Proposal } from '@suveren/approval-card/types';
import { liveBoundOrNull, pageBound } from './bound';
import { P } from '../../texts';

const PollEvery = 30_000;

/** The one reader text: new reader-facing wording in this file stays here. */
export const APPROVALS_TEXTS = {
  detailsOnComputer: 'The details are on the computer that did this.', // approved 2026-12-01
};

const QueueContext = createContext<ApprovalsQueueState | null>(null);
/** The screen that keeps the phone's request list provides it here; the shared page reads it through `useQueue`. */
export const PhoneApprovalsProvider = QueueContext.Provider;

function usePhoneQueue(): ApprovalsQueueState {
  const q = useContext(QueueContext);
  if (!q) throw new Error('The phone\'s request list is not available here.');
  return q;
}

/** The phone's titles are read once per open of the list (AS `/api/mandates/mine`): a hook for the screen that owns the queue. */
export function usePhoneMandateTitles(signedIn: boolean): Record<string, string> {
  const [titles, setTitles] = useState<Record<string, string>>({});
  const read = useCallback(() => {
    if (!signedIn || !liveBoundOrNull()) return;
    // A failed read says so by showing no titles: the earlier ones are never kept on screen as if they were current.
    const none = () => setTitles((old) => (Object.keys(old).length === 0 ? old : {}));
    void pageBound().reader.mandateTitles().then((r) => { if (r.ok) setTitles((old) => (sameTitles(old, r.data) ? old : r.data)); else none(); }, none);
  }, [signedIn]);
  useVisiblePolling(read, 60_000, signedIn);
  return titles;
}
function sameTitles(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
}

function usePhoneOthers(enabled: boolean): ApprovalsOthersState {
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    if (!liveBoundOrNull()) return;
    const r = await pageBound().reader.waitingOnOthers();
    // A failed read says so and shows no list: the older one is never shown as if it were current.
    if (r.ok) { setProposals(r.data); setError(null); } else { setProposals([]); setError(P.listFailed); }
  }, []);
  useVisiblePolling(enabled ? refresh : noop, PollEvery, enabled);
  return { proposals, error, refresh };
}

function usePhoneThread(status: 'pending' | 'all', enabled: boolean): ApprovalsThreadState {
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    if (!liveBoundOrNull()) return;
    try {
      const r = await pageBound().reader.thread(status);
      if (r.ok) { setProposals(r.data); setError(null); } else { setProposals([]); setError(P.listFailed); }
    } finally {
      setLoading(false);
    }
  }, [status]);
  useVisiblePolling(enabled ? refresh : noop, PollEvery, `${enabled}:${status}`);
  return { proposals, receipts: NO_RECEIPTS, loading, error, refresh };
}
const noop = (): void => undefined;
const NO_RECEIPTS: never[] = [];

/** A waiting proposal opens its card in the phone's panel; a decided one is a record row (what the server still holds of it). */
function PhoneThreadItemView({ item }: { item: ThreadItem; onDecided: () => void }) {
  const q = usePhoneQueue();
  if (item.kind !== 'proposal') return null; // the server does not serve a phone its tickets
  const p = item.proposal;
  if (p.status === 'pending') {
    return <ApprovalRow proposal={p} manifests={q.manifests} titles={q.titles} onOpen={() => q.open(p.id)} />;
  }
  return <RecordRow proposal={p} />;
}

function RecordRow({ proposal }: { proposal: Proposal }) {
  const catalog = useAreaCatalog();
  const area = areaName(proposal.profileId, catalog);
  return (
    <div className="av3-row" data-testid="thread-record-row" data-proposal-id={proposal.id}>
      <div className="appr-item-head av3-row-head">
        <span className="av3-type">
          <span className="av3-mtag av3-tag-framed">Action</span>
          <span className="av3-mtag av3-tag-area"><AreaIcon icon={areaIcon(proposal.profileId)} />{area}</span>
          <span>{ageLabel(proposal.createdAt * 1000, Date.now())}</span>
        </span>
        <span className="av3-row-title"><ApprovalSummary proposal={proposal} manifests={[]} /></span>
        <span className="av3-row-meta">
          <b>{THREAD_STATUS_LABEL[proposal.status] ?? proposal.status}</b>
          <span>{APPROVALS_TEXTS.detailsOnComputer}</span>
        </span>
      </div>
    </div>
  );
}

export const phoneApprovals: ApprovalsHost = {
  useQueue: usePhoneQueue,
  useOthers: usePhoneOthers,
  useThread: usePhoneThread,
  ThreadItemView: PhoneThreadItemView,
  // useTeamInfo, cancel, withdraw: left out — see the file header.
};
