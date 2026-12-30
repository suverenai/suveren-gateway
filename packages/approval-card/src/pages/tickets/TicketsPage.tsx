import { useState, useMemo, useCallback, useEffect, useRef, type ReactNode } from 'react';
import { LoadGate, Gated, SkelLine, SkelBlock, SkelArea, useNetworkSettled } from '../../components/LoadGate';
import type { ExecutionReceipt, Proposal, IntegrationManifest } from '../../types';
import type { LocalAuthorization, SignatureStatus } from './types';
import { approvalHost, hostData, pageHost } from '../../host';
import { ticketsHost } from './tickets-host';
import { actionLabel } from '../../lib/receipt-summary';
import { ReceiptCard } from '../../components/ReceiptCard';
import { NoTicketRow } from '../../components/NoTicketRow';
import { ReceiptCompleteDialog } from '../../components/ReceiptCompleteDialog';
import { EmptyState } from '../../components/EmptyState';
import { AreaFilterPills, type AreaFilterOption } from '../../components/AreaFilterPills';
import { useVisiblePolling } from '../../hooks/useVisiblePolling';
import { parseTicketFilter, matchesTicketFilter, isNewTicket, groupTicketsByDay, noTicketRowInView, TICKET_FILTERS, type TicketFilter } from '../../lib/core-objects';
import { useAreaCatalog } from '../../lib/area-catalog';
import { resolveAreaName, areaIconFor, parseAreaFilter, matchesAreaFilter } from '../../lib/area';
import { searchState, countLine, SEARCH_TEXTS } from './search-load';
import { shortProfileId } from '../../lib/profile-identity';
import { systemDisplayName, splitTool } from '../../lib/approval-view';

type TimeRange = '1d' | '7d' | '30d' | 'all';

function formatDate(ts: number): string {
  return new Date(ts * 1000).toLocaleString();
}

function isWithinTimeRange(receipt: ExecutionReceipt, range: TimeRange): boolean {
  if (range === 'all') return true;
  const days = range === '1d' ? 1 : range === '7d' ? 7 : 30;
  const cutoff = Math.floor(Date.now() / 1000) - days * 86400;
  return receipt.timestamp >= cutoff;
}

/**
 * Search over what a ticket row shows — its area, headline, tool, mandate and
 * short id — plus the values it carries. Every field is optional on the wire
 * (2026-10-17: tickets without `attestationHash` crashed the page as soon as a
 * search matched nothing), so each one is read null-safe.
 */
function matchesSearch(receipt: ExecutionReceipt, query: string, shown: Array<string | null | undefined>): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const texts = [
    ...shown,
    receipt.id,
    receipt.action,
    receipt.profileId,
    JSON.stringify(receipt.executionContext ?? {}),
  ];
  return texts.some(t => typeof t === 'string' && t.toLowerCase().includes(q));
}

/** Merge receipts by id, newest first — so polling adds new receipts without
 *  dropping older windows the user loaded via "Load older". */
function mergeReceipts(prev: ExecutionReceipt[], incoming: ExecutionReceipt[]): ExecutionReceipt[] {
  const byId = new Map(prev.map(r => [r.id, r]));
  for (const r of incoming) byId.set(r.id, r);
  return [...byId.values()].sort((a, b) => b.timestamp - a.timestamp);
}

export function TicketsPage() {
  const host = ticketsHost();
  const viewer = host.useViewer();
  const { groupId, domain } = viewer;
  // The Team tab needs a viewer who administers a team AND a host that can read a team's tickets.
  const isAdmin = viewer.isAdmin && !!host.getTeamTicketsPage;

  const [viewTab, setViewTab] = useState<'mine' | 'team'>('mine');
  // UI spec §12.3: Automatic / Approved / All, carried in the URL so the
  // dashboard's "Automatic tickets" button lands straight on it.
  const route = pageHost().useRoute();
  const searchParams = route.params;
  const setSearchParams = (next: URLSearchParams, o?: { replace?: boolean }) => route.setParams(next, o);
  const kind: TicketFilter = parseTicketFilter(searchParams.get('filter'));
  const setKind = (k: TicketFilter) => {
    const next = new URLSearchParams(searchParams);
    if (k === 'all') next.delete('filter'); else next.set('filter', k);
    setSearchParams(next, { replace: true });
  };
  // UI spec §13.3 — area filter pills, combined with `?filter=` above.
  const areaFilter = parseAreaFilter(searchParams.get('area'));
  // "All" resets the area and the kind together; an area pill changes only the area.
  const setAreaFilter = (shortId: string | null) => {
    const next = new URLSearchParams(searchParams);
    if (shortId === null) { next.delete('area'); next.delete('filter'); } else next.set('area', shortId);
    setSearchParams(next, { replace: true });
  };
  const catalog = useAreaCatalog();
  // "New since your last visit": the previous cutoff, captured once per visit
  // (null until read) — same rule as the Blocked page.
  const [seenCutoff, setSeenCutoff] = useState<number | null>(null);
  const seenCapturedRef = useRef(false);
  const [receipts, setReceipts] = useState<ExecutionReceipt[]>([]);
  // Approved actions the Authority Server then refused: "No ticket" rows. Read
  // from the proposals the Approvals page already reads (their own `refusal`).
  const [refused, setRefused] = useState<Proposal[]>([]);
  // Connector manifests name their own actions ("Email sent"); /health carries
  // the Authority Server's base URL so each row can link to its receipt.
  const [manifests, setManifests] = useState<IntegrationManifest[]>([]);
  const [spUrl, setSpUrl] = useState('');
  const [loading, setLoading] = useState(true);
  // Lazy-loaded user directory keyed by userId for resolving owner names in
  // the Team tab. Populated once on first switch to Team.
  const [userById, setUserById] = useState<Record<string, { name: string; email: string }>>({});
  const [ownerFilters, setOwnerFilters] = useState<Set<string>>(new Set());

  // Search & filter state
  const [search, setSearch] = useState('');
  const [actionFilters, setActionFilters] = useState<Set<string>>(new Set());
  const [timeRange, setTimeRange] = useState<TimeRange>('all');
  const [filtersOpen, setFiltersOpen] = useState(false);

  // Evidence download (local archive + best-effort AS export).
  const [exporting, setExporting] = useState(false);
  const [exportNote, setExportNote] = useState<string | null>(null);

  // Local mandate data (context, intent, bounds), keyed by authorizationId.
  // The AS holds only hashes of these, so the card's mandate rows come from
  // here or not at all.
  const [localAuths, setLocalAuths] = useState<Record<string, LocalAuthorization>>({});
  // Could the local store be read at all? "Unreachable" and "this grant has no
  // local copy" are different facts and must not render as the same sentence.
  const [localUnavailable, setLocalUnavailable] = useState(false);
  // Local signature-verification result per receipt id.
  const [signatures, setSignatures] = useState<Record<string, SignatureStatus>>({});
  // Grant titles, from the AS attestation records, keyed by authorizationId.
  const [grantTitles, setGrantTitles] = useState<Record<string, string>>({});
  // Which receipt's complete record is open, if any.
  const [openReceipt, setOpenReceipt] = useState<ExecutionReceipt | null>(null);

  // Pagination cursor for "Load older" (null = no older receipts within range).
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState(false);
  // Tracks the current tab/group so a context switch replaces (not merges) data.
  const ctxRef = useRef<string>('');

  const fetchPage = useCallback((before?: string) => {
    return viewTab === 'team' && isAdmin && groupId
      ? host.getTeamTicketsPage!(groupId, { before, limit: 200 })
      : host.getTicketsPage({ before, limit: 200 });
  }, [host, viewTab, isAdmin, groupId]);

  const fetchReceipts = useCallback(() => {
    const ctx = viewTab === 'team' ? `team:${groupId}` : 'mine';
    const fresh = ctxRef.current !== ctx; // tab/group switch → replace, not merge
    ctxRef.current = ctx;
    setLoading(true);
    setLoadError(false);
    fetchPage()
      .then(page => {
        if (ctxRef.current !== ctx) return; // a later switch: this answer is for a list no longer shown
        setReceipts(prev => (fresh ? page.receipts : mergeReceipts(prev, page.receipts)));
        setCursor(prev => (fresh ? page.nextBefore : prev ?? page.nextBefore));
      })
      .catch(() => {
        if (ctxRef.current !== ctx) return;
        if (fresh) setReceipts([]);
        // Surface the failure instead of rendering an empty list as if there
        // were simply no receipts (the prior silent .catch hid auth/AS errors).
        setLoadError(true);
      })
      .finally(() => setLoading(false));
  }, [fetchPage, viewTab, groupId]);

  const loadOlder = useCallback(() => {
    if (!cursor || loadingMore) return;
    // Older pages belong to the list they were asked for: after a tab or team switch, an answer for the old list is dropped.
    const ctx = viewTab === 'team' ? `team:${groupId}` : 'mine';
    if (ctxRef.current !== ctx) return;
    setLoadingMore(true);
    setLoadError(false);
    fetchPage(cursor)
      .then(page => {
        if (ctxRef.current !== ctx) return;
        setReceipts(prev => mergeReceipts(prev, page.receipts));
        setCursor(page.nextBefore);
      })
      .catch(() => { if (ctxRef.current === ctx) setLoadError(true); })
      .finally(() => setLoadingMore(false));
  }, [cursor, loadingMore, fetchPage, viewTab, groupId]);

  // Restarted on a tab or team switch: the new list is read at once (and ctxRef moves to it, so older pages load again).
  useVisiblePolling(fetchReceipts, 120_000, `${viewTab}:${groupId ?? ''}`);

  // A search covers all tickets: while it is typed, older pages are read until it is complete or the cap is reached (search-load.ts).
  const [searchPages, setSearchPages] = useState(0);
  const rangeDays = timeRange === 'all' ? 0 : timeRange === '1d' ? 1 : timeRange === '7d' ? 7 : 30;
  const searching = searchState({
    query: search,
    cursor,
    pagesRead: searchPages,
    oldest: receipts.length > 0 ? receipts[receipts.length - 1].timestamp : null,
    rangeCutoff: rangeDays ? Math.floor(Date.now() / 1000) - rangeDays * 86400 : 0,
    failed: loadError,
  });
  // Counted per list, not per search: pages once read stay in the list, so the cap stays true after a search is cleared and retyped.
  useEffect(() => { setSearchPages(0); }, [viewTab, groupId]);
  useEffect(() => {
    if (searching !== 'searching' || loading || loadingMore) return;
    setSearchPages(n => n + 1);
    loadOlder();
  }, [searching, loading, loadingMore, loadOlder]);

  const fetchRefused = useCallback(() => {
    host.getProposalsForRefusals(domain)
      .then(ps => setRefused(ps.filter(p => p.status === 'refused' && !!p.refusal)))
      // Never serve an old list as if it were current: a failed read shows none.
      .catch(() => setRefused([]));
  }, [host, domain]);
  useVisiblePolling(fetchRefused, 120_000, domain);
  approvalHost().useServerEvent('denial-recorded', fetchRefused);

  // A ticket was just issued (MCP server -> control plane -> SSE): refresh
  // now instead of waiting for the poll. If the page is in view, move the
  // persisted cutoff too — the local cutoff stays, so it still shows as new
  // for the rest of this visit.
  const handleNewTicket = useCallback(() => {
    fetchReceipts();
    if (seenCutoff === null || !host.markTicketsSeen) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    host.markTicketsSeen(Date.now()).catch(() => {});
  }, [host, fetchReceipts, seenCutoff]);
  approvalHost().useServerEvent('ticket-recorded', handleNewTicket);

  // Mark seen once this visit has data: capture the previous cutoff first,
  // then persist "now". A display nicety only — failure never blocks the list.
  useEffect(() => {
    // A host without a "last seen" store (the phone) shows no "new since your last visit".
    if (loading || seenCapturedRef.current || !host.getLastSeenTicketsAt || !host.markTicketsSeen) return;
    seenCapturedRef.current = true;
    const markSeen = host.markTicketsSeen;
    host.getLastSeenTicketsAt()
      .then(previous => {
        setSeenCutoff(previous);
        return markSeen(Date.now());
      })
      .catch(() => setSeenCutoff(Number.POSITIVE_INFINITY));
  }, [host, loading]);

  // Manifests (for action labels) and the AS base URL (for receipt links).
  // Both are cosmetic: if either fails the rows still render, just duller —
  // an unlabelled action falls back to "<Profile> · <action_type>", and the
  // "View receipt" link is omitted rather than pointing somewhere wrong.
  useEffect(() => {
    hostData().getLabelManifests()
      .then(setManifests)
      .catch(() => {});
    host.getAuthorityServerUrl()
      .then(setSpUrl)
      .catch(() => {});
  }, [host]);

  // The readable mandate behind each receipt. Context and intent live ONLY on
  // this machine (the AS stores their hashes), and the grant's human name lives
  // only at the AS — so the card joins both. Each is best-effort: a missing
  // source degrades a row to a stated absence, never to a blank that would read
  // as "there was no intent".
  useEffect(() => {
    // Only a host with the computer's archive has these; without it the card says where the details are.
    host.getLocalAuthorizations?.()
      .then(({ authorizations, signatures: sigs }) => {
        setLocalAuths(authorizations);
        setSignatures(sigs);
        setLocalUnavailable(false);
      })
      .catch(() => { setLocalAuths({}); setSignatures({}); setLocalUnavailable(true); });
    host.getMandateTitles()
      .then(setGrantTitles)
      .catch(() => {});
  }, [host]);

  // Pull user directory the first time the admin opens the Team tab so we can
  // resolve owner names for the filter chips and per-row labels.
  useEffect(() => {
    if (viewTab !== 'team' || Object.keys(userById).length > 0 || !host.listUsers) return;
    host.listUsers()
      .then(users => {
        const map: Record<string, { name: string; email: string }> = {};
        for (const u of users) map[u.id] = { name: u.name, email: u.email };
        setUserById(map);
      })
      .catch(() => {});
  }, [host, viewTab, userById]);

  const availableActions = useMemo(() => {
    const set = new Set<string>();
    for (const r of receipts) set.add(r.action);
    return [...set].sort();
  }, [receipts]);

  // Owner list for the Team-tab filter — distinct userIds present on the
  // currently-loaded receipts.
  const availableOwners = useMemo(() => {
    if (viewTab !== 'team') return [] as Array<{ id: string; label: string }>;
    const ids = new Set<string>();
    for (const r of receipts) if (r.userId) ids.add(r.userId);
    return [...ids].map(id => ({
      id,
      label: userById[id]?.name ? `${userById[id].name} (${userById[id].email})` : id,
    })).sort((a, b) => a.label.localeCompare(b.label));
  }, [viewTab, receipts, userById]);

  // Apply all filters (the kind tabs last, so their counts reflect the rest)
  const filteredExceptKind = useMemo(() => {
    return receipts.filter(r => {
      if (!matchesSearch(r, search, [
        resolveAreaName(r.profileId, catalog),
        actionLabel(r, manifests),
        systemDisplayName(splitTool(r.action).integrationId, manifests),
        r.authorizationId ? grantTitles[r.authorizationId] : null,
      ])) return false;
      if (actionFilters.size > 0 && !actionFilters.has(r.action)) return false;
      if (ownerFilters.size > 0 && r.userId && !ownerFilters.has(r.userId)) return false;
      if (!isWithinTimeRange(r, timeRange)) return false;
      return true;
    });
  }, [receipts, search, catalog, manifests, grantTitles, actionFilters, ownerFilters, timeRange]);

  const kindCounts = useMemo(() => {
    const c: Record<TicketFilter, number> = { automatic: 0, approved: 0, all: 0 };
    for (const r of filteredExceptKind) {
      c.all += 1;
      c[matchesTicketFilter(r, 'approved') ? 'approved' : 'automatic'] += 1;
    }
    return c;
  }, [filteredExceptKind]);

  const filteredByKind = useMemo(
    () => filteredExceptKind.filter(r => matchesTicketFilter(r, kind)),
    [filteredExceptKind, kind],
  );

  // UI spec §13.3 — one pill per area present (after every OTHER filter,
  // including the kind tabs, so its counts match what "All" would show).
  const areaOptions: AreaFilterOption[] = useMemo(() => {
    const m = new Map<string, AreaFilterOption>();
    for (const r of filteredByKind) {
      const shortId = shortProfileId(r.profileId);
      const found = m.get(shortId);
      if (found) found.count += 1;
      else m.set(shortId, { shortId, icon: areaIconFor(r.profileId, catalog), name: resolveAreaName(r.profileId, catalog), count: 1 });
    }
    return [...m.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [filteredByKind, catalog]);

  const filtered = useMemo(
    () => filteredByKind.filter(r => matchesAreaFilter(r.profileId, areaFilter)),
    [filteredByKind, areaFilter],
  );

  // "No ticket" rows ride the Approved and All views (a refused action was
  // approved by a person), only for the person's own list, under the same
  // area filter and time range as the tickets around them. A request closed
  // before anyone approved it is only under All (text round item 10).
  const noTicket = useMemo(() => {
    if (viewTab !== 'mine' || kind === 'automatic') return [] as Array<Proposal & { timestamp: number }>;
    const cutoff = timeRange === 'all' ? 0 : Math.floor(Date.now() / 1000) - (timeRange === '1d' ? 1 : timeRange === '7d' ? 7 : 30) * 86400;
    return refused
      .filter(p => noTicketRowInView(p, kind) && matchesAreaFilter(p.profileId, areaFilter) && p.refusal!.at >= cutoff)
      .map(p => ({ ...p, timestamp: p.refusal!.at }))
      .sort((a, b) => b.timestamp - a.timestamp);
  }, [refused, viewTab, kind, areaFilter, timeRange]);

  // Tickets and "No ticket" rows, newest first, grouped by day together.
  const dayEntries = useMemo(
    () => [
      ...filtered.map(r => ({ timestamp: r.timestamp, receipt: r as ExecutionReceipt | null, refusal: null as Proposal | null })),
      ...noTicket.map(p => ({ timestamp: p.timestamp, receipt: null as ExecutionReceipt | null, refusal: p as Proposal | null })),
    ].sort((a, b) => b.timestamp - a.timestamp),
    [filtered, noTicket],
  );

  const newCount = useMemo(
    () => (seenCutoff === null ? 0 : filtered.filter(r => isNewTicket(r, seenCutoff)).length),
    [filtered, seenCutoff],
  );

  const hasActiveFilters = actionFilters.size > 0 || ownerFilters.size > 0 || timeRange !== 'all';

  function toggleAction(a: string) {
    setActionFilters(prev => {
      const next = new Set(prev);
      next.has(a) ? next.delete(a) : next.add(a);
      return next;
    });
  }

  function toggleOwner(id: string) {
    setOwnerFilters(prev => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }

  function clearAllFilters() {
    setActionFilters(new Set());
    setOwnerFilters(new Set());
    setTimeRange('all');
    setSearch('');
  }

  /**
   * Download the evidence bundle: the LOCAL receipt archive (works even if the
   * AS is gone) merged with a best-effort AS export. The control-plane states
   * which sources contributed; surface a partial-source note rather than
   * pretending the file is complete.
   */
  async function downloadEvidence() {
    setExporting(true);
    setExportNote(null);
    try {
      const { bundle, filename } = await host.fetchEvidenceBundle!();
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }),
      );
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
      const src = (bundle.sources ?? {}) as { local?: boolean; authorityServer?: boolean; localError?: string; asError?: string };
      if (!src.authorityServer) {
        setExportNote(`Downloaded local evidence only — ${src.asError ?? 'Authority Server export unavailable.'}`);
      } else if (!src.local) {
        setExportNote(`Downloaded Authority Server history only — ${src.localError ?? 'local archive unavailable.'}`);
      }
    } catch (err) {
      setExportNote(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="ob-page">
      <div className="page-header">
        <div className="page-header-text">
          <h1 className="page-title">Tickets</h1>
          <p className="page-subtitle">
            Execution history for agent actions.
            {newCount > 0 && <> <b data-testid="tickets-new-count">{newCount} new since your last visit</b></>}
          </p>
        </div>
        <div className="page-header-actions">
          {host.fetchEvidenceBundle && (
            <button className="btn btn-secondary" onClick={downloadEvidence} disabled={exporting}>
              {exporting ? 'Preparing…' : 'Download evidence'}
            </button>
          )}
        </div>
      </div>
      {exportNote && (
        <div style={{ marginBottom: '1rem', color: 'var(--text-tertiary)', fontSize: '0.875rem' }}>
          {exportNote}
        </div>
      )}

      {/* DEC-98: tabs with counts, area pills and the ticket list appear in one go, once the tickets and the names
          they show (catalog, manifests, mandate titles) are in. */}
      <LoadGate parts={['tickets']}>
      <TicketsGated loading={loading}>
      {/* Mine | Team tab strip — Team is admin-only */}
      {isAdmin && (
        <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '1rem', borderBottom: '1px solid var(--border)' }}>
          {(['mine', 'team'] as const).map(tab => (
            <button
              key={tab}
              onClick={() => setViewTab(tab)}
              className="btn btn-ghost"
              style={{
                borderRadius: 0,
                padding: '0.5rem 0.875rem',
                borderBottom: viewTab === tab ? '2px solid var(--accent)' : '2px solid transparent',
                color: viewTab === tab ? 'var(--text-primary)' : 'var(--text-tertiary)',
                fontWeight: viewTab === tab ? 600 : 500,
              }}
            >
              {tab === 'mine' ? 'Mine' : 'Team'}
            </button>
          ))}
        </div>
      )}

      <div className={`tickets-toolbar${areaOptions.length >= 2 ? ' has-area-all' : ''}`}>
        {/* One row of filters on a phone (kind pills and area pills share it, with one "All"); the gateway's wide window keeps the kind pills beside the search and the area pills under them. */}
        <div className="tickets-filter-row">
          {/* UI spec §12.3 — Automatic / Approved / All */}
          <div className="ftabs ftabs-mode" role="tablist" aria-label="Which tickets">
            {TICKET_FILTERS.map(k => (
              <button
                key={k}
                type="button"
                role="tab"
                className={`ftab${k === 'all' ? ' ftab-kind-all' : ''}`}
                data-testid={`tickets-filter-${k}`}
                aria-selected={kind === k}
                onClick={() => setKind(k)}
              >
                {k === 'automatic' ? 'Automatic' : k === 'approved' ? 'Approved' : 'All'}
                <span className="n">{kindCounts[k]}</span>
              </button>
            ))}
          </div>
          {/* UI spec §13.3 — area filter pills, next to the kind tabs. */}
          <AreaFilterPills areas={areaOptions} selected={areaFilter} onSelect={setAreaFilter} totalCount={filteredByKind.length} allSelected={kind === 'all'} />
        </div>
        {/* Search + Filters — quiet, on the same row (maintainer 2026-10-17) */}
        <div className="search-filter-bar">
          <div className="search-input-wrap">
            <span className="search-icon">&#x2315;</span>
            <input
              type="search"
              className="form-input search-input"
              data-testid="tickets-search"
              placeholder="Search tickets"
              aria-label="Search tickets"
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
            {search && (
              <button className="search-clear" onClick={() => setSearch('')}>
                &times;
              </button>
            )}
          </div>
          <button
            className={`btn btn-sm btn-secondary${filtersOpen ? ' active' : ''}`}
            onClick={() => setFiltersOpen(!filtersOpen)}
          >
            Filters{hasActiveFilters ? ` (${actionFilters.size + (timeRange !== 'all' ? 1 : 0)})` : ''}
          </button>
        </div>
      </div>
      {kind === 'automatic' && (
        <p className="page-subtitle" style={{ marginTop: '-0.25rem' }}>Automatic — no person approved these. Approved tickets are under "Approved".</p>
      )}


      {/* Expandable filter panel */}
      {filtersOpen && (
        <div className="filter-panel">
          {/* Action */}
          {availableActions.length > 1 && (
            <div className="filter-section">
              <div className="filter-label">Action</div>
              <div className="filter-chips">
                {availableActions.map(a => (
                  <button
                    key={a}
                    className={`filter-chip${actionFilters.has(a) ? ' selected' : ''}`}
                    onClick={() => toggleAction(a)}
                  >
                    {a}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Owner — Team tab only */}
          {viewTab === 'team' && availableOwners.length > 1 && (
            <div className="filter-section">
              <div className="filter-label">Owner</div>
              <div className="filter-chips">
                {availableOwners.map(o => (
                  <button
                    key={o.id}
                    className={`filter-chip${ownerFilters.has(o.id) ? ' selected' : ''}`}
                    onClick={() => toggleOwner(o.id)}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Time range */}
          <div className="filter-section">
            <div className="filter-label">Time range</div>
            <div className="filter-chips">
              {([['1d', 'Today'], ['7d', '7 days'], ['30d', '30 days'], ['all', 'All time']] as const).map(([value, label]) => (
                <button
                  key={value}
                  className={`filter-chip${timeRange === value ? ' selected' : ''}`}
                  onClick={() => setTimeRange(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Active filter chips */}
      {hasActiveFilters && (
        <div className="active-filters">
          {[...actionFilters].map(a => (
            <span key={a} className="active-chip" onClick={() => toggleAction(a)}>
              {a} <span className="chip-remove">&times;</span>
            </span>
          ))}
          {[...ownerFilters].map(o => {
            const u = userById[o];
            const label = u ? u.name : o;
            return (
              <span key={o} className="active-chip" onClick={() => toggleOwner(o)}>
                {label} <span className="chip-remove">&times;</span>
              </span>
            );
          })}
          {timeRange !== 'all' && (
            <span className="active-chip" onClick={() => setTimeRange('all')}>
              {timeRange === '1d' ? 'Today' : timeRange === '7d' ? '7 days' : '30 days'} <span className="chip-remove">&times;</span>
            </span>
          )}
          <button className="clear-filters" onClick={clearAllFilters}>
            Clear all
          </button>
        </div>
      )}

      {loadError && (
        <div className="card note-stopped" style={{ marginBottom: '0.75rem' }}>
          <span className="msg-error" style={{ fontSize: '0.85rem' }}>
            Couldn&rsquo;t load tickets &mdash; your session may have expired. Try signing out and back in.
          </span>
        </div>
      )}

      {loading && receipts.length === 0 ? (
        // A later load (the Team tab's first fetch): the list's own skeleton, never "No tickets" while loading.
        <TicketListSkeleton />
      ) : filtered.length === 0 && noTicket.length === 0 ? (
        <EmptyState
          icon={'\u2315'}
          title={searching === 'searching' ? SEARCH_TEXTS.searching : receipts.length === 0 ? 'No tickets in the last 30 days' : 'No matching tickets'}
          text={searching === 'searching' ? '' : receipts.length === 0
            ? 'Tickets appear here after an agent uses an authorized tool. Older tickets can be loaded below.'
            : searching === 'capped' ? SEARCH_TEXTS.capped : 'Try adjusting your search or filters.'}
        />
      ) : (
        <>
          <div style={{ fontSize: '0.8rem', color: 'var(--text-tertiary)', marginBottom: '0.75rem' }}>
            {countLine(filtered.length, receipts.length, cursor !== null)}
            {searching === 'searching' && <span data-testid="tickets-searching" role="status"> · {SEARCH_TEXTS.searching}</span>}
            {searching === 'capped' && <span data-testid="tickets-search-capped" role="status"> · {SEARCH_TEXTS.capped}</span>}
          </div>
          {groupTicketsByDay(dayEntries, Date.now()).map(day => (
            <section key={day.key} className={`ticket-day${day.isToday ? ' is-today' : ''}`} data-testid="ticket-day">
              <div className="ticket-day-head">
                <span>{day.label}</span>
                <small>{day.tickets.filter(t => t.receipt).length} ticket{day.tickets.filter(t => t.receipt).length !== 1 ? 's' : ''}</small>
              </div>
              <div className="ob-list">
                {day.tickets.map(entry => {
                  if (!entry.receipt) {
                    return (
                      <div className="ob-list-item" key={`no-ticket-${entry.refusal!.id}`}>
                        <NoTicketRow proposal={entry.refusal!} manifests={manifests} />
                      </div>
                    );
                  }
                  const receipt = entry.receipt;
                  const owner = receipt.userId ? userById[receipt.userId] : undefined;
                  return (
                    <div className="ob-list-item" key={receipt.id}>
                      <ReceiptCard
                        receipt={receipt}
                        manifests={manifests}
                        localAuth={receipt.authorizationId ? localAuths[receipt.authorizationId] : undefined}
                        localUnavailable={localUnavailable}
                        signature={signatures[receipt.id]}
                        grantTitle={receipt.authorizationId ? grantTitles[receipt.authorizationId] : null}
                        ownerLabel={
                          viewTab === 'team' && receipt.userId
                            ? (owner ? `${owner.name} (${owner.email})` : receipt.userId)
                            : null
                        }
                        spUrl={spUrl}
                        formatDate={formatDate}
                        onOpenComplete={() => setOpenReceipt(receipt)}
                        isNew={seenCutoff !== null && isNewTicket(receipt, seenCutoff)}
                        defaultOpen={filtered.length === 1}
                        quiet={!day.isToday}
                      />
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </>
      )}

      {cursor && (
        <div style={{ textAlign: 'center', marginTop: '1rem' }}>
          <button className="btn btn-secondary btn-sm" onClick={loadOlder} disabled={loadingMore}>
            {loadingMore ? 'Loading…' : 'Load older'}
          </button>
        </div>
      )}
      </TicketsGated>
      </LoadGate>

      {openReceipt && (
        <ReceiptCompleteDialog receipt={openReceipt} onClose={() => setOpenReceipt(null)} />
      )}
    </div>
  );
}

/** DEC-98: the list part of the Tickets page waits for the tickets and for the page's other loads (names, catalog). */
function TicketsGated({ loading, children }: { loading: boolean; children: ReactNode }) {
  const settled = useNetworkSettled();
  return <Gated part="tickets" ready={!loading && settled} skeleton={<TicketsSkeleton />}>{children}</Gated>;
}

/** DEC-98: the Tickets page greyed out below its title — the filter tabs with search, the area pills and the list. */
function TicketsSkeleton() {
  return (
    <SkelArea>
      <div className="tickets-toolbar" data-testid="tickets-skeleton">
        <div style={{ display: 'flex', gap: '1rem', alignItems: 'center' }}>
          {[5.5, 5.5, 3].map((w, i) => <SkelLine key={i} w={`${w}rem`} h="1.1rem" style={{ margin: '0.6rem 0' }} />)}
        </div>
        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
          <SkelBlock w="12rem" h="2.25rem" radius="0.5rem" />
          <SkelBlock w="4.5rem" h="2rem" radius="0.5rem" />
        </div>
      </div>
      <div style={{ display: 'flex', gap: '0.5rem', margin: '0.75rem 0 1rem' }}>
        {[3, 5, 5].map((w, i) => <SkelBlock key={i} w={`${w}rem`} h="1.75rem" radius="999px" />)}
      </div>
      <TicketListSkeleton />
    </SkelArea>
  );
}

function TicketListSkeleton() {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }} role="status" aria-busy="true" aria-label="Loading">
      <SkelLine w="5rem" h="0.8rem" />
      <SkelLine w="7rem" h="0.9rem" style={{ marginTop: '0.5rem' }} />
      {[0, 1, 2, 3].map(i => <SkelBlock key={i} h="4.25rem" radius="0.75rem" />)}
    </div>
  );
}
