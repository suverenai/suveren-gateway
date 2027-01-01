/**
 * The gateway's side of the shared Mandates page's actions (packages/approval-card/src/pages/mandates): the picker of a new
 * mandate, Edit / Copy (the computer's mandate wizard, pre-filled), Extend, Revoke, and — on a gateway with a device chain — the
 * device-signed End, the Change screen and the cards of what this gateway holds back. Moved here unchanged from the page; the
 * page now only asks for them through the host (`MandatesHost.useActions`).
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { MandateActions, MandateActionsContext, MandateRow } from '@suveren/approval-card/pages-host/mandates/host';
import type { GateContentEntry } from '@suveren/approval-card/types';
import { newestProfileOf, carryBoundsForward, carryContextForward, fitBoundsToProfile } from '@suveren/approval-card/lib/profile-upgrade';
import { spClient } from '../lib/sp-client';
import { useAuth } from '../contexts/AuthContext';
import { deviceClient } from '../lib/device-client';
import { endIsDeviceSigned } from '../lib/end-mandate';
import { AuthorizePicker } from './AuthorizePicker';
import { seedBoundValue } from './BoundsEditor';
import { ExtendAuthModal } from './ExtendAuthModal';
import { EndMandateHost } from './device/EndMandateHost';
import { ChangeMandateHost } from './device/ChangeMandateHost';
import { HeldBackHost, hostHeldReason, isHeldShown, type HeldRaw } from './device/HeldBackHost';

export function useGatewayMandateActions(ctx: MandateActionsContext): MandateActions {
  const { items } = ctx;
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [showPicker, setShowPicker] = useState(() => searchParams.get('new') === '1');
  // `?new=1&profile=<id>` — e.g. the dashboard's first-run card linking
  // straight to Delegation — skips the picker grid (see AuthorizePicker's
  // preselectProfileId). Read once at mount like `new`; AuthorizePicker
  // falls back to the normal grid if the profile can't be preselected.
  const [preselectProfileId] = useState(() => searchParams.get('profile'));
  const { group, groupId, domain: activeDomain, deviceKeysSwitch, access, asHost } = useAuth();
  const [extendItem, setExtendItem] = useState<MandateRow | null>(null);
  const [revokingHash, setRevokingHash] = useState<string | null>(null);
  const [copyingHash, setCopyingHash] = useState<string | null>(null);
  const [deviceEnd, setDeviceEnd] = useState(false);
  // The person's own mandate titles, for the On-hold cards' names (the gateway's verdict list carries none).
  const heldTitles = useMemo(() => new Map(items.filter(i => i.title).map(i => [i.authorization_id, i.title as string] as const)), [items]);
  // What this gateway holds back (its own verdicts). One source for the On-hold cards AND the list: a mandate shown on hold is
  // never also counted or listed as Active (UI shows what this gateway enforces; the maintainer's review of the mockup build, 2026-11-25).
  const [heldRaw, setHeldRaw] = useState<HeldRaw[]>([]);
  const fetchHeld = useCallback(() => {
    if (!deviceEnd) { setHeldRaw([]); return; }
    // No answer says nothing: what was held back stays so, and is asked again. Never an empty list, which would show those as active.
    void spClient.getHeldBack().then(async r => { const list = r ?? (await new Promise(w => setTimeout(w, 3_000)), await spClient.getHeldBack()); if (list) setHeldRaw(list); });
  }, [deviceEnd]);
  useEffect(() => { fetchHeld(); }, [fetchHeld, items]);
  // "Remove from this computer" (C4): which card waits for the gateway's answer; the card goes only when the re-read list no longer has it.
  const [removingId, setRemovingId] = useState<string | null>(null);
  const removeKept = useCallback(async (id: string) => {
    setRemovingId(id);
    try {
      const r = await spClient.removeKeptMandate(id);
      if (!r.ok) console.warn('[Mandates] Remove from this computer refused:', r.code);
      const again = await spClient.getHeldBack();
      // a re-read that fails says nothing: the cards stay as the gateway last listed them
      if (again) setHeldRaw(again);
    } finally { setRemovingId(null); }
  }, []);
  const heldIds = useMemo(() => new Set(heldRaw.filter(h => isHeldShown(hostHeldReason(h))).map(h => h.authorizationId)), [heldRaw]);
  const [changeTarget, setChangeTarget] = useState<{ id: string; changes: Record<string, unknown> } | null>(null);
  const [endTarget, setEndTarget] = useState<{ id: string; name: string; until: string | null } | null>(null);
  // Only a gateway with the switch on, a password session and a set-up device ends mandates by device key; every other gateway keeps today's Revoke.
  useEffect(() => {
    if (!deviceKeysSwitch || access !== 'password') { setDeviceEnd(false); return; }
    let live = true;
    void deviceClient.status().then(r => { if (live) setDeviceEnd(r.ok && endIsDeviceSigned({ deviceKeysSwitch, access }, r.data)); });
    return () => { live = false; };
  }, [deviceKeysSwitch, access]);

  /**
   * Prefill the ceremony wizard from an existing grant. Two modes:
   * - Copy (asEdit=false): plain prefill — a sibling grant.
   * - Edit (asEdit=true): same prefill, plus `agentEditReplaces` so the review
   *   step records lineage AND auto-revokes this grant once the new one is
   *   signed and delivered. Grants are content-immutable (the attestation
   *   signature freezes bounds/scope/intent), so "edit" is always
   *   replace-then-revoke — never mutation.
   */
  const handleCopy = async (item: MandateRow, opts?: { asEdit?: boolean; gatewayOnly?: boolean; toSign?: boolean; giveAgain?: boolean; former?: boolean }) => {
    if (!groupId) {
      alert('No active group; cannot copy mandate.');
      return;
    }
    setCopyingHash(item.authorization_id);
    try {
      const lookupKey = item.authorization_id;
      // Given on a device that was removed since: everything filled in comes from the gateway, which checked each part against what that
      // device signed (never the list's own values); a part it could not check is empty, and the person sets it.
      const former = opts?.former ? await spClient.getGiveAgainContent(lookupKey) : null;
      let entry: GateContentEntry | null = ctx.gateOf(lookupKey) ?? null;
      if (ctx.gateOf(lookupKey) === undefined) {
        entry = await spClient.getGateContent(lookupKey);
      }

      // `gatewayOnly` ("Give again" on a mandate this gateway holds back, e.g. given without the person's touch): the intent and scope
      // are the ones this gateway verified when the mandate was given. Text round 2026-12-31, item 77 (decided B): the old limits and
      // the title are filled in too, for the person to check on the limits page before signing; the mode stays "Review Each Action".
      const bounds = former ? former.bounds ?? {} : Object.fromEntries(
        Object.entries(item.frame).filter(([k]) => k !== 'profile' && k !== 'path')
      );
      const context = former ? former.scope ?? {} : entry?.context ?? {};
      const intent = former ? former.intent ?? '' : entry?.gateContent?.intent ?? '';
      const templateMode: 'automatic' | 'review' =
        opts?.gatewayOnly || item.deferred_commitment_domains.length > 0 ? 'review' : 'automatic';
      const domainForAuth = item.attested_domains[0] || activeDomain || 'owner';
      // Original lifetime (expiry − creation) so the review step prefills the
      // duration the human chose last time, not the profile default.
      const createdMs = Date.parse(item.created_at);
      const expiryMs = item.earliest_expiry ? Date.parse(item.earliest_expiry) : NaN;
      // Give again too (item 77): the old duration, cut to the profile's maximum with the cut shown (the give page's rule, #380).
      const templateTtl = former ? (former.ttlSeconds > 0 ? former.ttlSeconds : undefined) :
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
      const oldProfileId: string = former?.profileId ?? item.profile_id;
      let resolvedProfileId = oldProfileId;
      let resolvedBounds = bounds;
      let resolvedContext = context;
      let upgradedFromProfileId: string | undefined;
      const catalog = await spClient.listProfiles();
      const newest = newestProfileOf(oldProfileId, catalog);
      let signProfile;
      if (newest && newest.id !== oldProfileId) {
        const newProfile = await spClient.getProfile(newest.id);
        resolvedProfileId = newest.id;
        resolvedBounds = carryBoundsForward(bounds, newProfile);
        resolvedContext = carryContextForward(context, newProfile);
        upgradedFromProfileId = oldProfileId;
        signProfile = newProfile;
      } else {
        signProfile = await spClient.getProfile(resolvedProfileId);
      }
      // Item 77: a carried limit the profile does not allow as it was is set to what it allows, and the page says so (never silently).
      const fitted = fitBoundsToProfile(resolvedBounds, signProfile.boundsSchema);
      resolvedBounds = fitted.bounds;
      // A team's hard limit cuts too, said the same way (the limits form would otherwise lower it without a word).
      if (!group?.isPersonal) {
        const config = await spClient.getTeamProfileConfig(groupId, resolvedProfileId).catch(() => null);
        for (const [k, v] of Object.entries(resolvedBounds)) {
          const def = signProfile.boundsSchema?.fields?.[k];
          if (!def) continue;
          const seeded = seedBoundValue(k, def as never, String(v), config);
          if (seeded !== String(v)) {
            const to = typeof v === 'number' ? Number(seeded) : seeded;
            resolvedBounds = { ...resolvedBounds, [k]: to };
            fitted.cuts.push({ field: k, from: v, to, why: 'team_cap' });
          }
        }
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
        boundsCut: fitted.cuts,
        ...(former?.otherThanSeen ? { oldOtherThanSeen: true } : {}),
        ...(former && !former.bounds ? { oldLimitsUnread: true } : {}),
        ...(former && !former.scope ? { oldScopeUnread: true } : {}),
        ...(former && former.intent === null ? { oldIntentUnread: true } : {}),
        // Item 77: Give again keeps the old mandate's title (the person can change it on the give page).
        ...(opts?.giveAgain && item.title ? { templateTitle: item.title } : {}),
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
      ctx.markEnded(authorizationId);
      // Drop the revoked grant from the MCP cache NOW (list-authorizations
      // reflects reality immediately). Best-effort: enforcement is server-side
      // at the receipt gate either way; without this it lingers until re-login.
      spClient.resyncGates().catch(() => {});
      // Refresh team list after admin revoke
      if (ownerLabel && groupId) {
        ctx.reloadTeam();
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to revoke mandate');
    } finally {
      setRevokingHash(null);
    }
  };

  const closePicker = () => {
    setShowPicker(false);
    if (searchParams.get('new') || searchParams.get('profile')) {
      searchParams.delete('new');
      searchParams.delete('profile');
      setSearchParams(searchParams, { replace: true });
    }
  };

  return {
    heldIds,
    endWord: deviceEnd,
    revokingId: revokingHash,
    copyingId: copyingHash,
    onRevoke: (id, ownerLabel, area) => { void handleRevoke(id, ownerLabel, area); },
    onExtend: setExtendItem,
    onCopy: (row, opts) => { void handleCopy(row, opts); },
    headerActions: (
      <button className="btn btn-primary" onClick={() => setShowPicker(true)}>
        + New mandate
      </button>
    ),
    afterHeader: showPicker ? (
      <div
        className="modal-backdrop"
        onClick={closePicker}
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
              onClick={closePicker}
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
    ) : null,
    nodes: (
      <>
        {/* Step 13, same chain check as End: what this gateway holds back, and the Change screen (Touch ID). */}
        {deviceEnd && (
          <HeldBackHost
            held={heldRaw}
            titles={heldTitles}
            server={asHost}
            onGiveAgain={(m) => {
              const row = items.find(i => i.authorization_id === m.mandateId);
              // The list and the cards are read separately: a card whose mandate the list does not have yet asks for the list again.
              if (!row) { ctx.reloadMine(); return; }
              // Rules changed: the mandate itself is the one the person gave (its grant verified), carried to the new rules and given
              // again in its place. Any other reason: only what this gateway verified when it was given (mockup v2, never what the
              // server holds now).
              void handleCopy(row, m.reason === 'rules_changed' ? { asEdit: true, toSign: true, giveAgain: true } : m.reason === 'device_removed' ? { asEdit: true, gatewayOnly: true, giveAgain: true, former: true } : { asEdit: true, gatewayOnly: true, giveAgain: true });
            }}
            onEnd={(m) => void handleRevoke(m.mandateId)}
            onRemove={(m) => void removeKept(m.mandateId)}
            removingId={removingId}
          />
        )}
        {changeTarget && (
          <ChangeMandateHost
            authorizationId={changeTarget.id}
            changes={changeTarget.changes}
            onChanged={() => { spClient.resyncGates().catch(() => {}); ctx.reloadMine(); }}
            onClose={() => setChangeTarget(null)}
          />
        )}

        {endTarget && (
          <EndMandateHost
            authorizationId={endTarget.id}
            profileName={endTarget.name}
            activeUntil={endTarget.until}
            // The On-hold cards are the gateway's own list: read again once it knows the end, so an ended one does not stay.
            onEnded={() => { ctx.markEnded(endTarget.id); void spClient.resyncGates().catch(() => {}).then(fetchHeld); }}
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
              ctx.reloadMine();
            }}
          />
        )}
      </>
    ),
  };
}

