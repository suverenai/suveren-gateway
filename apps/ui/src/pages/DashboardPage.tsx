import { useState, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { spClient, type PendingItem, type Proposal, type AgentContact } from '../lib/sp-client';
import { FirstRunCard } from '../components/FirstRunCard';
import { useVisiblePolling } from '@suveren/approval-card/hooks/useVisiblePolling';
import { useMcpEndpoint } from '../hooks/useMcpEndpoint';
import { useSSEEvent } from '../contexts/EventSourceContext';
import { useSimulationPolicy } from '../hooks/useSimulationPolicy';
import { useManaged } from '../hooks/useManaged';
import { isPendingProposal } from '../lib/pending';
import { useIntegrationStatus } from '../contexts/IntegrationStatusContext';
import { Skeleton } from '../components/Skeleton';
import { LoadGate, Gated, SkelLine, SkelBlock, SkelArea } from '@suveren/approval-card/components/LoadGate';
import { RecentBlocks } from '../components/RecentBlocks';
import { CoreColumns } from '../components/CoreColumns';
import { ReportLine } from '../components/ReportLine';
import { SkippedCommitmentsCard } from '../components/SkippedCommitmentsCard';
import { hostHeldReason, isHeldShown } from '../components/device/HeldBackHost';
import { bucketAuths } from '../lib/auth-status';
import { buildIntegrationAttentionItems, buildPausedSummaries } from '../lib/integration-attention';
import { deriveFirstRunCard, pausedSummariesToShow } from '../lib/first-run-card';

const EXPIRY_WARN_SECONDS = 30 * 60; // 30 minutes

function shortProfile(id: string): string {
  return id.replace(/@.*$/, '').split('/').pop() ?? id;
}

export function DashboardPage() {
  const { domain } = useAuth();
  const [auths, setAuths] = useState<PendingItem[]>([]);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  // Phase 6: above-cap proposals routed to me as approver. Separate from the
  // domain-scoped legacy proposals because the approver inbox is keyed by
  // userId, not domain.
  const [approverProposals, setApproverProposals] = useState<Proposal[]>([]);
  const [aiConfigured, setAiConfigured] = useState(true);
  // Per-section readiness. We used to gate the whole page on a single
  // "loadedOnce || integrationsLoading" flag, which meant a slow SP call
  // (cold Vercel lambda) held the spinner for seconds even though the
  // local integration data was ready in ~100ms. Each card now reveals
  // itself as soon as its own source resolves.
  const [authsReady, setAuthsReady] = useState(false);
  // Mandates this gateway holds back are not in force, whatever the Authority Server lists (the same source as the Mandates page).
  const [heldIds, setHeldIds] = useState<ReadonlySet<string>>(new Set());
  const [archivedIds, setArchivedIds] = useState<string[]>([]);
  const [proposalsReady, setProposalsReady] = useState(false);
  const [aiReady, setAiReady] = useState(false);
  const [contact, setContact] = useState<AgentContact | null>(null);
  const [contactReady, setContactReady] = useState(false);
  const { entries: integrationEntries, activeSessions, loading: integrationsLoading } = useIntegrationStatus();
  const mcpEndpoint = useMcpEndpoint();
  const integrationsReady = !integrationsLoading;
  // null until /health answers — the dashboard waits for it (allReady), so a
  // simulation-mode user never sees the live-mode guide flash first.
  const { simulation } = useSimulationPolicy();
  const simulationOn = simulation === true;
  const managed = useManaged();

  const refresh = useCallback(() => {
    // Fire-and-forget in parallel. Each call flips only its own ready flag,
    // so a slow SP response doesn't delay the cards that finished fast.
    spClient.getMyAttestations()
      .then(v => { setAuths(v); setAuthsReady(true); })
      .catch(() => setAuthsReady(true));
    void spClient.getHeldBack().then(h => { if (h) setHeldIds(new Set(h.filter(x => isHeldShown(hostHeldReason(x))).map(x => x.authorizationId))); });
    spClient.getArchivedMandates()
      .then(setArchivedIds)
      .catch(() => setArchivedIds([]));
    spClient.getMyProposals(domain)
      .then(v => { setProposals(v); setProposalsReady(true); })
      .catch(() => setProposalsReady(true));
    // Phase 6: fetch approver inbox alongside the legacy domain proposals.
    // Failure is non-fatal — older SP deployments without the endpoint
    // simply leave this empty.
    spClient.getProposalsForApprover()
      .then(v => setApproverProposals(v))
      .catch(() => setApproverProposals([]));
    spClient.getCredential('ai-config')
      .then(s => { setAiConfigured(s.configured); setAiReady(true); })
      .catch(() => setAiReady(true));
    // Drives the first-run card's "Connect your AI" step — null means no AI
    // has ever completed an MCP handshake with this gateway (not "none is
    // connected right now", which would forget a closed Claude Desktop).
    spClient.getAgentContact()
      .then(v => { setContact(v.contact); setContactReady(true); })
      .catch(() => setContactReady(true));
  }, [domain]);

  // SSE-driven refresh: fire on attestation, proposal, or team-membership changes.
  useSSEEvent('attestation-changed', refresh);
  useSSEEvent('proposal-added', refresh);
  useSSEEvent('proposal-resolved', refresh);
  useSSEEvent('proposal-approved', refresh);
  useSSEEvent('proposal-rejected', refresh);
  useSSEEvent('execution-failed', refresh);
  // Fallback full-sync every 5min in case of missed events (reconnect race, etc.).
  useVisiblePolling(refresh, 300_000, domain);

  const allReady = authsReady && proposalsReady && aiReady && integrationsReady && contactReady && simulation !== null;

  // Bucket through the shared helper so this surface, the Sidebar badge,
  // and the Authorizations page never disagree on what counts as
  // active / expired / revoked. See lib/auth-status.ts.
  const buckets = bucketAuths(auths, { archivedSet: new Set(archivedIds) });
  const active = buckets.active;
  const expired = buckets.expired;
  // First-run card inputs — see lib/first-run-card.ts. "Delegation" here
  // means an ACTIVE mandate for that profile, not merely having once had one.
  const hasDelegationMandate = active.some(a => shortProfile(a.profile_id) === 'delegation');
  const otherMandateCount = active.filter(a => shortProfile(a.profile_id) !== 'delegation').length;
  // getMyProposals returns the whole history for the domain (pending AND
  // decided), which is exactly "has a proposal ever arrived" — see
  // lib/pending.ts's isPendingProposal for the narrower "still waiting" filter
  // used elsewhere on this page.
  const delegationProposalCount = proposals.filter(p => shortProfile(p.profileId) === 'delegation').length;
  const firstRun = deriveFirstRunCard({
    hasContact: contact !== null,
    hasDelegationMandate,
    otherMandateCount,
    delegationProposalCount,
    managed,
    simulationOn,
  });
  // The first-run card leads every new person, in simulation and in production:
  // the Setup mandate exists in both, and the person's AI sets up the rest.
  const showFirstRun = firstRun.visible;
  const soonExpiring = active.filter(a => a.remaining_seconds !== null && a.remaining_seconds <= EXPIRY_WARN_SECONDS);
  const pendingProposals = proposals.filter(isPendingProposal);
  const runningIntegrations = integrationEntries.filter(e => e.state === 'running');
  const startingIntegrations = integrationEntries.filter(e => e.state === 'starting');
  // Paused (simulation-blocked) integrations are deliberately excluded here —
  // see buildIntegrationAttentionItems. They get one calm summary line
  // instead (pausedSummary, below), not an attention row each.
  const pausedSummaries = buildPausedSummaries(integrationEntries);
  // UI spec §12.4: approvals waiting for me — my domain's and those routed to
  // me as approver — once each.
  const waiting = [...pendingProposals, ...approverProposals.filter(a => !pendingProposals.some(p => p.id === a.id))];

  // Attention items
  const attentionItems: { label: string; detail: string; to: string; color: string }[] = [];

  for (const a of soonExpiring) {
    const mins = Math.ceil((a.remaining_seconds ?? 0) / 60);
    attentionItems.push({
      label: 'Expiring soon',
      detail: `${a.title ?? shortProfile(a.profile_id)} — ${mins} min remaining`,
      to: '/mandates',
      color: 'var(--text-primary)',
    });
  }

  for (const a of expired) {
    attentionItems.push({
      label: 'Expired',
      detail: a.title ?? shortProfile(a.profile_id),
      to: '/mandates',
      color: 'var(--text-primary)',
    });
  }


  attentionItems.push(...buildIntegrationAttentionItems(integrationEntries, simulationOn));
  for (const e of startingIntegrations) {
    attentionItems.push({
      label: 'Integration starting',
      detail: `${e.manifest.name} is coming up…`,
      to: '/integrations',
      color: 'var(--text-primary)',
    });
  }
  // A running subprocess with a dead OAuth token (e.g. an expired LinkedIn
  // access token): the process is fine, but nothing it does will work until
  // the human reconnects. Not covered by attentionIntegrations (those are
  // process-down); surface it as its own row. Skip already-down ones to
  // avoid a duplicate row.
  for (const e of integrationEntries) {
    if (e.authStatus === 'failed' && e.state !== 'not-running' && e.state !== 'error' && e.state !== 'paused') {
      attentionItems.push({
        label: 'Reconnect needed',
        detail: `${e.manifest.name}: authorization expired — reconnect to restore access`,
        to: '/integrations',
        color: 'var(--text-primary)',
      });
    }
  }

  if (!aiConfigured) {
    attentionItems.push({
      label: 'AI Assistant',
      detail: 'Optional — not set up yet. Helps you write mandates and the brief.',
      to: '/settings#ai-assistant',
      color: 'var(--text-tertiary)',
    });
  }

  return (
    <div className="dash-page">
      <div className="page-header">
        <h1 className="page-title">Dashboard</h1>
      </div>

      {/* DEC-98: the whole dashboard appears in one go once its sources are in (allReady); until then its own layout,
          greyed out. The real content is mounted (and loading) underneath, only not displayed. */}
      <LoadGate parts={['dashboard']}>
      <Gated part="dashboard" ready={allReady} skeleton={<DashboardSkeleton />}>

      {/* First-run card takes over from the generic setup guide while there is
          no mandate besides (maybe) Delegation — see lib/first-run-card.ts.
          Both wait for allReady: rendering before auths, ai config,
          integrations, and agent contact have resolved caused a flicker (the
          guide's default evaluation made it visible for a frame, then the
          real data flipped every step to "done" and it vanished). Waiting for
          allReady means it either appears once with the correct progress, or
          never appears at all for a fully-set-up user. */}
      {allReady && mcpEndpoint && showFirstRun && (
        <FirstRunCard
          contact={contact}
          hasDelegationMandate={hasDelegationMandate}
          otherMandateCount={otherMandateCount}
          delegationProposalCount={delegationProposalCount}
          managed={managed}
          simulationOn={simulationOn}
          mcpEndpoint={mcpEndpoint}
        />
      )}

      {/* Stats + "Needs your attention" stay hidden while the first-run card
          shows — an all-zero grid and an empty "All clear" ahead of the
          card's one action would just be noise before anything exists yet. */}
      {!showFirstRun && <>
      {/* UI spec §12.4 — the three core-object columns */}
      <CoreColumns auths={auths} inForce={active.filter(a => !heldIds.has(a.authorization_id)).map(a => a.authorization_id)} waiting={waiting} waitingReady={proposalsReady} />
      {/* A new report waits to be read — one line, gone once it is opened. */}
      <ReportLine />

      </>}

      {/* Connectors the gateway holds back — one calm line per reason, not an attention row each.
          Simulation mode on: real systems are paused. Production: connectors set to simulation are paused. */}
      {pausedSummariesToShow(pausedSummaries, showFirstRun).map((p) => (
        <div className="sim-paused-summary" role="status" key={p.reason} data-testid={`paused-summary-${p.reason}`}>
          <span className="sim-paused-summary-icon" aria-hidden="true">&#9208;</span>
          {p.reason === 'simulation' ? (
            <span>
              <b>
                {p.count} real system{p.count === 1 ? '' : 's'}{' '}
                {p.count === 1 ? 'is' : 'are'} paused
              </b>{' '}
              while simulation mode is on — {p.namesText}.
            </span>
          ) : (
            <span>
              <b>
                {p.count} connector{p.count === 1 ? ' is' : 's are'} paused in production
              </b>{' '}
              — {p.namesText}. Set {p.count === 1 ? 'it' : 'them'} to a real system on Connectors, or disable {p.count === 1 ? 'it' : 'them'}.
            </span>
          )}
        </div>
      ))}

      {/* Approved commitments this gateway won't execute (submitted elsewhere) */}
      <SkippedCommitmentsCard />

      {/* New blocks — the closed BLOCKED rows of the Blocked page (§18.5) */}
      <RecentBlocks />

      {/* Setup problems — shown only when there are any; at the bottom, one
          plain card, no dots or lines (UI spec §18.5). */}
      {!showFirstRun && attentionItems.length > 0 && (
      <section className="dash-sec" aria-label="Setup — needs attention">
        <div className="core-col-h">
          <h2>Setup — needs attention</h2>
          <span className="pill-count">{attentionItems.length}</span>
        </div>
        <div className="ob-card dash-att">
          {attentionItems.map((item, i) => (
            <Link key={i} to={item.to} className="dash-att-row">
              <b>{item.label}</b>
              <span>{item.detail}</span>
              <i aria-hidden="true">{'\u203A'}</i>
            </Link>
          ))}
        </div>
      </section>
      )}
      </Gated>
      </LoadGate>
    </div>
  );
}

/** DEC-98: the dashboard's three core columns, greyed out — the same grid and row heights as the real ones. */
export function DashboardSkeleton() {
  return (
    <SkelArea>
      <div className="core-cols dash-cols" data-testid="dash-skeleton">
        {[0, 1, 2].map(i => (
          <section key={i}>
            <div className="core-col-h"><SkelLine w="45%" h="1.1rem" /></div>
            <div className="dash-rows">
              <SkelBlock h="4.25rem" radius="0.75rem" />
              <SkelBlock h="4.25rem" radius="0.75rem" />
            </div>
          </section>
        ))}
      </div>
    </SkelArea>
  );
}
