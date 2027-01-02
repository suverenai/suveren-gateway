/**
 * ApprovalBody — the scrolling middle of a PENDING proposal's approval card
 * (UI spec §17, "Approval card v3"; earlier: AU5). Used by every pending
 * proposal — review-mode and above-cap — so the two cannot drift.
 *
 * It lays out through CSS `order` (the card body is a flex column), in the
 * order of §17.3:
 *   1. type line ("Action · Invoicing · 12 min"), title (manifest sentence)
 *   2. failed check, over-limit block (only when present)
 *   3. notice / "not checked" lines
 *   4. the sealed tile — "Runs exactly as shown" / "You approve this change" / "You sign this"
 *   5. folded rows: Covered by · ✓ N checks passed · Request · History ·
 *      Technical details (mandate: Intent stays open above the rows,
 *      "Proposed through" is a row)
 * The decision buttons belong to the caller (ApprovalCard).
 */
import { proposalSummary } from '../lib/proposal-summary';
import { CardAiText, Headline } from './SummaryLine';
import type { ReactNode } from 'react';
import { hiddenLimitKeys, type ManifestGatingLike } from '../lib/simulation-only-limits';
import { CREATE_MANDATE_TOOL, MANDATE_TILE_OMIT, omitLimitLabels, mandatePreviewParts, mandateTechnicalLine, mandateTargetProfile, modeView } from '../lib/mandate-proposal';
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { approvalHost } from '../host';
import { resolveProposalLinks, type ProposalLink } from '../lib/proposal-links';
import type { IntegrationManifest, Proposal, PreviewResponse, RequestContextResponse, ShownSnapshotPayload } from '../types';
import { hostData } from '../host';
import { ProposalArgs, NotSealedArgs } from './ProposalArgs';
import { PreviewBoxShow, useProposalPreview } from './PreviewBox';
import { RequestContextBox } from './RequestContextBox';
import { useAreaCatalog } from '../lib/area-catalog';
import { areaName, ageLabel, deadlineLabel } from '../lib/core-objects';
import { areaIcon } from '../lib/area';
import { AreaIcon } from './AreaIcon';
import { useMandateUsage, COVERED_UNAVAILABLE } from '../lib/mandate-usage';
import { limitWordsForTool } from '../lib/limit-words';
import { previewBoxView, sealedTileHeading } from '../lib/approval-preview-view';
import { SystemBoxes } from './RenderedCreationView';
import { MandateProposalBody, MandateFold } from './MandateProposalCard';
import { cardFacts } from '../lib/mandate-card-model';
import type { FactSchema } from '../lib/mandate-facts';
import { isTestSetupAction, profileIdentity, shortProfileId } from '../lib/profile-identity';
import { AttachmentsSealedBox } from './AttachmentsSealedBox';
import { AiTextBox } from './AiTextBox';
import { AddedLineBox } from './AddedLineBox';
import { SharedLimitRows } from './SharedLimitRows';
import { extractAttachmentsSealed, attachmentCheckEntries, type LimitCheckLike } from '../lib/attachment-sealed';
import { boundValuesOpen } from '../lib/approval-preview-view';
import { aiTextValue, contextFieldLabel, splitTool, systemDisplayName, toolHeadline, type ToolDisplay } from '../lib/approval-view';
import { useProfile } from '../lib/profile-cache';
import { useMandateBounds } from '../lib/mandate-bounds-cache';
import { useProposalIntent } from '../lib/use-proposal-intent';
import { useProposalContent, missingRecipients } from '../lib/use-proposal-content';
import { limitChecks } from '../lib/receipt-summary';
import { shownExecutionContext, perTransactionFields } from '../lib/verified-context';
import { checkLines } from '../lib/checks-view';
import { ChecksLines } from './ChecksLines';
import { summaryPreviewFrom, setProposalPreview } from '../lib/preview-store';
import { profileDisplayName } from '../lib/profile-display';
import { profileVersion } from '@hap/core/profile-choice';
import { carryBoundsForward, carryContextForward } from '../lib/profile-upgrade';
import { mandatePrefillGate, type CreateMandateProposalArgs } from '../lib/create-mandate-prefill';
import { CHANGE_MANDATE_TOOL, type ChangeArgs } from '../lib/mandate-change-view';
import { MandateChangeBody } from './MandateChangeCard';
import { applyChangeForEdit } from '../lib/mandate-change-edit';
import { hostText } from '../lib/as-host';
import { TELL_ADMIN } from '../lib/tell-admin';

// NEVER truncate: approvers commit to exactly what they can read here, so
// the full content must be visible at once (an email body cut at 200 chars
// was approvable but not reviewable).
function formatArgValue(v: unknown): string {
  if (v == null) return '—';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map((x) => formatArgValue(x)).join(', ');
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

interface Props {
  proposal: Proposal;
  currentUserId: string;
  /** Declared by the acting integration's manifest — see resolveProposalLinks. */
  proposalLinks?: ProposalLink[];
  /** Labels and display kinds for the arguments (lib/approval-view.ts). */
  toolDisplay?: ToolDisplay;
  /** For "From <System>, before it runs" (lib/approval-view.ts systemDisplayName). */
  manifests?: IntegrationManifest[];
  /**
   * PE1 (mockup §4) — told once this card's content has settled, so the
   * CALLER (ActionCard/ApproverProposalCard — they own the decision buttons)
   * can hide Approve/Change needed/Reject on a card this device cannot
   * decrypt. Same pattern as PreviewBox's `onTone`.
   */
  onContentState?: (state: { loading: boolean; readable: boolean }) => void;
  /**
   * AU10 §8.4 — told the exact combined payload this card's AU8/AU10 boxes
   * are CURRENTLY showing (preview + request/history + one read time),
   * every time either box's own data changes; `null` until both have
   * resolved at least once. The caller (ApproverProposalCard/ActionCard)
   * reads this the moment a decision button is clicked and sends it as-is —
   * "the UI sends the same payload it rendered, so no second read can
   * differ" (doc §8.4).
   */
  onShownSnapshot?: (snapshot: ShownSnapshotPayload | null) => void;
  /** The proposed mandate's arguments as opened here (null while not readable): the card gives exactly these (device-key gateway). */
  onMandateArgs?: (args: Record<string, unknown> | null) => void;
  /**
   * Real-gateway e2e (2026-10-15) — the "Cannot read this proposal yet"
   * note used to join raw userIds (`tom-fecb81a6-…@test.local`), which the
   * gateway already has a display name for (member-names.ts) wherever its
   * caller resolved one. Optional, default identity: a caller with no name
   * map (ActionCard today) keeps showing the raw id, unchanged.
   */
  nameOf?: (userId: string) => string;
  /** The covering mandate's own title, when it has one (shown under "Covered by"). */
  mandateTitle?: string;
  /** Over-limit block and approver progress (UI spec §4.2.4) — placed right under a failed check. */
  topExtras?: ReactNode;
}

/** DL6: tool-specific on purpose — this builtin is the gateway's own, so
 *  pre-filling the mandate screen from ITS particular argument shape (profile/
 *  limits/scope/intent/mode/duration_hours) is acceptable even though every
 *  other part of this module stays generic (brief decision 6). */

/** The card's line for the readers who got no key (text round 2027-01-01, neutral Fable check). Exported for its test. */
export function cannotReadLine(names: string[]): string {
  return `${names.join(', ')} cannot read this request. It could not be shared with them when it was made.`;
}

/** The version a mandate opened from this card goes under. A host with a mandate screen but without the choice cannot open it. */
function versionToGive(profileId: string, team: string | null) {
  const d = hostData();
  if (!d.profileToGive) throw new Error('Could not open the mandate screen.');
  return d.profileToGive(profileId, team);
}

export function ApprovalBody({ proposal, currentUserId, proposalLinks, toolDisplay, manifests, onContentState, onShownSnapshot, nameOf, mandateTitle, topExtras, onMandateArgs }: Props) {
  const [expanded, setExpanded] = useState(false);
  const [editingBeforeSigning, setEditingBeforeSigning] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const host = approvalHost();
  const openMandateScreen = host.useOpenMandateScreen();
  const { group, groupId, domain } = host.useSession();

  const profile = useProfile(proposal.profileId);
  // The shown values are computed below, once the content is open (A3-2).
  const mandateBounds = useMandateBounds(proposal.authorizationId);
  const headline = toolHeadline(proposal.tool);
  const { integrationId } = splitTool(proposal.tool);
  const systemName = systemDisplayName(integrationId, manifests);
  const { intent, loading: intentLoading, error: intentError } = useProposalIntent(proposal.authorizationId, currentUserId);

  // PE1 — decrypt this proposal's sealed toolArgs (or pass a legacy row's
  // plain ones through). `content.toolArgs` is null while loading AND when
  // this device has no key wrap for it — the two are told apart by `loading`.
  const content = useProposalContent(proposal, { askForAddedLine: true });
  const readable = content.toolArgs !== null;
  // Security review A3-2: only values verified against the sealed content are shown and checked. Without a card context to
  // verify against (an older gateway, a v0.7 mandate) the server's values are all there is (a stated limit).
  const shownContext: Record<string, string | number> = shownExecutionContext({
    verified: content.executionContext && content.rebuiltContext ? { executionContext: content.executionContext, rebuilt: content.rebuiltContext } : null,
    carried: proposal.executionContext,
    args: content.toolArgs,
    localMapping: toolDisplay?.executionMapping as Record<string, unknown> | undefined,
    boundFields: perTransactionFields(profile),
  });
  const boundsEntries = Object.entries(shownContext);
  // UI spec §15.2 — "attachment from an allowed source" (computed, always
  // true once a card exists at all — see attachmentCheckEntries' doc
  // comment) plus "same file as <label>" (dynamic — comes back only
  // once AttachmentsSealedBox's own live preview fetch resolves, via
  // onChecks below), alongside the ordinary per-call bound checks.
  const [attachmentChecks, setAttachmentChecks] = useState<LimitCheckLike[]>([]);
  const checks = [
    ...limitChecks(shownContext, mandateBounds, profile),
    ...attachmentCheckEntries(content.toolArgs),
    ...attachmentChecks,
  ];
  // Memoized on `content.toolArgs`'s own identity (stable across re-renders
  // until it actually changes) — AttachmentsSealedBox's `onChecks` effect
  // below depends on `attachments`' identity; an unmemoized array here
  // would be a NEW reference every render, including the very re-render
  // `onChecks` itself triggers via `setAttachmentChecks`, which would loop.
  const attachmentsSealed = useMemo(() => extractAttachmentsSealed(content.toolArgs), [content.toolArgs]);
  // UI spec §15.2 — fetches ONE attachment's live preview by its sealed
  // sha256, for THIS proposal (never stored on the proposal itself).
  const fetchAttachmentPreview = useCallback(
    (sha256: string) => hostData().getProposalAttachmentPreview(proposal.id, sha256),
    [proposal.id],
  );
  useEffect(() => {
    onContentState?.({ loading: content.loading, readable });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content.loading, readable]);
  const cannotRead = missingRecipients(proposal);
  const inspectLinks = content.toolArgs ? resolveProposalLinks(proposalLinks, content.toolArgs, toolDisplay?.executionMapping) : [];

  // DL6 — "Edit before signing": opens the mandate screen pre-filled from
  // THIS proposal's own arguments (lib/create-mandate-prefill.ts), exactly
  // the way Copy/Edit prefills it from an existing grant
  // (AuthorizationsPage.handleCopy) — newest profile version, limits/scope
  // carried onto its schema, current active workspace (never the proposal's
  // own `team`). Nothing is created here; AgentReviewPage withdraws THIS
  // proposal only after the person actually signs (sessionStorage
  // `agentReplacesProposal`, read in its handleCommit).
  const handleEditBeforeSigning = async () => {
    if (!groupId) {
      setEditError('No active workspace; cannot open the mandate screen.');
      return;
    }
    setEditingBeforeSigning(true);
    setEditError(null);
    try {
      if (!content.toolArgs) {
        setEditError('This content is not readable on this device yet.');
        return;
      }
      const args = content.toolArgs as CreateMandateProposalArgs;
      const requested = typeof args.profile === 'string' ? args.profile : '';
      const newest = await versionToGive(requested, group?.isPersonal ? null : groupId);
      const newProfile = await hostData().getProfile(newest.id);
      const prefill = mandatePrefillGate(args);
      const bounds = carryBoundsForward(prefill.bounds, newProfile);
      const context = carryContextForward(prefill.context, newProfile);

      openMandateScreen!([
        ['agentAuth', JSON.stringify({
          profileId: newest.id,
          groupId,
          groupName: group?.name ?? null,
          domain,
          isPersonal: !!group?.isPersonal,
        })],
        ['agentGate', JSON.stringify({ ...prefill, bounds, context })],
        ['agentReplacesProposal', proposal.id],
      ]);
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Could not open the mandate screen.');
    } finally {
      setEditingBeforeSigning(false);
    }
  };

  // "Change it myself": the form opens pre-filled with what the AI proposed, computed
  // from the signed mandate; the diff is recomputed on the form's review step.
  const handleChangeMyself = async () => {
    if (!groupId) { setEditError('No active workspace; cannot open the mandate screen.'); return; }
    setEditingBeforeSigning(true);
    setEditError(null);
    try {
      const args = content.toolArgs as ChangeArgs | null;
      if (!args?.mandate_id || !args.change) { setEditError('This content is not readable on this device yet.'); return; }
      const old = (await hostData().getEnrichedAuthorizations()).find((a) => a.authorizationId === args.mandate_id);
      if (!old) { setEditError('The mandate is no longer active.'); return; }
      const newest = await versionToGive(old.profileId, group?.isPersonal ? null : groupId);
      const prefill = applyChangeForEdit(old, args);
      openMandateScreen!([
        ['agentAuth', JSON.stringify({
          profileId: newest.id, groupId, groupName: group?.name ?? null, domain, isPersonal: !!group?.isPersonal,
        })],
        ['agentGate', JSON.stringify(prefill)],
        ['agentEditReplaces', args.mandate_id],
        ['agentReplacesProposal', proposal.id],
        ['agentChangeAiIntent', typeof args.intent === 'string' ? args.intent : ''],
      ]);
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Could not open the mandate screen.');
    } finally {
      setEditingBeforeSigning(false);
    }
  };

  // The bound values — the content the person approves. Shown OPEN as "What
  // will be sent" when there is no working preview (lib/approval-preview-view.ts
  // boundValuesOpen); folded under Details only when a preview already shows the
  // record from the system.
  const [previewTone, setPreviewTone] = useState<string | null>(null);

  // AU10 §8.4 — the raw AU8/AU10 data, as it is CURRENTLY rendered (set via
  // PreviewBox/RequestContextBox's own `onData`), combined into one snapshot
  // the moment both have resolved at least once. `readAt` mirrors the card's
  // single "Context read HH:MM" note (doc §3) — the preview's own `readAt`
  // when it has one, else the moment this box last combined the two (a
  // preview-less tool still has a request-context read worth timestamping).
  const [previewData, setPreviewData] = useState<PreviewResponse | null>(null);
  // One fetch for the card; where the box sits depends on what it shows.
  const previewState = useProposalPreview(proposal.id, systemName, content.toolArgs, setPreviewTone, setPreviewData, readable);
  // The card gives exactly what this body opened and shows (device-key gateway, lib/use-give.ts in the host).
  useEffect(() => {
    if (!onMandateArgs) return;
    onMandateArgs((proposal.tool === CREATE_MANDATE_TOOL || proposal.tool === CHANGE_MANDATE_TOOL) && readable ? (content.toolArgs as Record<string, unknown>) : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onMandateArgs, readable, proposal.id, content.toolArgs]);
  const previewView = previewData ? previewBoxView(previewData, systemName, content.toolArgs ?? undefined) : undefined;
  // A record read from the system that is NOT shown as a change is context,
  // not what runs: it sits after the sealed tile, and the bound values are open.
  const recordOutside = !!previewView?.context;
  const boundOpen = boundValuesOpen(previewTone, previewView);
  // UI spec §4.2.2 — one line per check: limits + attachments, then the
  // manifest checks the gateway evaluated with this card's own reads.
  const lines = checkLines(checks, previewData?.checks);
  // Share this card's read with the row's summary sentence (`{x|ref}`).
  useEffect(() => { setProposalPreview(proposal.id, previewData); }, [proposal.id, previewData]);
  const [requestContextData, setRequestContextData] = useState<RequestContextResponse | null>(null);
  useEffect(() => {
    if (!previewData || !requestContextData) { onShownSnapshot?.(null); return; }
    const readAt = previewData.status === 'ok' ? previewData.readAt : Date.now();
    // `toolArgs`/`sealed` travel too — PreviewBoxBody needs the bound values
    // to reproduce the SAME "What will be created" box later (the ticket
    // view's "What you saw", TicketWhatYouSaw.tsx), not just the preview's
    // own read result.
    onShownSnapshot?.({
      readAt,
      preview: previewData,
      requestContext: requestContextData,
      ...(content.toolArgs ? { toolArgs: content.toolArgs } : {}),
      sealed: content.sealed,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewData, requestContextData, content.toolArgs, content.sealed, onShownSnapshot]);
  // The manifest's declared request link (sourceFromArg) — rendered as
  // "Replying to", not as a raw id (see ProposalArgs).
  const { toolName } = splitTool(proposal.tool);
  const requestRefArg = (manifests?.find(m => m.id === integrationId)?.toolGating?.overrides?.[toolName] as
    { sourceFromArg?: { arg?: string } } | null | undefined)?.sourceFromArg?.arg;
  // What will be sent — the sealed arguments only (UI spec §4.2.3).
  const sentContent = content.toolArgs ? (
    <ProposalArgs args={content.toolArgs} display={toolDisplay} heading="" requestRefArg={requestRefArg} />
  ) : null;
  // Details — the same, plus the values the gateway checks the limits against.
  const boundContent = content.toolArgs ? (
    <>
          <ProposalArgs args={content.toolArgs} display={toolDisplay} heading="" requestRefArg={requestRefArg} />
          {boundsEntries.length > 0 && (
            <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
              {boundsEntries.map(([k, v], i) => {
                const { label, hint } = contextFieldLabel(k, profile);
                return (
                  <span key={k}>
                    {i > 0 && ' · '}
                    <span title={hint}>{label}={formatArgValue(v)}</span>
                  </span>
                );
              })}
            </div>
          )}
        </>
  ) : null;

  const catalog = useAreaCatalog();
  const isMandate = proposal.tool === CREATE_MANDATE_TOOL;
  const mandateArgs = isMandate ? (content.toolArgs as CreateMandateProposalArgs | null) : null;
  // A mandate proposal is about the area it names, not the Delegation it rides on.
  const typeProfile = (isMandate || proposal.tool === CHANGE_MANDATE_TOOL) ? mandateTargetProfile(content.toolArgs, proposal.profileId) : proposal.profileId;
  const typeArea = areaName(typeProfile, catalog);
  // Outside simulation, a limit only test-data tools use is not shown (it stays signed):
  // in a mandate proposal's limits, and in the shared limits of an action.
  const simulation = host.useSimulationMode();
  // The version sealed into the proposal: its fields and its longest duration are the ones shown.
  const sealedVersion = typeof mandateArgs?.profile_id === 'string' ? mandateArgs.profile_id : undefined;
  const targetProfile = useProfile(isMandate ? sealedVersion ?? typeProfile : undefined);
  const hiddenTarget = hiddenLimitKeys(targetProfile, manifests as ManifestGatingLike[] | undefined, simulation);
  const hiddenTargetLabels = new Set([...hiddenTarget].map((k) => (targetProfile?.boundsSchema?.fields as Record<string, { displayName?: string }> | undefined)?.[k]?.displayName ?? k));
  const shownPreview = isMandate ? { ...previewState, resp: omitLimitLabels(previewState.resp, hiddenTargetLabels) } : previewState;
  const hiddenOwn = hiddenLimitKeys(profile, manifests as ManifestGatingLike[] | undefined, simulation);
  const shownBounds = mandateBounds ? Object.fromEntries(Object.entries(mandateBounds).filter(([k]) => !hiddenOwn.has(k))) : mandateBounds;
  // A mandate proposal is test setup when the profile it creates a mandate for is (§17.3).
  const testSetup = isMandate
    ? profileIdentity(mandateTargetProfile(mandateArgs, proposal.profileId)).testSetup
    : (profileIdentity(proposal.profileId).testSetup || isTestSetupAction(proposal.tool));
  const title = proposalSummary(proposal, content.toolArgs, { manifests, catalog, preview: summaryPreviewFrom(previewData ?? undefined, content.toolArgs) });
  // §12.2 — "Decide by …" only inside the last 24 hours.
  const due = deadlineLabel(proposal.expiresAt, Date.now());
  const parts = mandatePreviewParts(previewData && previewData.status === 'ok' && 'body' in previewData ? previewData.body.structured : undefined);
  const aiIntent = typeof mandateArgs?.intent === 'string' && mandateArgs.intent.trim() ? mandateArgs.intent : (isMandate ? parts.intent ?? null : null);
  const mode = isMandate ? modeView(mandateArgs?.mode ?? parts.mode) : null;
  // The mandate card shows the AI's intent open above the rows, so it leaves the tile.
  const sentArgs = isMandate && content.toolArgs
    ? Object.fromEntries(Object.entries(content.toolArgs).filter(([k]) => k !== 'intent' && k !== 'mode'))
    : content.toolArgs;
  const sentFor = sentArgs ? (
    <ProposalArgs args={sentArgs} display={toolDisplay} heading="" requestRefArg={requestRefArg} />
  ) : null;
  const coveredName = mandateTitle || profile?.name || profileDisplayName(proposal.profileId);
  const usage = useMandateUsage(proposal.authorizationId, mandateBounds, profile);
  const usageOne = usage.state === 'ok' ? usage.lines.map((l) => `${l.text} ${l.label}`).join(' · ') : usage.state === 'none' ? 'none yet today' : '';
  // The display-only reads (VIES and the like) sit outside the sealed tile.
  const systemView = previewData ? previewBoxView(previewData, systemName, content.toolArgs ?? undefined).creation : undefined;
  const sourceNote = previewData ? previewBoxView(previewData, systemName, content.toolArgs ?? undefined).note : undefined;
  // Restored from the pre-v3 card: an irreversible tool is said so, and a local image preview is shown.
  const lowerTool = proposal.tool.toLowerCase();
  const destructive = ['delete', 'refund', 'cancel', 'revoke'].some((w) => lowerTool.includes(w));
  const sealedHeading = sealedTileHeading(previewView, isMandate);
  // The facts the person signs, as every device shows them (lib/mandate-card-model.ts): the same rows, summary line and "Valid" text.
  const grantedSeconds = typeof mandateArgs?.duration_hours === 'number' ? Math.round(mandateArgs.duration_hours * 3600) : (targetProfile?.ttl?.default ?? null);
  const facts = isMandate && readable && mandateArgs ? cardFacts({
    limits: plainRecord(mandateArgs.limits),
    scope: plainRecord(mandateArgs.scope),
    durationSeconds: grantedSeconds,
    boundsSchema: targetProfile?.boundsSchema as FactSchema | undefined,
    scopeSchema: targetProfile?.scopeSchema as FactSchema | undefined,
    hidden: hiddenTarget,
    manifests: manifests as import('../lib/attachment-sources').SourceManifestLike[] | undefined,
    nowMs: Date.now(),
  }) : { limits: [], scope: [], valid: '', summary: '' };
  const technicalOne = isMandate ? mandateTechnicalLine(parts) : `${headline} · ${shortProfileId(proposal.profileId)}${proposal.profileId.includes('@') ? `@${proposal.profileId.split('@')[1]}` : ''}`;

  if (proposal.tool === CHANGE_MANDATE_TOOL) {
    // The host's lines above the card (a failed check on the phone, how this one is given) show on a change as on every other card.
    const extras = topExtras ? <div className="av3-extras" style={{ order: 3 }}>{topExtras}</div> : null;
    if (content.loading || !readable || !content.toolArgs) {
      return <>{extras}<div className="av3-note" style={{ order: 5 }} data-testid="proposal-decrypting">{content.loading ? 'Decrypting…' : 'This content is not readable on this device yet.'}</div></>;
    }
    return (
      <>
        {extras}
        <MandateChangeBody
          proposalId={proposal.id}
          args={content.toolArgs as ChangeArgs}
          areaTitle={typeArea}
          headline={title.headline}
          ownTitle={title.title}
          onChangeMyself={openMandateScreen ? () => void handleChangeMyself() : undefined}
          editBusy={editingBeforeSigning}
          editError={editError}
        />
      </>
    );
  }

  return (
    <>
      {!isMandate && (
        <>
      {/* UI spec §17.2 — the type line: a small, quiet line above the title. */}
      <div className="av3-type" style={{ order: 0 }} data-testid="approval-type">
        <b>Action</b>
        <span className="av3-area"><AreaIcon icon={areaIcon(typeProfile)} />{typeArea}</span>
        <span>{ageLabel(proposal.createdAt * 1000, Date.now())}</span>
        {testSetup && <span className="sim-mark">Test setup</span>}
      </div>
      {/* §4.2.1 — one sentence from the manifest's summary template, holding only the action: amounts, addresses, ids,
          names the gateway read. What the AI wrote stands on its own line below, labelled (lib/approval-summary.ts). */}
      <h2 className="av3-title" style={{ order: 1 }} data-testid="approval-summary"><Headline summary={title} /></h2>
      {title.aiText && <CardAiText text={title.aiText} />}
        </>
      )}
      {isMandate && (
        <MandateProposalBody
          model={{
            area: typeArea,
            ...(sealedVersion ? { areaVersion: profileVersion(sealedVersion) } : {}),
            areaIcon: <AreaIcon icon={areaIcon(typeProfile)} />,
            age: ageLabel(proposal.createdAt * 1000, Date.now()),
            testSetup,
            mode: typeof mandateArgs?.mode === 'string' ? mandateArgs.mode : parts.mode ?? null,
            headline: title.headline,
            aiTitle: title.aiText,
            name: typeof mandateArgs?.title === 'string' && mandateArgs.title.trim() ? mandateArgs.title.trim() : null,
            summary: facts.summary,
            intent: aiIntent,
            valid: facts.valid,
            limits: facts.limits,
            scope: facts.scope,
            workspace: parts.workspace,
            technical: { one: technicalOne, proposal: parts.proposal, version: parts.profileVersion },
          }}
          slots={{
            afterIntent: readable && openMandateScreen ? (
              <div className="av3-edit">
                <button type="button" className="av3-link" data-testid="edit-before-signing" onClick={handleEditBeforeSigning} disabled={editingBeforeSigning}>
                  {editingBeforeSigning ? 'Opening…' : 'Edit before signing'}
                </button>
                {editError && <p className="msg-error">{editError}</p>}
              </div>
            ) : null,
            foldsBefore: (
              <MandateFold heading="Proposed through" one={`Setup${parts.checks[0] ? ` · ${parts.checks[0]}` : ''}`} order={10} testid="proposed-through">
                <p>Proposed by the AI through your <strong>Setup</strong> mandate.</p>
                {parts.checks.length > 0 && (
                  <ul className="av3-plain" data-testid="mandate-checks">{parts.checks.map((c) => <li key={c}>{c}</li>)}</ul>
                )}
                <MandateIntent intent={intent} loading={intentLoading} error={intentError} expanded={expanded} onToggle={() => setExpanded(!expanded)} />
              </MandateFold>
            ),
            requestAndHistory: readable ? <RequestContextBox proposalId={proposal.id} layout="folds" onData={setRequestContextData} /> : null,
            legendNote: content.sealed ? <span>{hostText('Decrypted on this device — suveren.ai stores only an unreadable copy and its fingerprint.')}</span> : undefined,
            noTechnical: !readable,
          }}
        />
      )}
      {due && <p className="av3-quiet av3-due" style={{ order: 1 }} data-testid="approval-deadline">{due}</p>}
      {/* §4.2.2 — a failed check is the one red line, right under the title. */}
      <ChecksLines lines={lines} placement="top" />
      {topExtras && <div className="av3-extras" style={{ order: 3 }}>{topExtras}</div>}
      {/* Notice / not-checked lines stay open; passed checks are one folded row. */}
      <ChecksLines lines={lines} placement="body" />

      {destructive && (
        <div className="av3-attention" style={{ order: 4 }} data-testid="irreversible-note">
          <div className="check-line check-notice">
            <svg className="i" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" /><path d="M8 7.5v3.5M8 5h0" /></svg>
            <span><strong>Irreversible action</strong></span>
          </div>
        </div>
      )}

      {/* PE1 mockup §4 — a device added after the proposal was made has no
          key wrap for it: no sealed values (nothing TO show), and no decision
          buttons either, via onContentState above. */}
      {content.sealed && content.undecryptable && (
        <div className="av3-note" style={{ order: 5 }} data-testid="proposal-undecryptable">
          <strong>Encrypted for another device.</strong>
          <p>
            This device was added after the proposal was made, and no device of yours has shared it yet.
            It is shared automatically once a device that can read it comes online — or open it there.
          </p>
        </div>
      )}
      {content.mismatch && (
        <div className="av3-note" style={{ order: 5 }} role="alert" data-testid="proposal-content-mismatch">
          <strong>The content does not match.</strong>
          <p>{hostText('What the server shows for this request is not what was sealed for you. Nothing can be approved here.' + TELL_ADMIN)}</p>
        </div>
      )}
      {content.sealed && content.loading && (
        <div className="av3-note" style={{ order: 5 }} data-testid="proposal-decrypting">Decrypting…</div>
      )}

      {/* The sealed tile (§17.2): what the person approves, complete, never
          truncated (Tier A2). The preview's heading and "sealed" tag stay in
          the markup for readers and tests; the tile's own heading says it. */}
      {!isMandate && (
      <section className="av3-sealed" style={{ order: 6 }} data-testid="sealed-values" aria-labelledby={`sealed-h-${proposal.id}`}>
        <h3 id={`sealed-h-${proposal.id}`} className="av3-sealed-h">
          <svg className="i" viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="1.5" /><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" /></svg>
          {sealedHeading}
        </h3>
        {/* §17.3 (6) — a mandate proposal: everything signed in this one tile.
            The AI's intent first (amber — it becomes the person's words on
            signing), then Commitment as a row like Valid. */}
        {isMandate && aiIntent && (
          <div className="av3-intent" data-testid="mandate-intent-ai">
            <div className="av3-intent-l">Intent — written by the AI, becomes your words when you sign</div>
            <p>{aiIntent}</p>
          </div>
        )}
        {readable && isMandate && openMandateScreen && (
          <div className="av3-edit">
            <button
              type="button"
              className="av3-link"
              data-testid="edit-before-signing"
              onClick={handleEditBeforeSigning}
              disabled={editingBeforeSigning}
            >
              {editingBeforeSigning ? 'Opening…' : 'Edit before signing'}
            </button>
            {editError && <p className="msg-error">{editError}</p>}
          </div>
        )}
        {mode && (
          <dl className="av3-mandate-rows" data-testid="mandate-mode">
            <dt>{mode.label}</dt><dd>{mode.title}</dd>
          </dl>
        )}
        {boundOpen && readable && (
          <div className="preview-box preview-box-ok" data-testid="bound-values-open">
            <h4>What will be sent <span className="src-tag src-tag-sealed">sealed</span></h4>
            {sentFor}
          </div>
        )}
        {/* UI spec §2.1/§15.2/§15.3 — the AI-authored-text argument (manifest
            `display.aiText`) in amber, apart from the sealed recipients/subject.
            Still sealed (content binding hashes it like every bound field). */}
        {readable && content.toolArgs && aiTextValue(content.toolArgs, toolDisplay) !== undefined && (
          <AiTextBox text={aiTextValue(content.toolArgs, toolDisplay)!} />
        )}
        {/* Security plan A5 — the line the gateway adds at the end of the message, under the text. Same box on the gateway page and the phone. */}
        {readable && content.addedLine && <AddedLineBox line={content.addedLine} />}
        {/* UI spec §15.2 — a sealed block per attachment/inserted value. */}
        {readable && (
          <AttachmentsSealedBox
            attachments={attachmentsSealed.attachments}
            inserts={attachmentsSealed.inserts}
            manifests={manifests}
            fetchPreview={fetchAttachmentPreview}
            onChecks={setAttachmentChecks}
          />
        )}
        {readable && !recordOutside && (
          <PreviewBoxShow
            state={shownPreview}
            systemName={systemName}
            toolArgs={content.toolArgs}
            sealed={content.sealed}
            systemBoxes={false}
            omitKeys={isMandate ? MANDATE_TILE_OMIT : undefined}
            hideNote
          />
        )}
        {isMandate && (parts.workspace || parts.title) && (
          <dl className="av3-mandate-rows" data-testid="mandate-applies-to">
            {parts.workspace && <><dt>Applies to</dt><dd>{parts.workspace}</dd></>}
            {parts.title && <><dt>Title</dt><dd>{parts.title}</dd></>}
          </dl>
        )}
      </section>
      )}
      {readable && content.toolArgs && (
        <div style={{ order: 6 }}><NotSealedArgs args={content.toolArgs} display={toolDisplay} /></div>
      )}
      {/* The record as the system holds it — read by the gateway, not what runs. */}
      {readable && recordOutside && (
        <div style={{ order: 6 }} data-testid="record-from-system">
          <PreviewBoxShow
              state={shownPreview}
              systemName={systemName}
              toolArgs={content.toolArgs}
              sealed={content.sealed}
              systemBoxes={false}
              omitKeys={isMandate ? MANDATE_TILE_OMIT : undefined}
              hideNote
            />
        </div>
      )}
      {systemView && systemView.systemBoxes.length > 0 && (
        <div style={{ order: 7 }}><SystemBoxes view={systemView} /></div>
      )}
      {/* G4 — some readers got no key when this was submitted. The card has their DIDs, not the gateway's codes (an alarm, an
          outage, no device yet), so the line claims no cause; and nothing shares it with them later (a re-wrap is only ever for a
          person's own devices, proposal-rewrap.ts), so it promises nothing (corrected after the independent review, 2027-01-01). */}
      {cannotRead.length > 0 && (
        <p className="av3-quiet" style={{ order: 7 }} data-testid="proposal-cannot-read">
          {cannotReadLine(cannotRead.map(id => nameOf?.(id) ?? id))}
        </p>
      )}

      {/* The shared limits that govern this action, with the figures the system read. */}
      {!isMandate && (
        <SharedLimitRows
          authorizationId={proposal.authorizationId}
          bounds={shownBounds}
          profile={profile}
          actionType={typeof shownContext.action_type === 'string' ? shownContext.action_type : undefined}
          words={limitWordsForTool(manifests, proposal.tool)}
          style={{ order: 8 }}
        />
      )}

      {/* ── Folded rows (§17.3): one line each, chevron, no lines between ── */}
      {!isMandate && (
        <details className="av3-fold" style={{ order: 10 }} data-testid="covered-by">
          <summary>
            <span className="h">Covered by</span>
            <span className="one">{coveredName}{usageOne ? ` · ${usageOne}` : ''}</span>
            <Chev />
          </summary>
          <div className="av3-fold-body">
            <p><host.Link to="/mandates" className="av3-link-strong">{coveredName} ›</host.Link></p>
            {usage.state === 'ok' && (
              <dl className="av3-usage">
                {usage.lines.map((l) => (<Fragment key={l.label}><dt>{l.label}</dt><dd>{l.text}</dd></Fragment>))}
              </dl>
            )}
            {usage.state === 'none' && <p className="av3-quiet">No ticket under this mandate yet today.</p>}
            {usage.state === 'unavailable' && <p className="av3-quiet">{COVERED_UNAVAILABLE}</p>}
            <MandateIntent intent={intent} loading={intentLoading} error={intentError} expanded={expanded} onToggle={() => setExpanded(!expanded)} />
          </div>
        </details>
      )}

      {/* Request + History (AU10) as two folded rows. */}
      {readable && !isMandate && <RequestContextBox proposalId={proposal.id} layout="folds" onData={setRequestContextData} />}

      {/* Inspection links — judging the action needs something to look at,
          not just an identifier. Open, above the folded rows. */}
      {readable && inspectLinks.length > 0 && (
        <div className="av3-links" style={{ order: 9 }}>
          {inspectLinks.map(l => (
            <a
              key={l.label}
              href={l.href}
              target="_blank"
              rel="noopener noreferrer"
              className="av3-link-btn"
              title={l.description ?? l.href}
            >
              {l.label} &#8599;
            </a>
          ))}
        </div>
      )}

      {readable && !isMandate && (
        <details className="av3-fold" style={{ order: 15 }} data-testid="technical-details">
          <summary>
            <span className="h">Technical details</span>
            <span className="one">{technicalOne}</span>
            <Chev />
          </summary>
          <div className="av3-fold-body proposal-args-fold">
            {/* Everything that is bound: the call's arguments (unless they are
                already open in the tile) and the execution-context fields the
                Gatekeeper checked — one fold, nothing hidden behind another. */}
            {isMandate && (parts.proposal || parts.profileVersion) && (
              <dl className="av3-usage">
                {parts.proposal && <><dt>Proposal</dt><dd>{parts.proposal}</dd></>}
                {parts.profileVersion && <><dt>Version</dt><dd>{parts.profileVersion}</dd></>}
              </dl>
            )}
            {isMandate ? null : boundOpen
              ? boundsEntries.length > 0 && (
                <div className="av3-bound">
                  {boundsEntries.map(([k, v], i) => {
                    const { label, hint } = contextFieldLabel(k, profile);
                    return (<span key={k}>{i > 0 && ' · '}<span title={hint}>{label}={formatArgValue(v)}</span></span>);
                  })}
                </div>
              )
              : boundContent}
            {sourceNote && <p className="av3-quiet" data-testid="preview-source-note">{sourceNote}</p>}
            {/* UI spec §4.2.11: the legend lives here, not on the card. */}
            <p className="creation-legend" data-testid="au10-legend">
              <span><i className="creation-legend-dot creation-legend-dot-sealed" />sealed — approved and executed exactly so</span>
              <span><i className="creation-legend-dot creation-legend-dot-system" />from the system — read by the gateway, not by the AI</span>
              <span><i className="creation-legend-dot au10-dot-ai" />the AI's own claim or text — not checked</span>
              {content.sealed && <span>{hostText('Decrypted on this device — suveren.ai stores only an unreadable copy and its fingerprint.')}</span>}
            </p>
          </div>
        </details>
      )}
    </>
  );
}

function Chev() {
  return <svg className="i chev" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3 5 5-5 5" /></svg>;
}

/** The covering mandate's own intent (the person's signed words), two lines, expandable. */
function MandateIntent({ intent, loading, error, expanded, onToggle }: {
  intent: string | null; loading: boolean; error: string | null; expanded: boolean; onToggle: () => void;
}) {
  return (
    <div className="av3-mintent">
      <div className="av3-quiet">Intent</div>
      {error ? (
        <p className="msg-error">{error}</p>
      ) : intent !== null ? (
        <>
          <p className={`intent-text${expanded ? '' : ' intent-clamped'}`}>{intent}</p>
          <button type="button" className="av3-link" onClick={onToggle}>{expanded ? 'Show less' : 'Show full intent'}</button>
        </>
      ) : loading ? (
        <p className="av3-quiet">Loading intent…</p>
      ) : (
        <p className="av3-quiet">No intent available for this mandate.</p>
      )}
    </div>
  );
}

/** The object's own string/number/array entries, or {} (a proposal's limits and scope as the AI sent them). */
function plainRecord(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, x]) => typeof x === 'string' || typeof x === 'number' || Array.isArray(x)));
}
