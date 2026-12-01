import { Fragment, useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react';
import { LoadGate, Gated, SkelLine, SkelBlock, SkelArea } from '@suveren/approval-card/components/LoadGate';
import { replacedLine } from '../lib/replaced-mandate';
import { spClient, type PendingItem, type GateContentEntry, type ProfileConfig, type ProfileSummary, type IntegrationManifest } from '../lib/sp-client';
import { profileIdentity, shortProfileId } from '@suveren/approval-card/lib/profile-identity';
import { resolveAreaName, areaIcon, type AreaIconName } from '@suveren/approval-card/lib/area';
import { AreaIcon } from '@suveren/approval-card/components/AreaIcon';
import { AreaFilterPills, type AreaFilterOption } from '@suveren/approval-card/components/AreaFilterPills';
import { AuthorizePicker } from '../components/AuthorizePicker';
import { useSearchParams, useNavigate, Link } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { EndMandateHost } from '../components/device/EndMandateHost';
import { ChangeMandateHost } from '../components/device/ChangeMandateHost';
import { HeldBackHost, isHeldShown, type HeldRaw } from '../components/device/HeldBackHost';
import { heldReason } from '@suveren/approval-card/mandate-screens';
import { endIsDeviceSigned } from '../lib/end-mandate';
import { deviceClient } from '../lib/device-client';
import { DomainBadge } from '../components/DomainBadge';
import { ObTypeLine, ObFold, ObLock, useFoldAccordion } from '@suveren/approval-card/components/ObjectCard';
import { COMMITMENT_REVIEW, COMMITMENT_AUTOMATIC } from '@suveren/approval-card/lib/commitment-words';
import { ModeBadge } from '@suveren/approval-card/components/MandateProposalCard';
import { shortSummaryText, type FactSchema } from '@suveren/approval-card/lib/mandate-facts';
import type { SourceManifestLike } from '@suveren/approval-card/lib/attachment-sources';
import { useMandateReceipts, usedTodayNumbers, ticketsUnder } from '@suveren/approval-card/lib/mandate-card-usage';
import { useCumulativeUsage, usageEntryFor } from '@suveren/approval-card/lib/cumulative-usage';
import { cumulativeBound, sharedLimitLabel, limitWordsForProfile } from '@suveren/approval-card/lib/limit-words';
import { actionLabel } from '@suveren/approval-card/lib/receipt-summary';
import { isToday, ticketTime } from '@suveren/approval-card/lib/core-objects';
import { EmptyState } from '@suveren/approval-card/components/EmptyState';
import { ExtendAuthModal } from '../components/ExtendAuthModal';
import { formatScopeFieldValue } from '../lib/scope-labels';
import { useVisiblePolling } from '@suveren/approval-card/hooks/useVisiblePolling';
import { useSSEEvent } from '../contexts/EventSourceContext';
import { useSimulationMode } from '../hooks/useSimulationMode';
import { hiddenLimitKeys, type ManifestGatingLike } from '@suveren/approval-card/lib/simulation-only-limits';
import { getAuthStatus, getAuthView, isArchivable, isArchived, statusTimestamp, type AuthStatusOptions, type AuthView } from '../lib/auth-status';
import { newestProfileOf, carryBoundsForward, carryContextForward } from '@suveren/approval-card/lib/profile-upgrade';
import { profileFieldLines } from '@suveren/approval-card/lib/approval-view';
import { useProfile } from '@suveren/approval-card/lib/profile-cache';
import { useAreaCatalog } from '@suveren/approval-card/lib/area-catalog';

type StatusFilter = AuthView;
type ViewTab = 'mine' | 'team';

type TeamItem = PendingItem & { owner: { userId: string; name?: string; email?: string } };

function sortItems(items: PendingItem[], statusOpts: AuthStatusOptions, highlightHash?: string | null): PendingItem[] {
  return [...items].sort((a, b) => {
    // Highlighted item always pinned to the top so the user lands on it.
    if (highlightHash) {
      if (a.authorization_id === highlightHash && b.authorization_id !== highlightHash) return -1;
      if (b.authorization_id === highlightHash && a.authorization_id !== highlightHash) return 1;
    }
    const sa = getAuthView(a, statusOpts);
    const sb = getAuthView(b, statusOpts);
    const order: Record<AuthView, number> = { active: 0, pending: 1, expired: 2, revoked: 3, archived: 4 };
    if (order[sa] !== order[sb]) return order[sa] - order[sb];
    // Within each status, most recent first.
    return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
  });
}

// Shared card rendering for a single authorization item.
// Used by both Mine and Team views.

/**
 * Has the approver list changed since this mandate was signed? A mandate is
 * frozen with the approvers who can receive its intent — those with a
 * registered key — so it is compared with exactly that set when known
 * (`keyedApprovers`), never with every configured approver: an approver
 * without a gateway yet is not a change, and flagging it marked every team
 * mandate as outdated (Rehearsal, 2026-10-19).
 */
export function approverListDrifted(
  frozen: string[],
  config: (ProfileConfig & { keyedApprovers?: string[] }) | null,
): boolean {
  const current = config?.keyedApprovers ?? config?.approvers ?? [];
  if (frozen.length === 0 || current.length === 0) return false;
  return frozen.length !== current.length
    || frozen.some(uid => !current.includes(uid))
    || current.some(uid => !frozen.includes(uid));
}

interface AuthCardProps {
  item: PendingItem;
  revokedSet: Set<string>;
  expandedHash: string | null;
  gateCache: Record<string, GateContentEntry | null>;
  gateLoading: string | null;
  copiedHash: string | null;
  revokingHash: string | null;
  /** Device-keys chain on this gateway: the person's own mandate is ended with the device-signed route (screen 4). */
  deviceEnd?: boolean;
  copyingHash: string | null;
  profileConfigCache: Map<string, ProfileConfig | null>;
  /** Newest available version for this grant's profile, when it is newer than the pinned one. */
  newerProfile?: ProfileSummary;
  /** The area's name (UI spec §13.1) — the profile's own name, from the
   *  newest version the gateway knows, also for this (possibly older) grant. */
  area: string;
  mode: string;
  activeDomain: string;
  group: { name: string } | null;
  groupId: string | null;
  // Team-view extras
  ownerLabel?: string;
  isAdmin?: boolean;
  onExpand: (item: PendingItem) => void;
  onCopyHash: (hash: string) => void;
  onCopy: (item: PendingItem, opts?: { asEdit?: boolean }) => void;
  onRevoke: (authorizationId: string, ownerLabel?: string, profileShortName?: string) => void;
  onExtend: (item: PendingItem) => void;
  /** Mine tab only: archive/unarchive a finished mandate (local display flag). */
  archivedSet?: Set<string>;
  archivingHash?: string | null;
  onArchive?: (authorizationId: string, archived: boolean) => void;
  highlightHash?: string | null;
  /** v0.7 item 9 — ids the gateway has flagged via a VERSION_UNSUPPORTED
   *  ticket refusal: the Authority Server no longer verifies this
   *  mandate's protocol version. Learned lazily (only once an execution
   *  was actually attempted), so absence does not mean "confirmed fine". */
  needsReapprovalSet?: Set<string>;
  /** Mandates the person replaced whose revoke on the AS is still open — no longer used here. */
  replacedSet?: Set<string>;
  /** Connector manifests — to name the tickets under a mandate, and to tell
   *  which limits only simulation-only tools use. */
  manifests?: IntegrationManifest[];
  /** Whether the gateway is in simulation (null while not known). */
  simulation?: boolean | null;
  /** The scope of this mandate as this gateway holds it (the active-authorizations read); the closed card's summary names scope first. */
  scope?: Record<string, string | number>;
}

export function AuthCard({
  item,
  newerProfile,
  area,
  revokedSet,
  expandedHash,
  gateCache,
  gateLoading,
  copiedHash,
  revokingHash,
  deviceEnd,
  copyingHash,
  profileConfigCache,
  mode,
  group,
  ownerLabel,
  isAdmin,
  onExpand,
  onCopyHash,
  onCopy,
  onRevoke,
  onExtend,
  archivedSet,
  archivingHash,
  onArchive,
  highlightHash,
  needsReapprovalSet,
  replacedSet,
  manifests = [],
  simulation = null,
  scope,
}: AuthCardProps) {
  const status = getAuthStatus(item, { revokedSet });
  const needsReapproval = status === 'active' && (needsReapprovalSet?.has(item.authorization_id) ?? false);
  const replacedNote = replacedLine(status, item.authorization_id, replacedSet);
  const archived = isArchived(item, { revokedSet, archivedSet });
  const canArchive = !ownerLabel && !!onArchive && isArchivable(status);
  const isExpanded = expandedHash === item.authorization_id;
  const gateEntry = gateCache[item.authorization_id];
  const showExtend = status === 'active' || status === 'pending' || status === 'expired';
  // Limits read through the area definition — its own labels and units,
  // never the machine key (`write_daily_max=20` → "Writes per day: 20").
  const profile = useProfile(item.profile_id);
  // Outside simulation, a limit only test-data tools use is not shown (it stays signed).
  const hiddenLimits = hiddenLimitKeys(profile, manifests as ManifestGatingLike[], simulation);
  const boundsEntries = Object.entries(item.frame)
    .filter(([k]) => k !== 'profile' && k !== 'path' && !hiddenLimits.has(k));
  const limitLines = new Map(profileFieldLines(item.frame, profile, 'limits').map(l => [l.key, l]));
  const limitLabel = (k: string) => limitLines.get(k)?.label ?? k;
  const limitValue = (k: string, v: unknown) => limitLines.get(k)?.value ?? String(v);

  const itemConfig = profileConfigCache.get(item.profile_id) ?? null;
  const hasApprovers = (itemConfig?.approvers?.length ?? 0) > 0;
  const aboveCapByKey = new Map<string, { authorized: number; cap: number }>();
  if (itemConfig?.caps && mode === 'team') {
    for (const [k, v] of boundsEntries) {
      const cap = itemConfig.caps[k];
      // TR5 — caps may now also carry a STRING (enum) value; this display
      // only ever compared numeric bounds, so skip anything that isn't one.
      if (typeof cap === 'number' && Number(v) > cap) {
        aboveCapByKey.set(k, { authorized: Number(v), cap });
      }
    }
  }
  const isAboveCap = aboveCapByKey.size > 0;

  const approversDrifted =
    mode === 'team' && approverListDrifted(item.approvers_frozen ?? [], itemConfig);

  const escalationSummary = Array.from(aboveCapByKey.entries())
    .map(([k, r]) => `${k}: ${r.authorized} (cap ${r.cap})`)
    .join(', ');
  const reducedSummary = Array.from(aboveCapByKey.entries())
    .map(([k, r]) => `${k}: ${r.authorized} → ${r.cap}`)
    .join(', ');
  const capPillText = !isAboveCap
    ? ''
    : hasApprovers
      ? aboveCapByKey.size === 1
        ? `Above team cap: ${escalationSummary} — actions require approval`
        : `Above team cap (${aboveCapByKey.size}): ${escalationSummary} — actions require approval`
      : aboveCapByKey.size === 1
        ? `Reduced by hard cap: ${reducedSummary}`
        : `Reduced by hard cap (${aboveCapByKey.size}): ${reducedSummary}`;
  const capPillTooltip = !isAboveCap
    ? undefined
    : hasApprovers
      ? `Above-cap actions under this mandate require per-action approval from the profile's approvers. Bounds remain authorized at their original values.`
      : `No approvers are configured for this profile, so the team cap is a hard ceiling. Bounds above the cap are effectively reduced to the cap. Ask the admin to raise the cap or add approvers, or copy this mandate to reissue within the cap.`;

  const identity = profileIdentity(item.profile_id);
  const profileShortName = identity.name;

  // A newer version of this profile exists. Stated, not nagged: the grant is
  // still valid and still enforced — it is simply pinned to older terms, and
  // only a new authorization can move it (the profile id is inside the signed
  // attestation, so this can never be an in-place edit).
  const upgradeHint = newerProfile ? (
    <p className="ob-quiet" data-testid="mandate-upgrade-hint">
      <b>{profileShortName}@{newerProfile.version} available</b>
      {newerProfile.whatsNew ? <> — {newerProfile.whatsNew}</> : null}
      {' '}This mandate stays on {item.profile_id.split('@')[1] ?? 'its pinned version'}; authorize again to move it.
    </p>
  ) : null;

  const isHighlighted = highlightHash != null && item.authorization_id === highlightHash;

  // The closed card's one quiet line: the facts that tell this mandate apart (scope first, then limits, by the profile's own schema: the
  // one rule every surface uses, lib/mandate-facts.ts). The commitment is the badge in the type line, not a word in this line.
  const commitmentMode = item.deferred_commitment_domains.length > 0 ? 'review' : 'automatic';
  const quietLine = shortSummaryText({
    limits: Object.fromEntries(boundsEntries),
    scope: scope ?? gateEntry?.context ?? {},
    boundsSchema: profile?.boundsSchema as FactSchema | undefined,
    scopeSchema: profile?.scopeSchema as FactSchema | undefined,
    manifests: manifests as SourceManifestLike[],
  });

  const since = item.created_at
    ? `since ${new Date(item.created_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`
    : null;
  const expiredOn = status === 'expired' ? statusTimestamp(item, status) : null;
  const foldsRef = useFoldAccordion<HTMLDivElement>();
  // Opening a card closes the one above it, so the list moves up and the new
  // card's top can land above the view. Once open, its top goes to the top.
  const cardRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!isExpanded) return;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    cardRef.current?.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
  }, [isExpanded]);

  return (
    <div
      ref={cardRef}
      className={`ob-card mandate-card${isExpanded ? ' is-open' : ''}${isHighlighted ? ' card-highlight' : ''}`}
      data-testid="mandate-card"
      key={item.authorization_id}
    >
      <button type="button" className="ob-head" aria-expanded={isExpanded} onClick={() => onExpand(item)}>
        <ObTypeLine
          tag="Mandate"
          badge={<ModeBadge mode={commitmentMode} />}
          profileId={item.profile_id}
          parts={[
            area,
            since,
            <span className="ob-st" key="st">{status.charAt(0).toUpperCase() + status.slice(1)}{expiredOn ? ` ${new Date(expiredOn.iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : ''}</span>,
            needsReapproval ? <span className="ob-st" key="re" title="The Authority Server no longer accepts mandates signed under this protocol version (since v0.8 every mandate is signed again). Sign it again to keep using it.">Sign again</span> : null,
            identity.testSetup ? 'Test setup' : null,
          ]}
        />
        <span className="ob-title">{item.title || profileShortName}</span>
        {!isExpanded && quietLine && <span className="ob-one">{quietLine}</span>}
      </button>

      {upgradeHint}
      {ownerLabel && <p className="ob-quiet">Owner: <b>{ownerLabel}</b></p>}
      {replacedNote && <p className="ob-quiet" data-testid="mandate-replaced-note">{replacedNote}</p>}
      {/* Only when it says something: several domains, or one still missing. */}
      {(item.required_domains.length > 1 || item.missing_domains.length > 0) && (
        <div className="ob-badges">
          {item.required_domains.map(d => (
            <DomainBadge key={d} domain={d} attested={item.attested_domains.includes(d)} />
          ))}
        </div>
      )}
      {isAboveCap && (
        <p className="ob-quiet ob-bold" title={capPillTooltip} data-testid="mandate-cap-note">{capPillText}</p>
      )}
      {approversDrifted && (
        <p className="ob-quiet">
          <button
            type="button"
            className="ob-link"
            onClick={() => onCopy(item)}
            disabled={copyingHash === item.authorization_id}
            title="The approver list for this profile has changed since this mandate was created. Copy to reissue with the current approvers."
          >
            {copyingHash === item.authorization_id ? 'Copying...' : 'Approver list updated · Copy with new approvers'}
          </button>
        </p>
      )}

      {isExpanded && (
        <div ref={foldsRef} className="ob-open" data-testid="mandate-open">
          <section className="ob-tile" data-testid="mandate-signed">
            <div className="ob-tile-h"><ObLock />You signed this</div>
            <div className="ob-part">
              <div className="ob-lbl">
                Intent — your words{item.created_at ? `, signed ${new Date(item.created_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}` : ''}
              </div>
              {gateLoading === item.authorization_id ? (
                <p className="ob-quiet">Loading gate content...</p>
              ) : gateEntry ? (
                <p className="ob-intent" data-testid="mandate-intent">{gateEntry.gateContent.intent}</p>
              ) : (
                <p className="ob-quiet">Gate content not available.</p>
              )}
            </div>
            <dl className="ob-kv ob-part">
              <dt>Commitment</dt><dd>{commitmentMode === 'review' ? COMMITMENT_REVIEW.title : COMMITMENT_AUTOMATIC.title}</dd>
              {(item.earliest_expiry || status === 'revoked') && (
                <>
                  <dt>Valid</dt>
                  <dd>
                    {status === 'revoked'
                      ? 'revoked'
                      : status === 'expired'
                        ? `until ${new Date(item.earliest_expiry!).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })} — expired`
                        : `until ${new Date(item.earliest_expiry!).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}, or until you revoke it`}
                  </dd>
                </>
              )}
              {boundsEntries.length > 0 && (
                <>
                  <dt>Limits</dt>
                  <dd>
                    <MandateLimits
                      item={item}
                      manifests={manifests}
                      boundsEntries={boundsEntries}
                      limitLines={limitLines}
                      limitLabel={limitLabel}
                      limitValue={limitValue}
                      aboveCapByKey={aboveCapByKey}
                      hasApprovers={hasApprovers}
                      profile={profile}
                    />
                  </dd>
                </>
              )}
              {gateEntry?.context && Object.keys(gateEntry.context).length > 0 && (
                <>
                  <dt>Scope</dt>
                  <dd>
                    {Object.entries(gateEntry.context).map(([k, v]) => (
                      <div key={k} title={String(v)}>{formatScopeFieldValue(k, v, profile?.scopeSchema?.fields?.[k], manifests, gateEntry.contextLabels)}</div>
                    ))}
                  </dd>
                </>
              )}
              <dt>Applies to</dt>
              <dd>{mode === 'team' && group ? `${group.name} (team)` : 'Personal'}</dd>
            </dl>
          </section>

          {!ownerLabel && <MandateTickets item={item} manifests={manifests} />}

          <ObFold title="Technical details" summary={item.created_at ? `created ${new Date(item.created_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}` : undefined} testId="mandate-technical">
            <dl className="ob-kv">
              {item.created_at && <><dt>Created</dt><dd>{new Date(item.created_at).toLocaleString()}</dd></>}
              <dt>Mandate id</dt>
              <dd className="ob-mono">
                {item.authorization_id}{' '}
                <button type="button" className="ob-link" onClick={() => onCopyHash(item.authorization_id)}>
                  {copiedHash === item.authorization_id ? 'copied' : 'copy'}
                </button>
              </dd>
              <dt>Profile</dt><dd className="ob-mono">{item.profile_id}</dd>
            </dl>
          </ObFold>

          <div className="ob-btns">
            {/* Edit = replace: grants are content-immutable, so the wizard opens
                pre-filled and signing the new grant auto-revokes this one. Only
                for live grants — an expired one has nothing to revoke (use Copy). */}
            {!ownerLabel && (status === 'active' || status === 'pending') && (
              <button
                type="button"
                className="ob-btn"
                onClick={() => onCopy(item, { asEdit: true })}
                disabled={copyingHash === item.authorization_id}
                title={
                  needsReapproval
                    ? 'The Authority Server no longer accepts mandates signed under this protocol version. Sign again opens the signing pre-filled with the same bounds, scope, and intent; signing it revokes this one.'
                    : 'Adjust intent, bounds, or scope: opens the ceremony pre-filled; signing the new mandate revokes this one'
                }
              >
                {needsReapproval ? 'Sign again' : 'Edit'}
              </button>
            )}
            {/* Extend only in Mine tab */}
            {!ownerLabel && showExtend && (
              <button type="button" className="ob-btn" onClick={() => onExtend(item)}>Extend</button>
            )}
            {/* Copy action only shown in Mine tab (team items belong to other users) */}
            {!ownerLabel && (
              <button
                type="button"
                className="ob-btn"
                onClick={() => onCopy(item)}
                disabled={copyingHash === item.authorization_id}
                title="Start a new mandate pre-filled with these bounds, scope, and intent"
              >
                {copyingHash === item.authorization_id ? 'Copying…' : 'Copy'}
              </button>
            )}
            {/* Revoke: in Mine tab for active/pending; in Team tab for admin on any non-revoked item */}
            {ownerLabel && isAdmin && status !== 'revoked' ? (
              <button
                type="button"
                className="ob-btn"
                onClick={() => onRevoke(item.authorization_id, ownerLabel, profileShortName)}
                disabled={revokingHash === item.authorization_id}
              >
                {revokingHash === item.authorization_id ? 'Revoking…' : 'Revoke'}
              </button>
            ) : !ownerLabel && (status === 'active' || status === 'pending') ? (
              <button
                type="button"
                className="ob-btn"
                onClick={() => onRevoke(item.authorization_id, undefined, profileShortName)}
                disabled={revokingHash === item.authorization_id}
              >
                {deviceEnd ? 'End' : revokingHash === item.authorization_id ? 'Revoking…' : 'Revoke'}
              </button>
            ) : null}
            {/* Archive: a local display flag for finished mandates. Deletes
                nothing — the mandate and every ticket issued under it stay
                stored and verifiable. Never offered for live authority. */}
            {canArchive && (
              <button
                type="button"
                className="ob-btn"
                onClick={() => onArchive!(item.authorization_id, !archived)}
                disabled={archivingHash === item.authorization_id}
                title={archived
                  ? 'Move back to the Expired or Revoked list'
                  : 'Hide from the list and the nav badge. Nothing is deleted: the mandate and its tickets stay stored and verifiable.'}
              >
                {archivingHash === item.authorization_id
                  ? (archived ? 'Unarchiving…' : 'Archiving…')
                  : (archived ? 'Unarchive' : 'Archive')}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** The signed limits, one row each, with "N used today" where the tickets prove it (§18.2). */
function MandateLimits({ item, manifests, boundsEntries, limitLines, limitLabel, limitValue, aboveCapByKey, hasApprovers, profile }: {
  item: PendingItem;
  manifests: IntegrationManifest[];
  boundsEntries: Array<[string, unknown]>;
  limitLines: Map<string, { hint?: string }>;
  limitLabel: (k: string) => string;
  limitValue: (k: string, v: unknown) => string;
  aboveCapByKey: Map<string, { authorized: number; cap: number }>;
  hasApprovers: boolean;
  profile: ReturnType<typeof useProfile>;
}) {
  const res = useMandateReceipts();
  const { mode } = useAuth();
  const server = useCumulativeUsage(item.authorization_id);
  const used = res.state === 'ok'
    ? usedTodayNumbers({
        receipts: res.receipts,
        coversToday: res.coversToday,
        authorizationId: item.authorization_id,
        bounds: item.frame as Record<string, string | number>,
        profile,
        nowMs: Date.now(),
      })
    : {};
  return (
    <dl className="ob-kv ob-sub" data-testid="mandate-limits">
      {boundsEntries.map(([k, v]) => {
        const r = aboveCapByKey.get(k);
        // Any cumulative limit reads by its own name ("Daily write limit (team)"), figures from the system.
        const shared = cumulativeBound(profile, k)
          ? (() => {
              // The server's team-wide count wins; without it a team shows no figure.
              const entry = usageEntryFor(server, k);
              return sharedLimitLabel({
                profile, key: k, team: mode === 'team',
                words: limitWordsForProfile(manifests, item.profile_id),
                limit: entry?.limit ?? (v as number | string),
                used: entry ? entry.used : used[k],
                usedIsTeamWide: !!entry,
              });
            })()
          : null;
        return (
          <Fragment key={k}>
            <dt title={limitLines.get(k)?.hint}>{shared?.name ?? limitLabel(k)}</dt>
            <dd>
              {r ? (
                hasApprovers ? (
                  <span title={`Team cap on ${k} is ${r.cap}. Actions exceeding the cap require per-action approval. Bound remains authorized at ${r.authorized}.`}>
                    {limitValue(k, v)} <span className="ob-quiet-inline">↑ approval at {r.cap}</span>
                  </span>
                ) : (
                  <span title={`Team cap on ${k} is ${r.cap} with no approvers configured (hard cap). Authorized for ${r.authorized}; effective ${r.cap}.`}>
                    <s>{limitValue(k, v)}</s> → {r.cap}
                  </span>
                )
              ) : shared?.figures ? (
                <span data-testid="shared-limit-figures" className="shared-limit-figures">{shared.figures}</span>
              ) : limitValue(k, v)}
            </dd>
            <dd className="ob-use">{shared ? '' : (used[k] !== undefined ? `${used[k]} used today` : '')}</dd>
          </Fragment>
        );
      })}
    </dl>
  );
}

/** "Tickets under this mandate" (§18.2): the newest ones among the account's latest tickets. */
function MandateTickets({ item, manifests }: { item: PendingItem; manifests: IntegrationManifest[] }) {
  const res = useMandateReceipts();
  const mine = res.state === 'ok' ? ticketsUnder(res.receipts, item.authorization_id) : [];
  const today = mine.filter(r => isToday(r.timestamp, Date.now())).length;
  const summary = res.state === 'loading' ? 'loading…'
    : res.state === 'failed' ? 'could not load'
    : mine.length === 0 ? 'none in the latest tickets'
    : `${mine.length} recent${today > 0 ? ` · ${today} today` : ''}`;
  return (
    <ObFold title="Tickets under this mandate" summary={summary} testId="mandate-tickets">
      <p className="ob-lbl">From the latest tickets signed on this account.</p>
      {res.state === 'failed' && <p>Tickets could not be loaded. Try again shortly.</p>}
      {res.state === 'ok' && mine.length === 0 && <p>No action has run under this mandate in the latest tickets.</p>}
      {mine.slice(0, 5).map(r => (
        <p key={r.id} className="ob-ticket-row">
          <Link to="/tickets" className="ob-link-strong">{actionLabel(r, manifests)}</Link>
          <span className="ob-quiet-inline"> · {ticketTime(r.timestamp, Date.now())}</span>
        </p>
      ))}
      {mine.length > 0 && <p><Link to="/tickets" className="ob-link-strong">All tickets ›</Link></p>}
    </ObFold>
  );
}

export function AuthorizationsPage() {
  // Loads the connector manifests' area icons (lib/area.ts) and re-renders once they are known.
  useAreaCatalog();
  const simulation = useSimulationMode();
  // Mine tab state
  const [items, setItems] = useState<PendingItem[]>([]);
  const [mineLoading, setMineLoading] = useState(true);

  // Team tab state
  const [teamItems, setTeamItems] = useState<TeamItem[]>([]);
  const [teamLoading, setTeamLoading] = useState(false);

  /**
   * Newest available version per profile short name, plus its `whatsNew`.
   *
   * A grant pins the profile version it was signed against, so an authority
   * issued before a newer version keeps the older terms forever and nothing
   * says so. After email@0.5 that is not cosmetic: a 0.4 grant binds the
   * message body and NOT the recipients, so its receipts prove less than the
   * owner would assume. Surfacing it here — where the grant is displayed — is
   * the only place the comparison is meaningful.
   */
  const [latestProfiles, setLatestProfiles] = useState<Map<string, ProfileSummary>>(new Map());

  // Shared UI state
  const [viewTab, setViewTab] = useState<ViewTab>('mine');
  const [activeFilter, setActiveFilter] = useState<StatusFilter>('active');
  const [profileFilter, setProfileFilter] = useState<string | null>(null);
  const [modeFilter, setModeFilter] = useState<'auto' | 'review' | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const [showPicker, setShowPicker] = useState(() => searchParams.get('new') === '1');
  // `?new=1&profile=<id>` — e.g. the dashboard's first-run card linking
  // straight to Delegation — skips the picker grid (see AuthorizePicker's
  // preselectProfileId). Read once at mount like `new`; AuthorizePicker
  // falls back to the normal grid if the profile can't be preselected.
  const [preselectProfileId] = useState(() => searchParams.get('profile'));
  // Captured at mount so the URL param can be stripped immediately without
  // killing the highlight CSS animation. Stays in state for ~3s then clears.
  const [highlightHash, setHighlightHash] = useState<string | null>(() => searchParams.get('highlight'));
  const [expandedHash, setExpandedHash] = useState<string | null>(null);
  const [gateCache, setGateCache] = useState<Record<string, GateContentEntry | null>>({});
  const [gateLoading, setGateLoading] = useState<string | null>(null);
  const [extendItem, setExtendItem] = useState<PendingItem | null>(null);
  const [copiedHash, setCopiedHash] = useState<string | null>(null);
  const [revokedSet, setRevokedSet] = useState<Set<string>>(new Set());
  const [revokingHash, setRevokingHash] = useState<string | null>(null);
  const [archivedSet, setArchivedSet] = useState<Set<string>>(new Set());
  const [archivingHash, setArchivingHash] = useState<string | null>(null);
  const [copyingHash, setCopyingHash] = useState<string | null>(null);
  // v0.7 item 9 — ids THIS gateway has flagged (via a VERSION_UNSUPPORTED
  // ticket refusal) as carrying only a pre-0.7 mandate blob. Local-only
  // (the gateway's own cache, not AS-sourced), so this only applies to the
  // Mine tab — a team row's data comes straight from the Authority Server.
  const [needsReapprovalSet, setNeedsReapprovalSet] = useState<Set<string>>(new Set());
  const [scopeById, setScopeById] = useState<Map<string, Record<string, string | number>>>(new Map());
  const [replacedSet, setReplacedSet] = useState<Set<string>>(new Set());

  const navigate = useNavigate();
  const { group, groupId, domain: activeDomain, mode, activeTeam } = useAuth();
  const isAdmin = activeTeam?.isAdmin === true;
  const { deviceKeysSwitch, access } = useAuth();
  const [deviceEnd, setDeviceEnd] = useState(false);
  // The person's own mandate titles, for the On-hold cards' names (the gateway's verdict list carries none).
  const heldTitles = useMemo(() => new Map(items.filter(i => i.title).map(i => [i.authorization_id, i.title as string] as const)), [items]);
  // What this gateway holds back (its own verdicts). One source for the On-hold cards AND the list: a mandate shown on hold is
  // never also counted or listed as Active (UI shows what this gateway enforces; the maintainer's review of the mockup build, 2026-11-25).
  const [heldRaw, setHeldRaw] = useState<HeldRaw[]>([]);
  const fetchHeld = useCallback(() => {
    if (!deviceEnd) { setHeldRaw([]); return; }
    void spClient.getHeldBack().then(r => setHeldRaw(r ?? []));
  }, [deviceEnd]);
  useEffect(() => { fetchHeld(); }, [fetchHeld, items]);
  const heldIds = useMemo(() => new Set(heldRaw.filter(h => isHeldShown(heldReason(h.code))).map(h => h.authorizationId)), [heldRaw]);
  const [changeTarget, setChangeTarget] = useState<{ id: string; changes: Record<string, unknown> } | null>(null);
  const [endTarget, setEndTarget] = useState<{ id: string; name: string; until: string | null } | null>(null);
  // Only a gateway with the switch on, a password session and a set-up device ends mandates by device key; every other gateway keeps today's Revoke.
  useEffect(() => {
    if (!deviceKeysSwitch || access !== 'password') { setDeviceEnd(false); return; }
    let live = true;
    void deviceClient.status().then(r => { if (live) setDeviceEnd(r.ok && endIsDeviceSigned({ deviceKeysSwitch, access }, r.data)); });
    return () => { live = false; };
  }, [deviceKeysSwitch, access]);

  const [profileConfigCache, setProfileConfigCache] = useState<Map<string, ProfileConfig | null>>(
    () => new Map(),
  );

  // Connector manifests — only for the area heading's "via <tools>" line
  // (UI spec §13.3); a failed load just omits that clause.
  const [manifests, setManifests] = useState<IntegrationManifest[]>([]);
  useEffect(() => { spClient.getLabelManifests().then(setManifests).catch(() => {}); }, []);

  const fetchMineItems = useCallback(() => {
    setMineLoading(true);
    spClient.getMyAttestations()
      .then(setItems)
      .catch(() => {})
      .finally(() => setMineLoading(false));
  }, []);

  // Local archive flag (control plane). A failed load leaves nothing
  // archived — everything shows, which is the safe direction.
  const fetchArchived = useCallback(() => {
    spClient.getArchivedMandates()
      .then(ids => setArchivedSet(new Set(ids)))
      .catch(() => {});
  }, []);
  useEffect(() => { fetchArchived(); }, [fetchArchived]);

  // v0.7 item 9 — the gateway's own flag (see shared-state.ts's
  // EnrichedAuthorization.needsReapproval), local to THIS gateway's cache.
  // A failed load leaves nothing flagged — the safe direction, same as
  // archive above: a false negative here is a missed badge, not a false
  // "needs re-approval" on a mandate that is fine.
  const fetchNeedsReapproval = useCallback(() => {
    spClient.getEnrichedAuthorizations()
      .then(entries => {
        setNeedsReapprovalSet(new Set(entries.filter(e => e.needsReapproval).map(e => e.authorizationId)));
        setScopeById(new Map(entries.map(e => [e.authorizationId, e.context ?? {}] as const)));
      })
      .catch(() => {});
  }, []);
  useEffect(() => { fetchNeedsReapproval(); }, [fetchNeedsReapproval]);

  // Replaced mandates whose revoke on the AS is still open: one quiet line each.
  const fetchReplaced = useCallback(() => {
    spClient.getReplacedMandates()
      .then(ids => setReplacedSet(new Set(ids)))
      .catch(() => setReplacedSet(new Set()));
  }, []);
  useEffect(() => { fetchReplaced(); }, [fetchReplaced]);

  const handleArchive = async (authorizationId: string, archived: boolean) => {
    setArchivingHash(authorizationId);
    try {
      // Render the PERSISTED list, not the request.
      const ids = await spClient.setMandateArchived(authorizationId, archived);
      setArchivedSet(new Set(ids));
      window.dispatchEvent(new Event('suveren:archived-changed'));
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to update archive');
    } finally {
      setArchivingHash(null);
    }
  };

  const fetchTeamItems = useCallback(() => {
    if (!groupId) return;
    setTeamLoading(true);
    spClient.listTeamAuthorizations(groupId)
      .then(setTeamItems)
      .catch(() => {})
      .finally(() => setTeamLoading(false));
  }, [groupId]);

  // SSE-driven refresh
  useSSEEvent('attestation-changed', () => {
    fetchMineItems();
    if (isAdmin && groupId) fetchTeamItems();
    fetchNeedsReapproval();
    fetchReplaced();
  });

  // Strip ?highlight= from the URL on mount and clear the in-state highlight
  // a moment after the animation has had time to play. The animation itself
  // is one-shot CSS, so unmounting/clearing after it runs is purely cosmetic.
  useEffect(() => {
    if (!highlightHash) return;
    if (searchParams.get('highlight')) {
      searchParams.delete('highlight');
      setSearchParams(searchParams, { replace: true });
    }
    const t = window.setTimeout(() => setHighlightHash(null), 3000);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Fallback full-sync every 5min
  useVisiblePolling(fetchMineItems, 300_000);

  // Fetch team items when switching to team tab for the first time
  useEffect(() => {
    if (viewTab === 'team' && isAdmin && groupId && teamItems.length === 0 && !teamLoading) {
      fetchTeamItems();
    }
  }, [viewTab, isAdmin, groupId, teamItems.length, teamLoading, fetchTeamItems]);

  // Which profile version is newest, per short name. Numeric-aware compare so
  // 0.10 beats 0.9; mirrors AuthorizePicker, which offers the newest for NEW
  // grants — this tells owners of OLD grants that the offer moved on.
  useEffect(() => {
    let cancelled = false;
    spClient.listProfiles().then(profiles => {
      if (cancelled) return;
      const shortOf = (id: string) => id.replace(/@.*$/, '').split('/').pop() ?? id;
      const versionOf = (id: string) => id.split('@')[1] ?? '';
      const latest = new Map<string, ProfileSummary>();
      for (const p of profiles) {
        const key = shortOf(p.id);
        const held = latest.get(key);
        if (!held || versionOf(p.id).localeCompare(versionOf(held.id), undefined, { numeric: true }) > 0) {
          latest.set(key, p);
        }
      }
      setLatestProfiles(latest);
    }).catch(() => {
      // Non-critical: without this the cards simply show no upgrade hint.
    });
    return () => { cancelled = true; };
  }, []);

  /**
   * The newest profile for this grant's short name, but ONLY when it is
   * actually newer than the version the grant pinned. Returns undefined for
   * grants already on the newest version, so the hint appears exactly where
   * there is something to say.
   */
  const newerProfileFor = useCallback((profileId: string): ProfileSummary | undefined => {
    const shortOf = (id: string) => id.replace(/@.*$/, '').split('/').pop() ?? id;
    const versionOf = (id: string) => id.split('@')[1] ?? '';
    const latest = latestProfiles.get(shortOf(profileId));
    if (!latest) return undefined;
    const held = versionOf(profileId);
    const newest = versionOf(latest.id);
    if (!held || !newest) return undefined;
    return newest.localeCompare(held, undefined, { numeric: true }) > 0 ? latest : undefined;
  }, [latestProfiles]);

  // The area's name (UI spec §13.1) — reuses `latestProfiles` above (already
  // "newest ProfileSummary per short id") instead of a second
  // `listProfiles()` fetch; `resolveAreaName`'s own filter/sort is a no-op
  // over a catalog that already holds one entry per family.
  const areaNameFor = useCallback(
    (profileId: string) => resolveAreaName(profileId, [...latestProfiles.values()]),
    [latestProfiles],
  );

  // Profile config cache — fetch for items we haven't resolved yet (team mode only)
  useEffect(() => {
    if (mode !== 'team' || !groupId) return;
    const allItems = viewTab === 'mine' ? items : teamItems;
    if (allItems.length === 0) return;
    const unseen = [...new Set(allItems.map(i => i.profile_id))].filter(
      id => !profileConfigCache.has(id),
    );
    if (unseen.length === 0) return;
    setProfileConfigCache(prev => {
      const next = new Map(prev);
      for (const id of unseen) next.set(id, null);
      return next;
    });
    for (const profileId of unseen) {
      // The approvers who can actually receive a mandate's intent are those
      // with a registered key — the same list a new mandate is frozen with
      // (AgentReviewPage → getApproversPubkeys). Drift is judged against it.
      Promise.all([
        spClient.getTeamProfileConfig(groupId, profileId),
        spClient.getApproversPubkeys(groupId, profileId).catch(() => null),
      ])
        .then(([config, keyed]) => {
          const withKeys = config && keyed ? { ...config, keyedApprovers: keyed.map(k => k.userId) } : config;
          setProfileConfigCache(prev => new Map(prev).set(profileId, withKeys));
        })
        .catch(() => {});
    }
  }, [items, teamItems, viewTab, groupId, mode, profileConfigCache]);

  const handleExpand = async (item: PendingItem) => {
    if (expandedHash === item.authorization_id) {
      setExpandedHash(null);
      return;
    }
    setExpandedHash(item.authorization_id);

    const lookupKey = item.authorization_id;
    if (!(lookupKey in gateCache)) {
      setGateLoading(item.authorization_id);
      try {
        const entry = await spClient.getGateContent(lookupKey);
        setGateCache(prev => ({ ...prev, [lookupKey]: entry }));
      } catch {
        setGateCache(prev => ({ ...prev, [lookupKey]: null }));
      } finally {
        setGateLoading(null);
      }
    }
  };

  const handleCopyHash = (hash: string) => {
    navigator.clipboard.writeText(hash).then(() => {
      setCopiedHash(hash);
      setTimeout(() => setCopiedHash(null), 2000);
    });
  };

  /**
   * Prefill the ceremony wizard from an existing grant. Two modes:
   * - Copy (asEdit=false): plain prefill — a sibling grant.
   * - Edit (asEdit=true): same prefill, plus `agentEditReplaces` so the review
   *   step records lineage AND auto-revokes this grant once the new one is
   *   signed and delivered. Grants are content-immutable (the attestation
   *   signature freezes bounds/scope/intent), so "edit" is always
   *   replace-then-revoke — never mutation.
   */
  const handleCopy = async (item: PendingItem, opts?: { asEdit?: boolean; gatewayOnly?: boolean; toSign?: boolean }) => {
    if (!groupId) {
      alert('No active group; cannot copy mandate.');
      return;
    }
    setCopyingHash(item.authorization_id);
    try {
      const lookupKey = item.authorization_id;
      let entry: GateContentEntry | null = gateCache[lookupKey] ?? null;
      if (!(lookupKey in gateCache)) {
        entry = await spClient.getGateContent(lookupKey);
        setGateCache(prev => ({ ...prev, [lookupKey]: entry }));
      }

      // `gatewayOnly` (On-hold mockup v2, "Give again" on a mandate whose server copy does not match what the person confirmed):
      // nothing the server holds now is carried over — only the intent and scope this gateway verified when the mandate was given.
      // The limits are the person's to set again.
      const bounds = opts?.gatewayOnly ? {} : Object.fromEntries(
        Object.entries(item.frame).filter(([k]) => k !== 'profile' && k !== 'path')
      );
      const context = entry?.context ?? {};
      const intent = entry?.gateContent?.intent ?? '';
      const templateMode: 'automatic' | 'review' =
        opts?.gatewayOnly || item.deferred_commitment_domains.length > 0 ? 'review' : 'automatic';
      const domainForAuth = item.attested_domains[0] || activeDomain || 'owner';
      // Original lifetime (expiry − creation) so the review step prefills the
      // duration the human chose last time, not the profile default.
      const createdMs = Date.parse(item.created_at);
      const expiryMs = item.earliest_expiry ? Date.parse(item.earliest_expiry) : NaN;
      const templateTtl = opts?.gatewayOnly ? undefined :
        Number.isFinite(createdMs) && Number.isFinite(expiryMs) && expiryMs > createdMs
          ? Math.round((expiryMs - createdMs) / 1000)
          : undefined;

      // The v0.7 Authority Server refuses to sign a NEW mandate under an old
      // profile version (PROFILE_INVALID) — old versions stay listable for
      // history but are never issuable again.
      // Always move to the newest version of this profile: the AS only issues
      // mandates under v0.7-conformant versions, so the grant's pinned (older)
      // version would be refused. No silent fallback to the pinned version —
      // if the catalog cannot be read, the outer catch shows the error.
      let resolvedProfileId = item.profile_id;
      let resolvedBounds = bounds;
      let resolvedContext = context;
      let upgradedFromProfileId: string | undefined;
      const catalog = await spClient.listProfiles();
      const newest = newestProfileOf(item.profile_id, catalog);
      if (newest && newest.id !== item.profile_id) {
        const newProfile = await spClient.getProfile(newest.id);
        resolvedProfileId = newest.id;
        resolvedBounds = carryBoundsForward(bounds, newProfile);
        resolvedContext = carryContextForward(context, newProfile);
        upgradedFromProfileId = item.profile_id;
      }

      sessionStorage.setItem('agentAuth', JSON.stringify({
        profileId: resolvedProfileId,
        groupId,
        groupName: group?.name ?? null,
        domain: domainForAuth,
        isPersonal: !!group?.isPersonal,
        upgradedFromProfileId,
      }));
      sessionStorage.setItem('agentGate', JSON.stringify({
        bounds: resolvedBounds,
        context: resolvedContext,
        gateContent: { intent },
        templateMode,
        templateTtl,
      }));
      if (opts?.asEdit) {
        sessionStorage.setItem('agentEditReplaces', item.authorization_id);
      } else {
        sessionStorage.removeItem('agentEditReplaces');
      }
      // Give again under new rules (On-hold mockup v2): straight to the give page, the values already filled — one touch.
      navigate(opts?.toSign ? '/mandates/new/sign' : '/mandates/new/intent');
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to copy mandate');
    } finally {
      setCopyingHash(null);
    }
  };

  const handleRevoke = async (authorizationId: string, ownerLabel?: string, profileShortName?: string) => {
    if (deviceEnd && !ownerLabel) {
      const row = items.find(i => i.authorization_id === authorizationId);
      setEndTarget({ id: authorizationId, name: row?.title || profileShortName || 'this area', until: row?.earliest_expiry ? new Date(row.earliest_expiry).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : null });
      return;
    }
    const confirmMsg = ownerLabel && profileShortName
      ? `Revoke ${ownerLabel}'s ${profileShortName} mandate? This cannot be undone.`
      : 'Revoke this mandate? The agent will no longer be able to execute actions under it.';
    if (!confirm(confirmMsg)) return;
    setRevokingHash(authorizationId);
    try {
      await spClient.revokeAttestation(authorizationId);
      setRevokedSet(prev => new Set(prev).add(authorizationId));
      // Drop the revoked grant from the MCP cache NOW (list-authorizations
      // reflects reality immediately). Best-effort: enforcement is server-side
      // at the receipt gate either way; without this it lingers until re-login.
      spClient.resyncGates().catch(() => {});
      // Refresh team list after admin revoke
      if (ownerLabel && groupId) {
        fetchTeamItems();
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to revoke mandate');
    } finally {
      setRevokingHash(null);
    }
  };

  // Compute counts and filtered list for the active view
  const activeItems = viewTab === 'mine' ? items.filter(i => !heldIds.has(i.authorization_id)) : teamItems;
  const loading = viewTab === 'mine' ? mineLoading : teamLoading;

  // Archive is a Mine-tab concept (it's this owner's local view); the Team
  // tab ignores it so an admin always sees every teammate's mandate.
  const statusOpts: AuthStatusOptions = viewTab === 'mine' ? { revokedSet, archivedSet } : { revokedSet };
  const viewOf = (i: PendingItem) => getAuthView(i, statusOpts);

  const counts: Record<AuthView, number> = { active: 0, pending: 0, expired: 0, revoked: 0, archived: 0 };
  for (const i of activeItems) counts[viewOf(i)] += 1;
  const filterTabs: AuthView[] = viewTab === 'mine'
    ? ['active', 'pending', 'expired', 'revoked', 'archived']
    : ['active', 'pending', 'expired', 'revoked'];

  // UI spec §13.3 — the area filter: one pill per area in this tab (profile
  // short id, so two versions of one profile are one area), same pills as
  // Tickets and Blocked.
  const areaOptions: AreaFilterOption[] = (() => {
    const map = new Map<string, AreaFilterOption>();
    for (const item of activeItems) {
      if (viewOf(item) !== activeFilter) continue;
      const shortId = shortProfileId(item.profile_id);
      const o = map.get(shortId);
      if (o) o.count += 1;
      else map.set(shortId, { shortId, icon: areaIcon(item.profile_id), name: areaNameFor(item.profile_id), count: 1 });
    }
    return [...map.values()].sort((x, y) => x.name.localeCompare(y.name));
  })();
  const inTab = areaOptions.reduce((n, o) => n + o.count, 0);

  const filtered = sortItems(
    activeItems.filter(i => {
      if (viewOf(i) !== activeFilter) return false;
      if (profileFilter !== null && shortProfileId(i.profile_id) !== profileFilter) return false;
      if (modeFilter !== null) {
        const isReview = i.deferred_commitment_domains.length > 0;
        if (modeFilter === 'review' && !isReview) return false;
        if (modeFilter === 'auto' && isReview) return false;
      }
      return true;
    }),
    statusOpts,
    highlightHash,
  );

  // UI spec §13.3 — group the filtered list by area (profile short id),
  // most mandates first, then name; preserves `filtered`'s own order
  // (status, then most recent) within each group.
  const areaGroups = useMemo(() => {
    const groups = new Map<string, { shortId: string; icon: AreaIconName; name: string; items: PendingItem[] }>();
    for (const item of filtered) {
      const shortId = shortProfileId(item.profile_id);
      let g = groups.get(shortId);
      if (!g) {
        g = { shortId, icon: areaIcon(item.profile_id), name: areaNameFor(item.profile_id), items: [] };
        groups.set(shortId, g);
      }
      g.items.push(item);
    }
    return [...groups.values()].sort((a, b) => b.items.length - a.items.length || a.name.localeCompare(b.name));
  }, [filtered, areaNameFor]);

  // "N mandates · via <tools>" — connectors whose manifest serves this area
  // (manifest.profile, OR a per-tool override's own `profile` — area per
  // tool, a connector may span several areas); a built-in area (reporting,
  // delegation) with no connector manifest simply omits the clause.
  const toolsForArea = useCallback(
    (shortId: string) => [...new Set(manifests.filter(m =>
      m.profile === shortId || Object.values(m.toolGating?.overrides ?? {}).some(o => o?.profile === shortId),
    ).map(m => m.name))],
    [manifests],
  );

  const sharedCardProps = {
    simulation,
    revokedSet,
    expandedHash,
    gateCache,
    gateLoading,
    copiedHash,
    revokingHash,
    deviceEnd,
    copyingHash,
    profileConfigCache,
    mode,
    activeDomain,
    group,
    groupId,
    onExpand: handleExpand,
    onCopyHash: handleCopyHash,
    onCopy: handleCopy,
    onRevoke: handleRevoke,
    onExtend: setExtendItem,
    highlightHash,
    manifests,
  };
  const mineCardProps = { ...sharedCardProps, archivedSet, archivingHash, onArchive: handleArchive, needsReapprovalSet, replacedSet };

  return (
    <div className="ob-page">
      <div className="page-header">
        <div className="page-header-text">
          <h1 className="page-title">Mandates</h1>
          <p className="page-subtitle">Active, pending, expired, and archived agent mandates.</p>
        </div>
        <div className="page-header-actions">
          <button className="btn btn-primary" onClick={() => setShowPicker(true)}>
            + New mandate
          </button>
        </div>
      </div>

      {showPicker && (
        <div
          className="modal-backdrop"
          onClick={() => {
            setShowPicker(false);
            if (searchParams.get('new') || searchParams.get('profile')) {
              searchParams.delete('new');
              searchParams.delete('profile');
              setSearchParams(searchParams, { replace: true });
            }
          }}
        >
          <div
            className="modal"
            onClick={e => e.stopPropagation()}
            // DEC-98: the picker has its full height from the start (capped by .modal's max-height), so the grid of areas
            // replacing its greyed-out version does not grow the dialog and move it on screen.
            style={{ maxWidth: '960px', width: '90vw', height: '100%' }}
          >
            <div className="modal-header">
              <h2 className="modal-title">New mandate</h2>
              <button
                className="modal-close"
                onClick={() => {
                  setShowPicker(false);
                  if (searchParams.get('new') || searchParams.get('profile')) {
                    searchParams.delete('new');
                    searchParams.delete('profile');
                    setSearchParams(searchParams, { replace: true });
                  }
                }}
              >
                &times;
              </button>
            </div>
            <div className="modal-body">
              <p style={{ color: 'var(--text-tertiary)', fontSize: '0.9rem', marginTop: 0, marginBottom: '1rem' }}>
                What should your agent be able to do? Pick a profile, set limits, then authorize.
              </p>
              <AuthorizePicker onDismiss={() => setShowPicker(false)} preselectProfileId={preselectProfileId} />
            </div>
          </div>
        </div>
      )}

      {/* Mine | Team view tab strip */}
      {isAdmin && (
        <div className="nav-tabs" style={{ marginBottom: '0.5rem' }}>
          <button
            className={`nav-tab${viewTab === 'mine' ? ' active' : ''}`}
            onClick={() => {
              setViewTab('mine');
              setActiveFilter('active');
              setProfileFilter(null);
              setModeFilter(null);
              setExpandedHash(null);
            }}
          >
            Mine
          </button>
          <button
            className={`nav-tab${viewTab === 'team' ? ' active' : ''}`}
            onClick={() => {
              setViewTab('team');
              setActiveFilter('active');
              setProfileFilter(null);
              setModeFilter(null);
              setExpandedHash(null);
            }}
          >
            Team
          </button>
        </div>
      )}

      {/* DEC-98: tabs, counts, filters and the list appear in one go once the mandates are in. */}
      <LoadGate parts={['mandates']}>
      <Gated part="mandates" ready={!loading} skeleton={<MandatesSkeleton />}>
      {/* Status filter tabs */}
      <div className="nav-tabs">
        {filterTabs.map(tab => (
          <button
            key={tab}
            className={`nav-tab${activeFilter === tab ? ' active' : ''}`}
            onClick={() => { setActiveFilter(tab); setProfileFilter(null); setModeFilter(null); }}
          >
            {tab.charAt(0).toUpperCase() + tab.slice(1)} ({counts[tab]})
          </button>
        ))}
      </div>

      {/* Secondary filter row — area pills (§13.3), then the mode */}
      {inTab > 0 && (
        <div className="mandate-filters">
          <AreaFilterPills
            areas={areaOptions}
            selected={profileFilter}
            onSelect={setProfileFilter}
            totalCount={inTab}
          />
          <div className="ftabs" role="tablist" aria-label="Which mode">
            {(['auto', 'review'] as const).map(m => {
              const selected = modeFilter === m;
              return (
                <button
                  key={m}
                  type="button"
                  role="tab"
                  className="ftab"
                  data-testid={`mode-filter-${m}`}
                  aria-selected={selected}
                  onClick={() => setModeFilter(selected ? null : m)}
                >
                  {m === 'auto' ? 'Automatic' : 'Review'}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {loading && activeItems.length === 0 ? (
        // A later load (the Team tab's first fetch): the list's own skeleton, never "No mandates" while loading.
        <MandatesSkeleton />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={'☰'}
          title="No mandates"
          text={activeFilter === 'archived'
            ? 'Nothing archived. Archive an expired or revoked mandate to move it here.'
            : `No ${activeFilter} mandates found.`}
        />
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
          {/* UI spec §13.3 — grouped by area, most mandates first, then name. */}
          {areaGroups.map(areaGroup => (
            <section key={areaGroup.shortId} data-testid="mandate-area" data-area={areaGroup.shortId}>
              <div className="area-group-h">
                <AreaIcon icon={areaGroup.icon} />
                <b>{areaGroup.name}</b>
                <span className="meta">
                  {areaGroup.items.length} mandate{areaGroup.items.length === 1 ? '' : 's'}
                  {toolsForArea(areaGroup.shortId).length > 0 && <> · via {toolsForArea(areaGroup.shortId).join(', ')}</>}
                </span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                {areaGroup.items.map(item => {
                  const teamItem = viewTab === 'team' ? (item as TeamItem) : null;
                  const ownerLabel = teamItem?.owner
                    ? (teamItem.owner.name ?? teamItem.owner.email ?? teamItem.owner.userId)
                    : undefined;
                  return (
                    <AuthCard
                      key={item.authorization_id}
                      item={item}
                      scope={scopeById.get(item.authorization_id)}
                      newerProfile={newerProfileFor(item.profile_id)}
                      area={areaGroup.name}
                      ownerLabel={ownerLabel}
                      isAdmin={isAdmin}
                      {...(viewTab === 'mine' ? mineCardProps : sharedCardProps)}
                    />
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}

      </Gated>
      </LoadGate>

      {/* Step 13, same chain check as End: what this gateway holds back, and the Change screen (Touch ID). */}
      {deviceEnd && (
        <HeldBackHost
          held={heldRaw}
          titles={heldTitles}
          onGiveAgain={(m) => {
            const row = items.find(i => i.authorization_id === m.mandateId);
            if (!row) return;
            // Rules changed: the mandate itself is the one the person gave (its grant verified), carried to the new rules and given
            // again in its place. Any other reason: only what this gateway verified when it was given (mockup v2, never what the
            // server holds now).
            void handleCopy(row, m.reason === 'rules_changed' ? { asEdit: true, toSign: true } : { asEdit: true, gatewayOnly: true });
          }}
          onEnd={(m) => void handleRevoke(m.mandateId)}
        />
      )}
      {changeTarget && (
        <ChangeMandateHost
          authorizationId={changeTarget.id}
          changes={changeTarget.changes}
          onChanged={() => { spClient.resyncGates().catch(() => {}); fetchMineItems(); }}
          onClose={() => setChangeTarget(null)}
        />
      )}

      {endTarget && (
        <EndMandateHost
          authorizationId={endTarget.id}
          profileName={endTarget.name}
          activeUntil={endTarget.until}
          onEnded={() => { setRevokedSet(prev => new Set(prev).add(endTarget.id)); spClient.resyncGates().catch(() => {}); }}
          onClose={() => setEndTarget(null)}
        />
      )}

      {/* Extend Modal */}
      {extendItem && (
        <ExtendAuthModal
          item={extendItem}
          onClose={() => setExtendItem(null)}
          {...(deviceEnd ? { onPickDuration: (ttl: number) => { setChangeTarget({ id: extendItem.authorization_id, changes: { durationHours: ttl / 3600 } }); setExtendItem(null); } } : {})}
          onSuccess={() => {
            setExtendItem(null);
            fetchMineItems();
          }}
        />
      )}
    </div>
  );
}

/** DEC-98: the mandates page greyed out — the filter tabs and two area groups of cards, at the real sizes. */
function MandatesSkeleton() {
  return (
    <SkelArea>
      <div className="nav-tabs" style={{ gap: '1rem' }}>
        {[4.5, 5, 5, 5.5].map((w, i) => <SkelLine key={i} w={`${w}rem`} h="1.1rem" style={{ margin: '0.6rem 0' }} />)}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem', marginTop: '1rem' }} data-testid="mandates-skeleton">
        {[0, 1].map(g => (
          <section key={g}>
            <div className="area-group-h"><SkelLine w="12rem" h="1.1rem" /></div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              <SkelBlock h="6.5rem" radius="0.75rem" />
              <SkelBlock h="6.5rem" radius="0.75rem" />
            </div>
          </section>
        ))}
      </div>
    </SkelArea>
  );
}
