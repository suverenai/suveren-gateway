import { useState, useCallback, useMemo, useEffect } from 'react';
import { SkelLine, SkelBlock, SkelArea } from '../../components/LoadGate';
import { ApprovalRow } from '../../components/ApprovalRow';
import { announceApprovalDecided, QUEUE_VIEWS, type QueueView } from '../../lib/approval-flow';
import { profileDisplayName } from '../../lib/profile-display';
import { pageHost } from '../../host';
import { aggregateThread, type ThreadItem } from './thread';
import { AwaitingOthersCard } from './AwaitingOthersCard';
import type { ApprovalsHost } from './host';

type StatusFilter = 'pending' | 'all';

/**
 * The Approvals page — ONE page for the gateway page and the phone app (the gateway's /approvals as it was, moved here).
 *  - For me: what waits for this person, oldest first. A row opens the host's card.
 *  - Others: proposals waiting on other people, with Cancel / Withdraw where the host can.
 *  - All: the recent thread (Pending / All chips, area chips, "Automatic actions").
 *
 * `host` is the host's section (`pageHost().approvals`); a screen that draws the page around its own state passes it.
 */
export function ApprovalsPage({ host: given }: { host?: ApprovalsHost } = {}) {
  const host = given ?? pageHost().approvals;
  // UI spec §17.1 — one menu ("Show: For me / Others / All") in place of the three tabs.
  const [view, setView] = useState<QueueView>('me');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('pending');
  const [profileFilter, setProfileFilter] = useState<string | null>(null);
  const [includeAutonomous, setIncludeAutonomous] = useState(false);

  // The queue "For me" is read once for the whole app by the host: the page and the host's card panel share it.
  const queue = host.useQueue();
  const { entries, loaded, manifests, titles, userId } = queue;
  const others = host.useOthers(view === 'others');
  const thread = host.useThread(statusFilter, view === 'all');
  const ids = useMemo(() => entries.map((e) => e.id), [entries]);
  const queueLoading = !loaded;
  (host.useOpenLink ?? noOpenLink)({ loaded, ids, open: queue.open });

  const proposals = thread.proposals;
  const receipts = thread.receipts;
  const loading = thread.loading;

  const profileIds = useMemo(() => {
    const set = new Set<string>();
    for (const p of proposals) set.add(p.profileId);
    for (const r of receipts) set.add(r.profileId);
    return Array.from(set).sort();
  }, [proposals, receipts]);

  const items: ThreadItem[] = useMemo(
    () => aggregateThread(proposals, receipts, {
      status: statusFilter,
      profile: profileFilter ?? undefined,
      includeAutonomous,
    }),
    [proposals, receipts, statusFilter, profileFilter, includeAutonomous],
  );

  // Genuinely "awaiting others" = above-cap proposals I already approved that are still pending on other approvers, PLUS
  // above-cap proposals I CREATED that are still pending (the host merges them, once each). Review-mode domain proposals
  // are NOT here — they're mine to approve and live under "For me".
  const awaitingOthersAll = useMemo(
    () => [...others.proposals].sort((a, b) => b.createdAt - a.createdAt),
    [others.proposals],
  );

  const awaitingMeCount = entries.length;
  const extras = queue.extras;

  // A card in the "All" view was decided: re-read everything.
  const handleDecidedInThread = useCallback(() => {
    void queue.refresh();
    void others.refresh();
    void thread.refresh();
    announceApprovalDecided();
  }, [queue, others, thread]);

  // ─── Pieces of the page ────────────────────────────────────────────────
  const showMenu = (
    <label className="av3-show">
      <span>Show</span>
      <span className="av3-select">
        <select
          data-testid="queue-view"
          value={view}
          onChange={(ev) => {
            const v = ev.target.value as QueueView;
            setView(v);
            if (v === 'all') void thread.refresh();
          }}
          aria-label="Show"
        >
          {QUEUE_VIEWS.map(v => (
            <option key={v.id} value={v.id}>
              {v.label}
            </option>
          ))}
        </select>
        <svg className="i" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
      </span>
    </label>
  );

  // The standard page header row (title left, the menu at the far right edge of the frame).
  const pageHead = (actions: React.ReactNode) => (
    <header className="page-header">
      <h1 className="page-title">Approvals</h1>
      <div className="page-header-actions">{actions}</div>
    </header>
  );
  const listHeader = pageHead(showMenu);

  const rows = (
    <div className="av3-rows">
      {entries.length > 0 && (
        <div className="av3-lh"><span>{entries.length} waiting for you</span><span>oldest first</span></div>
      )}
      {extras?.firstRows}
      {entries.map(e => (
        <ApprovalRow
          key={e.id}
          proposal={e.proposal}
          manifests={manifests}
          titles={titles}
          onOpen={() => queue.open(e.id)}
          who={e.route === 'approver' ? 'Team approval — other people are involved' : undefined}
        />
      ))}
    </div>
  );

  const empty = <p className="av3-empty" data-testid="queue-empty">Nothing waiting for you.</p>;

  return (
    <div className="av3-page" data-view={view}>
      {view === 'me' && (
        <>
          {listHeader}
          {queueLoading ? (
            // DEC-98: the list greyed out at its real place until the queue is in.
            <section className="av3-pane" aria-label="Approvals">
              <div className="av3-pane-scroll"><ApprovalListSkeleton label={queue.loadingLabel} /></div>
            </section>
          ) : (
            <section className="av3-pane" aria-label="Approvals">
              <div className="av3-pane-scroll">
                {extras?.top}
                {awaitingMeCount === 0 && !extras?.firstRows ? (extras?.hideEmpty ? null : empty) : rows}
                {extras?.bottom}
              </div>
            </section>
          )}
        </>
      )}

      {/* ─── Others: waiting on other people ───────────────────────── */}
      {view === 'others' && (
        <>
        {listHeader}
        <section className="av3-pane" aria-label="Waiting on others">
          <div className="av3-pane-scroll">
            {others.error ? (
              <p className="av3-empty" data-testid="others-read-failed">{others.error}</p>
            ) : awaitingOthersAll.length === 0 ? (
              <p className="av3-empty">Nothing is waiting on others.</p>
            ) : (
              <div className="av3-stack">
                {awaitingOthersAll.map(proposal => (
                  <AwaitingOthersCard
                    key={proposal.id}
                    proposal={proposal}
                    currentUserId={userId}
                    useTeamInfo={host.useTeamInfo}
                    onCancel={host.cancel ? async () => {
                      try {
                        await host.cancel!(proposal);
                        void others.refresh();
                        void queue.refresh();
                      } catch (err) {
                        alert(err instanceof Error ? err.message : 'Cancel failed');
                      }
                    } : undefined}
                    onWithdraw={host.withdraw ? async () => {
                      await host.withdraw!(proposal);
                      void others.refresh();
                    } : undefined}
                  />
                ))}
              </div>
            )}
          </div>
        </section>
        </>
      )}

      {/* ─── All: recent activity (the legacy domain thread) ───────── */}
      {view === 'all' && (
        <>
        {listHeader}
        <section className="av3-pane" aria-label="All approvals">
          <div className="av3-pane-scroll">
            <div className="filter-chips" style={{ marginBottom: '1rem' }}>
              <button
                className={`filter-chip ${statusFilter === 'pending' ? 'selected' : ''}`}
                onClick={() => setStatusFilter('pending')}
              >
                Pending
              </button>
              <button
                className={`filter-chip ${statusFilter === 'all' ? 'selected' : ''}`}
                onClick={() => setStatusFilter('all')}
              >
                All
              </button>

              {profileIds.length > 0 && (
                <span style={{ width: 1, background: 'var(--border)', alignSelf: 'stretch', margin: '0 0.25rem' }} />
              )}

              {profileIds.map((pid) => (
                <button
                  key={pid}
                  className={`filter-chip ${profileFilter === pid ? 'selected' : ''}`}
                  onClick={() => setProfileFilter(profileFilter === pid ? null : pid)}
                >
                  {profileDisplayName(pid)}
                </button>
              ))}

              {statusFilter === 'all' && (
                <>
                  <span style={{ width: 1, background: 'var(--border)', alignSelf: 'stretch', margin: '0 0.25rem' }} />
                  <button
                    className={`filter-chip ${includeAutonomous ? 'selected' : ''}`}
                    onClick={() => setIncludeAutonomous(!includeAutonomous)}
                    title="Include actions that ran without a human review (automatic mode)"
                  >
                    {includeAutonomous ? '✓ ' : ''}Automatic actions
                  </button>
                </>
              )}
            </div>

            {thread.error ? (
              <p className="av3-empty" data-testid="thread-read-failed">{thread.error}</p>
            ) : loading && items.length === 0 ? (
              <ApprovalListSkeleton />
            ) : items.length === 0 ? (
              <p className="av3-empty">
                {statusFilter === 'pending' ? 'Nothing waiting for you.' : 'Nothing here yet.'}
              </p>
            ) : (
              <div className="av3-stack av3-inline">
                {items.map((item) => (
                  <host.ThreadItemView key={item.id} item={item} onDecided={handleDecidedInThread} />
                ))}
              </div>
            )}
          </div>
        </section>
        </>
      )}
    </div>
  );
}

const noOpenLink = () => undefined;

/** DEC-98: the approvals list greyed out — its count line and three rows, at the real row height. */
function ApprovalListSkeleton({ label }: { label?: string } = {}) {
  return (
    <SkelArea label={label}>
      <div className="av3-rows" data-testid="approvals-skeleton">
        <div className="av3-lh"><SkelLine w="8rem" h="0.8rem" /><SkelLine w="5rem" h="0.8rem" /></div>
        {[0, 1, 2].map(i => <SkelBlock key={i} h="4rem" radius="0.75rem" style={{ marginBottom: '0.5rem' }} />)}
      </div>
    </SkelArea>
  );
}
