import { BoundsCutNotice } from '../components/BoundsCutNotice';
import type { BoundCut } from '@suveren/approval-card/lib/profile-upgrade';
import { useState, useEffect, useRef } from 'react';
import { LoadGate, Gated, SkelLine, SkelBlock, SkelButton, SkelArea } from '@suveren/approval-card/components/LoadGate';
import { autoTitleUnlessTyped } from '../lib/auto-title';
import { personsWordsOf } from '@suveren/approval-card/lib/create-mandate-prefill';
import { COMMITMENT_LABEL, COMMITMENT_REVIEW, COMMITMENT_AUTOMATIC } from '@suveren/approval-card/lib/commitment-words';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { spClient } from '../lib/sp-client';
import { computeBoundsHashBrowser } from '../lib/frame';
import { StepIndicator, WIZARD_STEP, shownStepNumber } from '../components/StepIndicator';
import { DomainBadge } from '../components/DomainBadge';
import { profileDisplayName } from '@suveren/approval-card/lib/profile-display';
import { offeredCommitModes, settleCommitMode, toProtocolMode } from '../lib/commit-mode';
import { overCapText, shortApproverNames, noApproverCanClear, hardCapSentence } from '../lib/over-cap-text';
import { effectiveCapKind, capViolation } from '../lib/team-caps';
import { scopesOverlap } from '../lib/scope-overlap';
import { formatScopeFieldValue } from '../lib/scope-labels';
import { useSourceManifests } from '@suveren/approval-card/lib/source-manifests';
import { useSimulationMode } from '../hooks/useSimulationMode';
import { hiddenLimitKeys, type ManifestGatingLike } from '@suveren/approval-card/lib/simulation-only-limits';
import { sharedLimitLabel, limitWordsForProfile, type LimitWords } from '@suveren/approval-card/lib/limit-words';
import { humanizeFieldName } from '../components/BoundsEditor';
import { isTeamAdmin, mandateRight } from '../lib/mandate-rights';
import { replacedRevokeProblem } from '../lib/mandate-replace';
import { replacedOutcomeArgs, replacedWithdrawRoute } from '@suveren/approval-card/lib/reject-outcome';
import { computeMandateDiff, type MandateDiff } from '@hap/core/mandate-change';
import { unmetForMandate, atLeastOneSignHint } from '@hap/core/scope-rules';
import { MandateChangeDiff } from '@suveren/approval-card/components/MandateChangeCard';
import type { AgentProfile, AgentBoundsParams, AgentScopeParams } from '@hap/core';
import { effectiveGrantors, MandateSignError, type ProfileConfig } from '../lib/sp-client';
import { useDeviceChain } from '../lib/use-device-chain';
import { useCheckModes } from '../lib/use-check-modes';
import { GivePasswordFooter } from '../components/device/GivePasswordFooter';
import type { CheckSecret } from '../lib/check-secret';
import {
  S13, GiveApprovers, giveBlocked, approverLines, limitRows, limitValueText, scopeLabel, durationText, endDateText, giveErrorText,
  GivePhoneFooter, giveSummaryLine, GiveTouchFooter,
} from '@suveren/approval-card/mandate-screens';
import { useGive, closeReplacedProposal } from '../lib/use-give';
import { DurationField, DURATION_TEXT } from '../components/DurationField';
import { ttlMaxOf, prefillDuration, customFieldFor, exceedsMax, durationLabel } from '../lib/duration-choice';
import { useSpUrl, teamSettingsHref, ENABLE_IN_TEAM_SETTINGS } from '../lib/use-sp-url';

/** Under Commitment, and above the give button, when the profile allows no mode at all. */
const NO_MODE_TEXT = 'This profile allows no commitment mode, so no mandate can be signed under it. Its publisher must fix the profile.';
/** Above the give button when the title field is empty (owner-approved 2026-12-31). */
export const GIVE_TITLE_NEEDED = 'Give this mandate a title.';

/** An existing active grant under the same profile, with its local scope. */
interface ExistingGrant {
  authorizationId: string;
  bounds: Record<string, string | number>;
  context: AgentScopeParams;
  intent: string | null;
}

interface GateData {
  bounds: AgentBoundsParams;
  context: AgentScopeParams;
  /** Discovered display names per context field (value → label). */
  contextLabels?: Record<string, Record<string, string>>;
  gateContent: { intent: string };
  /** The AI's intent, when the form was opened from its proposal (create-mandate-prefill.ts). */
  aiIntent?: string;
}

interface AuthData {
  profileId: string;
  // v0.4: every attestation requires a group_id. AgentNewPage always sets
  // this to the user's active group (personal or team) — so its presence
  // says nothing about team vs personal. Use `isPersonal` for that.
  groupId: string;
  groupName?: string;
  domain: string;
  /** True when groupId is the auto-provisioned personal workspace — the same
   *  flag the AS uses to skip the approver requirement. Absent in snapshots
   *  written before this flag existed; treated as "team" (the safe side —
   *  it can only block a ceremony the AS would refuse anyway, never unblock). */
  isPersonal?: boolean;
  /** Set by Copy/Edit (AuthorizationsPage.handleCopy) when it moved this
   *  mandate to a newer profile version — the original (pinned) profile id,
   *  shown as a one-line notice below so the person sees the move before
   *  signing. Absent for a brand-new mandate, or when the grant being
   *  copied was already on the newest version. */
  upgradedFromProfileId?: string;
}

export function AgentReviewPage() {
  const navigate = useNavigate();
  const { user, activeMembership, activeTeam } = useAuth();
  const spUrl = useSpUrl();
  // Chain accounts only (device keys on, a set-up device): the review step gives the mandate with Touch ID (DEC-80). Everyone else sees today's page.
  const chain = useDeviceChain();
  // A computer without Touch ID gives by typing the unlock password again (no touch note, a password field in the footer).
  const checkModes = useCheckModes(undefined, chain);
  const byPassword = chain && checkModes?.checkWith === 'password';
  const [adminName, setAdminName] = useState('');
  const [approverIds, setApproverIds] = useState<string[]>([]);
  // What the gateway checked (POST /api/mandate/prepare): the plan, the approvers with their confirmation, and any refusal before the touch.
  const [given, setGiven] = useState<{ authorizationId: string; text: string } | null>(null);
  const [authData, setAuthData] = useState<AuthData | null>(null);
  const [gateData, setGateData] = useState<GateData | null>(null);
  const [profile, setProfile] = useState<AgentProfile | null>(null);
  const [profileFailed, setProfileFailed] = useState(false);
  const sourceManifests = useSourceManifests();
  const simulation = useSimulationMode();
  // Review is the DEFAULT commitment mode: the agent proposes, the human
  // approves. Automatic is the deliberate opt-in (or a template's choice).
  const [commitMode, setCommitMode] = useState<'immediate' | 'per-action'>('per-action');
  // 0 = not chosen yet: the person decides how long, unless a template or an AI proposal already says.
  const [ttlSeconds, setTtlSeconds] = useState(0);
  // The profile's ttl.max as the wizard passed it; the loaded profile's own value wins (ttlMaxOf below).
  const [gateTtlMax, setGateTtlMax] = useState<number | null>(null);
  // A prefilled duration (template, copied mandate, AI proposal) above the maximum: the asked one, shown as cut.
  const [ttlCutFrom, setTtlCutFrom] = useState<number | undefined>(undefined);
  // Set once the person picks or types a duration: a late profile load must not replace their choice.
  const durationTouched = useRef(false);
  const [customTtl, setCustomTtl] = useState('');
  const [customTtlUnit, setCustomTtlUnit] = useState<'hours' | 'days'>('hours');
  const [authTitle, setAuthTitle] = useState('');
  const [boundsCut, setBoundsCut] = useState<BoundCut[]>([]);
  // Default ON: "verified by Suveren + your name" only takes effect when the
  // identity is actually verified (otherwise actions stay pseudonymous), so
  // the safe-and-most-useful default is to disclose. Opt-out stays one click.
  const [discloseIdentity, setDiscloseIdentity] = useState(true);
  // The owner's standing choice (Settings): when on, the AS attaches the name
  // whatever this checkbox says, so the checkbox shows it locked on.
  const [alwaysDisclose, setAlwaysDisclose] = useState(false);
  useEffect(() => {
    spClient.getIdentityDisclosure()
      .then(d => setAlwaysDisclose(d.always))
      .catch(() => { /* the AS still applies the standing choice; the box just isn't locked */ });
  }, []);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  // Profile-config + resolved approver display names — surfaced as a Review row
  // so the creator sees who the authority is being shared with before signing.
  const [profileConfig, setProfileConfig] = useState<ProfileConfig | null>(null);
  const [approverNames, setApproverNames] = useState<string[]>([]);
  /** The approvers' bare names for the over-cap sentences (the list shows name and email); name (email) where two share a name. */
  const [approverShortNames, setApproverShortNames] = useState<string[]>([]);
  // Track whether the profile-config fetch has completed so the Approvers
  // row can distinguish "loading" from "no approvers configured".
  const [profileConfigLoaded, setProfileConfigLoaded] = useState(false);
  // Structural-overlap warning: existing active grants under the same profile,
  // enriched with their local context (scope) so we can compare scopes. Context
  // stays local (privacy-blind) — read from the local gate store, never the AS.
  const [existingSameProfile, setExistingSameProfile] = useState<ExistingGrant[]>([]);
  // Duplicate-bounds soft warning: count of existing active grants on this
  // profile whose bounds hash exactly matches the one being created. Since
  // identity is per-ceremony, a duplicate is safe (no silent merge) — but the
  // user usually meant to Extend the existing grant, not mint a twin.
  const [duplicateBoundsCount, setDuplicateBoundsCount] = useState(0);

  /** Start from a duration that came from elsewhere; above `max` it is cut to `max` and the cut is shown. */
  const applyPrefill = (asked: number, max: number | null) => {
    const { seconds, cutFrom } = prefillDuration(asked, max);
    setTtlSeconds(seconds);
    setTtlCutFrom(cutFrom);
    const custom = customFieldFor(seconds);
    setCustomTtl(custom?.text ?? '');
    if (custom) setCustomTtlUnit(custom.unit);
  };

  useEffect(() => {
    const authStored = sessionStorage.getItem('agentAuth');
    const gateStored = sessionStorage.getItem('agentGate');
    if (!authStored || !gateStored) { navigate('/mandates?new=1'); return; }

    const auth: AuthData = JSON.parse(authStored);
    const gate = JSON.parse(gateStored);

    const normalizedGate: GateData = {
      bounds: gate.bounds ?? {},
      context: gate.context ?? {},
      contextLabels: gate.contextLabels ?? undefined,
      gateContent: gate.gateContent,
      ...(typeof gate.aiIntent === 'string' ? { aiIntent: gate.aiIntent } : {}),
    };

    setAuthData(auth);
    setGateData(normalizedGate);
    // Item 77: Give again keeps the old title, and says which carried limits this area does not allow as they were.
    if (typeof gate.templateTitle === 'string' && gate.templateTitle.trim()) setAuthTitle(prev => autoTitleUnlessTyped(prev, gate.templateTitle));
    if (Array.isArray(gate.boundsCut)) setBoundsCut(gate.boundsCut);

    // The profile's maximum as the wizard read it (the loaded profile's own value wins).
    const gateMax = ttlMaxOf(null, gate.ttlConfig);
    setGateTtlMax(gateMax);

    // Commitment mode chosen upstream — by a template (template.mode) or by
    // the grant being copied/edited (its deferred-commitment state). Review
    // is the page default, so only an explicit 'automatic' flips it. Without
    // this read, review-mode templates and edited review grants always landed
    // as "automatic".
    if (gate.templateMode === 'automatic') {
      setCommitMode('immediate');
    } else if (gate.templateMode === 'review') {
      setCommitMode('per-action');
    }

    // Duration chosen upstream — the template's ttl, the copied/edited grant's
    // original lifetime or the AI's proposal. Above the profile max it is cut to
    // the max and the cut is SHOWN (never silently); reflected in the custom
    // input when it isn't one of the preset buttons. The profile's own max is
    // applied again once it loads (applyProfileMax below).
    if (typeof gate.templateTtl === 'number' && gate.templateTtl > 0) {
      applyPrefill(gate.templateTtl, gateMax);
    }

    spClient.getProfile(auth.profileId)
      .then(p => {
        setProfile(p);
        // The loaded profile is the authority on its maximum: re-apply a prefilled duration against it.
        // Only while the person has not chosen a duration themselves: their choice is never overwritten.
        if (typeof gate.templateTtl === 'number' && gate.templateTtl > 0 && !durationTouched.current) applyPrefill(gate.templateTtl, ttlMaxOf(p, gate.ttlConfig));

        // Auto-generate title from profile name + context scope
        if (!authTitle) {
          const shortName = p.name ?? auth.profileId.split('/').pop()?.replace(/@.*$/, '') ?? '';
          const contextParts: string[] = [];
          if (normalizedGate.context && p.scopeSchema) {
            for (const key of p.scopeSchema.keyOrder) {
              const val = normalizedGate.context[key];
              if (val !== undefined && val !== '') {
                const values = String(val).split(',').map(s => s.trim()).filter(Boolean);
                contextParts.push(values.join(', '));
              }
            }
          }
          const title = contextParts.length > 0
            ? `${shortName}: ${contextParts.join(' · ')}`
            : shortName;
          // The profile can arrive after the person typed: never overwrite what they typed (this closure saw the first, empty title).
          setAuthTitle(prev => autoTitleUnlessTyped(prev, title));
        }
      })
      // The review card shows without the profile (as before), never an endless skeleton (DEC-98).
      .catch(() => setProfileFailed(true));

    // Resolve profile-config + approver display names for the Review surface.
    // Mirrors GateWizardPage so the creator sees the same people named both
    // when they author the intent and when they sign.
    if (!auth.isPersonal) {
      Promise.all([
        spClient.getTeamProfileConfig(auth.groupId, auth.profileId).catch(() => null),
        spClient.getGroupById(auth.groupId).catch(() => null),
        spClient.listUsers().catch(() => []),
      ]).then(([config, groupData, users]) => {
        setProfileConfig(config);
        if (config) {
          // Build a userId → display string map. Prefer enriched per-group
          // members (works on freshly-deployed SP), fall back to the global
          // user list (works on older SP deployments — same data, looser
          // privacy scope, but already public via /api/users).
          const map = new Map<string, string>();
          const bare = new Map<string, string>();
          for (const u of users) {
            const label = u.name && u.email ? `${u.name} (${u.email})` : (u.name || u.email || u.id);
            map.set(u.id, label);
            if (u.name) bare.set(u.id, u.name);
          }
          const groupMembers =
            (groupData as { members?: Array<{ userId?: string; id?: string; name?: string; email?: string }> })?.members ?? [];
          for (const m of groupMembers) {
            const id = m.userId ?? m.id;
            if (!id) continue;
            if (m.name && m.email) map.set(id, `${m.name} (${m.email})`);
            else if (m.name) map.set(id, m.name);
            if (m.name) bare.set(id, m.name);
            // else leave whatever listUsers gave us
          }
          const names = (config.approvers ?? []).map(id => map.get(id) ?? id);
          setApproverNames(names);
          setApproverShortNames(shortApproverNames((config.approvers ?? []).map(id => ({ name: bare.get(id), label: map.get(id) ?? id }))));
          setApproverIds(config.approvers ?? []);
          const admin = ((groupData as { members?: Array<{ name?: string; email?: string; role?: string }> })?.members ?? []).find(m => m.role === 'admin');
          if (admin) setAdminName(admin.name || admin.email || '');
        }
      }).finally(() => {
        setProfileConfigLoaded(true);
      });
    } else {
      // Personal mode — no profile-config concept; mark loaded so UI can
      // render the "no approvers" state without spinning.
      setProfileConfigLoaded(true);
    }
  }, [navigate]);

  // Load existing ACTIVE grants under the same profile, with their local scope.
  // Source is the enriched authorizations endpoint — the same active set
  // list-authorizations shows (cache-backed, so no stale gate entries, and each
  // carries its real context). This avoids the fragile join that previously
  // dropped context and made an empty scope read as a wildcard (false overlaps).
  useEffect(() => {
    if (!authData?.profileId) return;
    const profileId = authData.profileId;
    // Edit flow: the grant being replaced must not warn against itself —
    // same bounds/scope as the prefill is the expected starting point.
    const replacesId = sessionStorage.getItem('agentEditReplaces');
    spClient.getEnrichedAuthorizations()
      .then(auths => {
        const grants: ExistingGrant[] = auths
          .filter(a => a.profileId === profileId && a.authorizationId !== replacesId)
          .map(a => ({ authorizationId: a.authorizationId, bounds: a.bounds, context: a.context ?? {}, intent: a.intent }));
        setExistingSameProfile(grants);
      })
      .catch(() => setExistingSameProfile([]));
  }, [authData?.profileId]);

  // Edit / "Change it myself": the differences, recomputed against the signed
  // mandate on every change of the form — what the person is about to sign.
  const [editDiff, setEditDiff] = useState<MandateDiff | null>(null);
  useEffect(() => {
    const replacesId = sessionStorage.getItem('agentEditReplaces');
    if (!replacesId || !profile || !gateData) { setEditDiff(null); return; }
    let cancelled = false;
    spClient.getEnrichedAuthorizations()
      .then(async (auths) => {
        const old = auths.find((a) => a.authorizationId === replacesId);
        if (!old || !old.expiresAt) return;
        const oldProfile = old.profileId === profile.id ? profile : await spClient.getProfile(old.profileId);
        if (cancelled) return;
        const mode = (domains: string[]) => (domains.length > 0 ? 'review' : 'automatic');
        const nowSec = Math.floor(Date.now() / 1000);
        setEditDiff(computeMandateDiff({
          before: { profile: oldProfile, bounds: old.bounds, scope: old.context, intent: old.intent ?? '', mode: mode(old.deferredCommitmentDomains), expiresAt: old.expiresAt },
          after: { profile, bounds: gateData.bounds, scope: gateData.context, intent: gateData.gateContent.intent, mode: toProtocolMode(commitMode), expiresAt: ttlSeconds > 0 ? nowSec + ttlSeconds : old.expiresAt },
        }));
      })
      .catch(() => { if (!cancelled) setEditDiff(null); });
    return () => { cancelled = true; };
  }, [profile, gateData, commitMode, ttlSeconds]);
  const aiIntent = typeof window !== 'undefined' ? sessionStorage.getItem('agentChangeAiIntent') : null;

  // Duplicate-bounds detection: hash the ceremony's bounds and each existing
  // same-profile grant's bounds with the same canonicalization the attest
  // flow uses, then count exact matches. Purely advisory — per-ceremony
  // identity means a twin never merges with the original on the AS.
  // A preset mode (template, edited grant) the profile does not allow falls
  // back to one it does.
  useEffect(() => {
    if (!profile) return;
    const settled = settleCommitMode(commitMode, offeredCommitModes(profile));
    if (settled && settled !== commitMode) setCommitMode(settled);
  }, [profile, commitMode]);

  useEffect(() => {
    if (!gateData || !profile || existingSameProfile.length === 0) {
      setDuplicateBoundsCount(0);
      return;
    }
    let cancelled = false;
    (async () => {
      const current = await computeBoundsHashBrowser(gateData.bounds, profile);
      const hashes = await Promise.all(
        existingSameProfile.map(g => computeBoundsHashBrowser(g.bounds, profile).catch(() => null)),
      );
      if (!cancelled) setDuplicateBoundsCount(hashes.filter(h => h === current).length);
    })().catch(() => { if (!cancelled) setDuplicateBoundsCount(0); });
    return () => { cancelled = true; };
  }, [gateData, profile, existingSameProfile]);

  // The request the give would send, as one object: prepared here (chain gateways) and given from here, so they cannot differ.
  const giveRequest = authData && gateData && authData.groupId && authTitle.trim() && ttlSeconds > 0 && !exceedsMax(ttlSeconds, ttlMaxOf(profile, gateTtlMax === null ? null : { max: gateTtlMax })) ? {
    team: authData.isPersonal ? 'personal' : authData.groupId,
    profile: authData.profileId,
    limits: gateData.bounds as Record<string, string | number>,
    scope: gateData.context as Record<string, string | number>,
    contextLabels: gateData.contextLabels,
    intent: gateData.gateContent.intent,
    mode: toProtocolMode(commitMode),
    ttlSeconds,
    title: authTitle.trim(),
    discloseIdentity,
    replaces: sessionStorage.getItem('agentEditReplaces') || undefined,
  } : null;
  // The one give driver (lib/use-give.ts): the same as the approval card's "Give this mandate".
  const fromProposal = sessionStorage.getItem('agentReplacesProposal') || undefined;
  const driver = useGive(chain ? giveRequest : null, { chain, fromProposal, personsWords: personsWordsOf(gateData?.gateContent.intent ?? '', gateData?.aiIntent ?? aiIntent), userId: user?.id ?? '' });
  const { prepared, prepareError, touchView, phoneGive } = driver;
  // A give under way (chain gateways: the driver; the plain path: `submitting`) locks the form (owner decision 2026-12-30).
  const giveLocked = driver.locked || submitting;
  const setPrepareTick = (_: unknown) => driver.recheck();
  const unconfirmedIds: Set<string> | null = prepared?.team ? new Set(prepared.team.approvers.filter(a => !a.isYou && !a.confirmed).map(a => a.userId)) : prepared ? new Set() : null;

  const handleCommit = async (password?: CheckSecret) => {
    if (!authData || !gateData || !profile || !user) return;
    // Never sign a duration the profile does not allow (the Authority Server would refuse it anyway).
    if (exceedsMax(ttlSeconds, ttlMaxOf(profile, gateTtlMax === null ? null : { max: gateTtlMax }))) return;
    if (!authData.groupId) {
      setError('No active group; cannot create mandate.');
      return;
    }
    // A chain gateway gives with the shared driver (Touch ID, progress, result) — the same as the approval card.
    if (chain) { setError(''); await driver.give(password); return; }
    setSubmitting(true);
    setError('');
    try {
      // Edit flow: this ceremony supersedes an existing grant. Grants are
      // content-immutable (the attestation signature freezes bounds/scope/
      // intent), so "edit" = sign a NEW grant, then revoke the old one below.
      const replacesId = sessionStorage.getItem('agentEditReplaces') || undefined;
      // DL6 "Edit before signing": this ceremony was opened from a pending
      // setup__create_mandate PROPOSAL, not an existing grant — withdrawn
      // (rejected) below only once this signing fully succeeds, never before
      // (decision 6: "nothing is created until the person signs there").
      const replacesProposalId = sessionStorage.getItem('agentReplacesProposal') || undefined;
      // The control plane runs the signing steps (hash, encrypt for the team's
      // approvers, Authority Server, deliver the intent) — the same code as the
      // AI path. A refusal arrives as an error with the reason.
      const { authorizationId, revokeError } = await spClient.signMandate({
        team: authData.isPersonal ? 'personal' : authData.groupId,
        profile: authData.profileId,
        limits: gateData.bounds as Record<string, string | number>,
        scope: gateData.context as Record<string, string | number>,
        contextLabels: gateData.contextLabels,
        intent: gateData.gateContent.intent,
        mode: toProtocolMode(commitMode),
        ttlSeconds,
        title: authTitle.trim(),
        discloseIdentity,
        replaces: replacesId,
        // a chain gateway gives only what it prepared for this page
        ...(chain && prepared ? { planHash: prepared.planHash } : {}),
      });

      // A failed revoke of the old mandate must be told, never swallowed
      // (lib/mandate-ceremony.ts retires it only after the new one is delivered).
      const revokeProblem = replacedRevokeProblem(revokeError);

      // DL6 "Edit before signing": the mandate is signed AND delivered —
      // withdraw the proposal it was opened from, so the two can never both
      // exist (decision 6, "no double"). Best effort, same reasoning as the
      // grant-replace block above: the new mandate is live either way; a
      // proposal left pending here is still visible for manual rejection.
      // RJ2/RJ5: this is not a refusal — the person signed their own version
      // — so it carries outcome `replaced`, not a plain reject (the AI must
      // use the mandate, not retry the proposal's own values).
      // The route depends on the proposal: a review proposal is decided per
      // domain (/resolve), an above-cap one by its approvers (/reject). Using
      // /reject for everything left review proposals PENDING (found live
      // 2026-10-12). A failure is shown, never swallowed.
      const withdrawProblem = replacesProposalId ? await closeReplacedProposal(replacesProposalId, user?.id ?? '') : '';

      sessionStorage.removeItem('agentAuth');
      sessionStorage.removeItem('agentGate');
      sessionStorage.removeItem('agentEditReplaces');
      sessionStorage.removeItem('agentReplacesProposal');
      sessionStorage.removeItem('agentChangeAiIntent');
      if (revokeProblem) {
        // Stay on the page: a mandate the person believes is replaced is still live.
        setError(revokeProblem);
        return;
      }
      if (withdrawProblem) {
        // The mandate is live; only the AI's proposal is still open. Stay on
        // the page and say what to do instead of hiding it.
        setError(`Your mandate is signed and active. The AI's proposal could not be withdrawn (${withdrawProblem}) — reject it under Approvals.`);
        return;
      }
      navigate(`/mandates?highlight=${encodeURIComponent(authorizationId)}`);
    } catch (e) {
      // The refusal is worded for the AI ("duration_hours …, ask the person"); the person gets the page's own sentence.
      if (e instanceof MandateSignError && e.code === 'duration_too_long') {
        const max = ttlMaxOf(profile, gateTtlMax === null ? null : { max: gateTtlMax });
        setError(max !== null ? DURATION_TEXT.tooLong(durationText(ttlSeconds), durationLabel(max)) : DURATION_TEXT.tooLongUnknown(durationText(ttlSeconds)));
        return;
      }
      if (chain && e instanceof MandateSignError) {
        if (e.code === 'approver_identity_unconfirmed' || e.code === 'changed_since_prepare' || e.code === 'prepare_required') setPrepareTick(0);   // look at the plan again
        if (e.code !== 'approver_identity_unconfirmed') setError(giveErrorText({ code: e.code, reason: e.reason, approverNames: (e.approverIds ?? []).map(id => approverNames[approverIds.indexOf(id)] ?? '').filter(Boolean) }));
        return;
      }
      setError(e instanceof Error ? e.message : 'Signing the mandate failed');
    } finally {
      setSubmitting(false);
    }
  };

  // "Give on your phone" (DEC-90) and the Touch ID give: the shared driver.
  const phoneOffered = driver.phoneOffered;
  const handleGiveOnPhone = driver.giveOnPhone;
  const handleStopPhone = driver.stopPhone;
  // Given (here or on the phone): the hand-over keys go, the result stays on screen.
  useEffect(() => {
    if (!driver.givenId || !authData) return;
    for (const k of ['agentAuth', 'agentGate', 'agentEditReplaces', 'agentReplacesProposal', 'agentChangeAiIntent']) sessionStorage.removeItem(k);
    if (driver.error) { setError(driver.error); return; }
    setGiven({ authorizationId: driver.givenId, text: S13.giveDone(profileDisplayName(authData.profileId), endDateText(Date.now(), ttlSeconds)) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [driver.givenId]);
  useEffect(() => { if (driver.error) setError(driver.error); }, [driver.error]);
  // The result replaces the long form: bring the page to its top, so the result card is seen whole below the header
  // (the page kept the form's scroll position, and the card's top sat under the header).
  useEffect(() => { if (given) window.scrollTo({ top: 0, behavior: 'auto' }); }, [given]);

  if (!authData || !gateData) {
    return <GiveSkeleton />;
  }
  if (given) {
    // The gateway's own result stamp (DEC-86/88), then back to the mandate list, where the new mandate is marked.
    return (
      <div className="card av3-card av3-given-alone" style={{ maxWidth: 560 }} data-testid="give-done">
        <GiveTouchFooter view={{ s: 'given' }} onGive={() => {}} onBack={() => {}} onClose={() => navigate(`/mandates?highlight=${encodeURIComponent(given.authorizationId)}`)} />
      </div>
    );
  }

  // Outside simulation, a limit only test-data tools use is not listed; it is still signed.
  const hiddenLimits = hiddenLimitKeys(profile, sourceManifests as ManifestGatingLike[] | undefined, simulation);
  // The review names each limit as the form does (the connector's limit words + the window,
  // else the profile's displayName) — never by its field name (found 2026-11-23: "send_weekly_max 3").
  const limitWords: LimitWords | undefined = profile ? limitWordsForProfile(sourceManifests as never, profile.id) : undefined;
  const limitLabel = (k: string): string => {
    const def = profile?.boundsSchema?.fields?.[k];
    return sharedLimitLabel({ profile, key: k, team: !authData.isPersonal, words: limitWords })?.name
      ?? (def ? humanizeFieldName(k, def as never) : k);
  };
  const boundsEntries = Object.entries(gateData.bounds).filter(([k]) => k !== 'profile' && k !== 'path' && !hiddenLimits.has(k));
  const contextEntries = Object.entries(gateData.context);

  // Pre-compute display strings — keeps all string interpolation out of JSX
  // expression positions to stay clear of edge cases in the esbuild TSX parser.
  const capKeys = profileConfig?.caps != null ? Object.keys(profileConfig.caps) : [];
  const hasCaps = capKeys.length !== 0;
  const approverNamesStr = approverNames.length > 0
    ? approverNames.join(', ')
    : (profileConfig?.approvers ?? []).join(', ');
  // The AS's team authority gate (PROFILE_NOT_ENABLED_FOR_GROUP /
  // OWNER_NOT_APPROVER), same rule as the profile picker — block the button
  // and say why, instead of letting the person sign into a refusal.
  const right = mandateRight({
    isPersonal: authData.isPersonal,
    configLoaded: profileConfigLoaded,
    // TR5 — who may GRANT, not who may approve above cap.
    grantors: profileConfig ? effectiveGrantors(profileConfig) : undefined,
    userId: user?.id,
    profileName: profileDisplayName(authData.profileId),
    teamName: authData.groupName,
    isAdmin: isTeamAdmin(activeTeam, activeMembership, user?.id),
  });
  const blockedByTeamGate = !right.can;
  const giveCaps = Object.entries(profileConfig?.caps ?? {}).map(([k, v]) => ({ label: profile?.boundsSchema?.fields?.[k]?.displayName ?? k, value: limitValueText(profile?.boundsSchema?.fields?.[k], v) }));
  const giveCapText = giveCaps.length === 0 ? null : giveCaps.length === 1 ? giveCaps[0].value : giveCaps.map(c => `${c.label} ${c.value}`).join(', ');
  // Only caps an approver clears count here: a hard cap, an enum cap or a read limit is refused, never routed to anyone.
  const approvalCaps = profileConfig ? Object.entries(profileConfig.caps ?? {}).filter(([k]) => effectiveCapKind(profileConfig, profile?.boundsSchema?.fields?.[k] as never, k) === 'approval') : [];
  // One per-action cap reads as its value ("Above 100 EUR"); one that counts over time (the schema's cumulative bound type) or
  // several read labelled, so a daily total is never read as a per-action amount.
  const capCounts = (k: string): boolean => /^cumulative_/.test(String((profile?.boundsSchema?.fields?.[k] as { boundType?: { kind?: string } } | undefined)?.boundType?.kind ?? ''));
  const approvalCapForm = approvalCaps.length > 1 ? 'several' as const : approvalCaps.length === 1 && capCounts(approvalCaps[0][0]) ? 'one' as const : 'amount' as const;
  const approvalCapText = approvalCaps.length === 0 ? null : approvalCapForm === 'amount'
    ? limitValueText(profile?.boundsSchema?.fields?.[approvalCaps[0][0]], approvalCaps[0][1])
    : approvalCaps.map(([k, v]) => `${limitLabel(k)} ${limitValueText(profile?.boundsSchema?.fields?.[k], v)}`).join(', ');
  // The caps nobody can approve past, labelled: said beside the approval caps (mixed caps), never folded into them.
  const hardCaps = profileConfig ? Object.entries(profileConfig.caps ?? {}).filter(([k]) => effectiveCapKind(profileConfig, profile?.boundsSchema?.fields?.[k] as never, k) !== 'approval') : [];
  const hardCapsText = hardCaps.length === 0 ? null : hardCaps.map(([k, v]) => `${limitLabel(k)} ${limitValueText(profile?.boundsSchema?.fields?.[k], v)}`).join(', ');
  const overCapInput = {
    mode: toProtocolMode(commitMode),
    anyCap: hasCaps,
    approvalCapText,
    approvalCapForm,
    allCapsText: giveCapText,
    hardCapsText,
    hardCapCount: hardCaps.length,
    otherApprovers: (approverShortNames.length === approverIds.length ? approverShortNames : approverNames).filter((_, i) => approverIds[i] !== user?.id),
    approvals: profileConfig?.approvals ?? 1,
  };
  const { subLine: approversSubLine, bottomNote } = overCapText(overCapInput);
  // Nobody can approve above the cap: the approvers' list gets no "must approve first" header (the AS refuses such a ticket).
  const capCannotBeCleared = noApproverCanClear(overCapInput);
  // One statement per page: the approvers row says it (the over-cap sentence, or GiveApprovers' lines) whenever the row shows,
  // also with caps and no approver at all; the note under the button only where the row does not (independent review 2027-01-01).
  const approversRowSaysIt = profileConfigLoaded && right.can;
  const showBottomNote = !authData.isPersonal && bottomNote !== '' && !approversRowSaysIt;
  // A limit of this mandate above a team cap nobody can approve past: the Authority Server refuses the give itself. Blocked here
  // only for the caps this page classifies as hard (team-caps effectiveCapKind, the same rule as the Authority Server's: no
  // approvers, a gatekeeper-enforced field, a choice (enum) field, or a cap stored as hard), compared as the server compares
  // them (number with number, a choice by its order). The server refuses a limit above such a cap on both wires (0.7 checkCaps
  // cap_exceeded, 0.8 checkGroupCeilings GROUP_CAP_EXCEEDED), so a give the server would accept is never blocked. 0.8 also
  // treats cumulative caps and caps nobody can reach as hard; those the page leaves to the server.
  // A gateway with device keys prepares the give in its control plane, which refuses the same limits there (planGrant
  // cap_exceeded, shown as prepared.blocked): the page adds nothing of its own on that path.
  const limitAboveHardCap = !chain && profileConfig ? Object.keys(profileConfig.caps ?? {}).map((k) => {
    const requested = gateData.bounds[k];
    const fieldDef = profile?.boundsSchema?.fields?.[k] as { boundType?: { kind?: string; values?: readonly string[] } } | undefined;
    const v = capViolation(profileConfig, k, fieldDef as never, requested as number | string | undefined);
    if (!v || v.kind !== 'hard') return null;
    const values = fieldDef?.boundType?.kind === 'enum' ? fieldDef.boundType.values ?? [] : [];
    const at = typeof v.cap === 'string' ? values.indexOf(v.cap) : -1;
    const text = (x: string | number) => limitValueText(fieldDef as never, x);
    return {
      label: limitLabel(k), value: text(requested as string | number), cap: text(v.cap),
      opts: {
        ...(at >= 0 ? { allowed: values.slice(at).map(text) } : {}),
        // not listed (simulation-only): the wizard's limits step seeds it at the cap (BoundsEditor seedBoundValue)
        ...(hiddenLimits.has(k) ? { hiddenStep: shownStepNumber(WIZARD_STEP.limits) } : {}),
      },
    };
  }).find((x) => x !== null) ?? null : null;
  const approverBlocked = chain && giveBlocked(approverLines(approverIds.map(id => ({ userId: id, name: id })), unconfirmedIds), user?.id);
  // The profile may allow only some modes (e.g. review only); offer exactly
  // those — the AS refuses any other (commitment_mode_not_allowed).
  const offeredModes = offeredCommitModes(profile);
  const noModeAllowed = offeredModes.length === 0;
  // The profile's `scopeSchema.atLeastOne`: while the limits allow a listed action,
  // one of the group's fields must be filled — the gateway refuses to sign otherwise.
  const atLeastOneUnmet = profile ? unmetForMandate(profile, gateData.context, gateData.bounds) : [];
  // The longest this profile signs; a duration above it is refused on this page, never cut silently.
  const ttlMax = ttlMaxOf(profile, gateTtlMax === null ? null : { max: gateTtlMax });
  const ttlExceedsMax = exceedsMax(ttlSeconds, ttlMax);
  const commitStyleImmediate = {
    flex: 1,
    padding: '0.75rem',
    border: commitMode === 'immediate' ? '2px solid var(--accent)' : '1px solid var(--border)',
    borderRadius: 'var(--radius-md)',
    background: commitMode === 'immediate' ? 'var(--accent-subtle)' : 'var(--bg-elevated)',
    cursor: 'pointer' as const,
    textAlign: 'left' as const,
    fontFamily: 'inherit',
  };
  const commitStylePerAction = {
    flex: 1,
    padding: '0.75rem',
    border: commitMode === 'per-action' ? '2px solid var(--accent)' : '1px solid var(--border)',
    borderRadius: 'var(--radius-md)',
    background: commitMode === 'per-action' ? 'var(--accent-subtle)' : 'var(--bg-elevated)',
    cursor: 'pointer' as const,
    textAlign: 'left' as const,
    fontFamily: 'inherit',
  };

  // ── Structural overlap ────────────────────────────────────────────────────
  // Deterministic and profile-agnostic: two grants overlap iff their context
  // scopes intersect (bounds are magnitudes, not partitions — see
  // scope-overlap.ts). Driven entirely off the profile's context schema, so it
  // works for any profile. Always advisory — never blocks signing. Disjoint
  // scopes produce no warning. Semantic/intent overlap is the on-device AI
  // (Phase 2).
  const contextKeys = profile?.scopeSchema?.keyOrder ?? [];
  const overlappingGrants = existingSameProfile.filter(g =>
    scopesOverlap(contextKeys, gateData.context, g.context),
  );
  const hasOverlap = overlappingGrants.length > 0;
  const overlapProfileName = profileDisplayName(authData.profileId);
  const describeScope = (ctx: AgentScopeParams): string => {
    const vals = Object.values(ctx).map(v => String(v).trim()).filter(Boolean);
    return vals.length > 0 ? vals.join(', ') : 'all (unscoped)';
  };
  const overlapScopes = overlappingGrants.map(g => describeScope(g.context)).join('; ');
  // Copy must match the gateway's ACTUAL selection behaviour (scope-specificity.ts
  // + tool-proxy.ts). Three distinct effects, and they don't all go the same way:
  //   - per-action bounds: the stricter grant fails verification and drops out of
  //     the candidate set, so the more permissive value effectively applies;
  //   - cumulative bounds: each authorization carries its OWN counter, so an
  //     exhausted grant drops out and the overlapping one takes over — the limits
  //     ADD UP rather than the larger one winning;
  //   - commitment mode: selection explicitly prefers an approver
  //     ('fail-safe-approval'), so review is NOT weakened by an automatic twin.
  // The earlier copy said "the more permissive limits effectively apply" for all
  // three — understating the cumulative case and overstating the mode case.
  const giveSummary = giveSummaryLine({ limits: gateData.bounds as Record<string, string | number>, scope: gateData.context, durationSeconds: ttlSeconds, boundsSchema: profile?.boundsSchema as never, scopeSchema: profile?.scopeSchema as never, hidden: hiddenLimits });
  const overlapWarningText = `This grant's scope overlaps an existing grant on ${overlapProfileName} (scoped to: ${overlapScopes}). The agent may act under either. Per-action limits take the more permissive value, and daily limits add together — two grants of 10/day allow 20/day. Approval is not weakened: if either grant requires review, review still applies. Confirm this is intended before authorizing.`;

  const giveDisabled = submitting || limitAboveHardCap !== null || approverBlocked || (chain && (!prepared || !!prepared.blocked)) || !authTitle.trim() || blockedByTeamGate || noModeAllowed || ttlSeconds <= 0 || ttlExceedsMax || atLeastOneUnmet.length > 0;

  // Owner, 2026-12-30: a reason that keeps the give button off is said right above the button too, not only at its
  // field further up (a duration of 372 days left "Give this mandate with Touch ID" off with the reason out of sight).
  // The same sentence as at the field. The refusals of a give (prepare, AS, touch) and the at-least-one hint already
  // sit above the button and are not repeated here.
  const firstUnconfirmed = approverBlocked
    ? approverLines(approverIds.map((id, i) => ({ userId: id, name: approverNames[i] ?? id })), unconfirmedIds).find(a => a.userId !== user?.id && a.state === 'unconfirmed')
    : undefined;
  const giveBlockedReason: string | null =
    blockedByTeamGate ? [right.reason, right.fix].filter(Boolean).join(' ')
    : limitAboveHardCap ? S13.giveLimitAboveHardCap(limitAboveHardCap.label, limitAboveHardCap.value, limitAboveHardCap.cap, limitAboveHardCap.opts)
    : noModeAllowed ? NO_MODE_TEXT
    : firstUnconfirmed ? `${S13.giveUnconfirmedReason(firstUnconfirmed.name, adminName || S13.heldAdminUnknown)} ${S13.giveUnconfirmedStep(adminName || S13.heldAdminUnknown)}`
    : !authTitle.trim() ? GIVE_TITLE_NEEDED
    : ttlSeconds <= 0 ? DURATION_TEXT.needed
    : ttlExceedsMax && ttlMax !== null ? DURATION_TEXT.tooLong(durationText(ttlSeconds), durationLabel(ttlMax))
    : null;

  return (
    <>
      <StepIndicator currentStep={WIZARD_STEP.sign} onStepClick={s => {
        if (s < WIZARD_STEP.sign && !giveLocked) navigate(`/mandates/new/intent?step=${s}`);
      }} disabled={giveLocked} />

      {/* DEC-98: the whole review card appears once the profile and its team rules are in. */}
      <LoadGate parts={['give']}>
      <Gated part="give" ready={(!!profile || profileFailed) && profileConfigLoaded} skeleton={<GiveSkeleton bare />}>
      <div className="card">
        <h3 className="card-title" style={{ marginBottom: '0.25rem' }}>Review &amp; Commit</h3>
        <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginBottom: '1.5rem' }}>
          Review your mandate details before signing.
        </p>
        {chain && giveSummary && <p className="sum-line" data-testid="mandate-summary">{giveSummary}</p>}
        {/* From the press until the give finishes, nothing that is signed can change (owner decision 2026-12-30): every field, choice and
            "edit in step" link below is off. A cancel or a refusal unlocks it with the form as it was. */}
        <fieldset disabled={giveLocked} aria-busy={giveLocked} data-testid="give-form" data-locked={giveLocked ? 'true' : 'false'} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>

        {/* Copy/Edit moved this mandate to a newer profile version — the AS
            refuses to sign a new one under the old version it was pinned to
            (old versions stay listable for history, never issuable again). */}
        {authData.upgradedFromProfileId && profile && (
          <div className="hint-box" role="note" style={{ marginBottom: '1rem' }}>
            <span className="hint-icon" aria-hidden="true">i</span>
            <div className="hint-body">
              Updated to {profileDisplayName(authData.profileId)} {profile.version} — the current version of this profile.
            </div>
          </div>
        )}

        {/* Replacing a signed mandate: the differences, as on the change card. */}
        {editDiff && (
          <div className="info-block" data-testid="edit-diff">
            <MandateChangeDiff diff={editDiff} intentByAi={!!aiIntent && aiIntent === gateData.gateContent.intent} />
          </div>
        )}

        {/* Title — first: it names the decision everything below describes. */}
        <div className="field-editable">
          <div className="field-label"><span className="pen">✎</span> Title</div>
          <input
            type="text"
            className="form-input"
            placeholder={`e.g. ${profileDisplayName(authData.profileId)}: daily operations`}
            value={authTitle}
            onChange={e => setAuthTitle(e.target.value)}
            maxLength={80}
            style={{ fontSize: '0.9rem' }}
          />
          <div style={{ fontSize: '0.7rem', color: 'var(--text-tertiary)', marginTop: '0.25rem' }}>
            A short name to identify this mandate on your dashboard.
          </div>
        </div>

        {/* Commitment mode — Review first and default: the agent proposes,
            the human approves. Automatic is the deliberate opt-in. */}
        <div className="field-editable">
          <div className="field-label"><span className="pen">✎</span> {COMMITMENT_LABEL}</div>
          <div style={{ display: 'flex', gap: '0.75rem' }}>
            {offeredModes.includes('per-action') && (
            <button onClick={() => setCommitMode('per-action')} style={commitStylePerAction}>
              <div style={{ fontWeight: 600, fontSize: '0.85rem', marginBottom: '0.25rem', color: 'var(--text-primary)' }}>{COMMITMENT_REVIEW.title}</div>
              <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                {COMMITMENT_REVIEW.text}
              </div>
            </button>
            )}
            {offeredModes.includes('immediate') && (
            <button onClick={() => setCommitMode('immediate')} style={commitStyleImmediate}>
              <div style={{ fontWeight: 600, fontSize: '0.85rem', marginBottom: '0.25rem', color: 'var(--text-primary)' }}>{COMMITMENT_AUTOMATIC.title}</div>
              <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                {COMMITMENT_AUTOMATIC.text}
              </div>
            </button>
            )}
          </div>
          {offeredModes.length === 1 && (
            <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', marginTop: '0.25rem' }}>
              {offeredModes[0] === 'per-action'
                ? 'This profile only allows review: you approve each action before it runs.'
                : 'This profile only allows automatic mode.'}
            </div>
          )}
          {noModeAllowed && (
            <div className="msg-error" style={{ fontSize: '0.75rem', marginTop: '0.25rem' }}>
              {NO_MODE_TEXT}
            </div>
          )}
        </div>

        {/* Duration: never more than the profile's maximum, never cut silently (lib/duration-choice.ts). */}
        <DurationField
          seconds={ttlSeconds}
          max={ttlMax}
          customText={customTtl}
          customUnit={customTtlUnit}
          cutFrom={ttlCutFrom}
          onPreset={secs => { durationTouched.current = true; setTtlSeconds(secs); setCustomTtl(''); setTtlCutFrom(undefined); }}
          // What the field says is what is signed: an empty or unreadable field is "not chosen" (Sign stays off).
          onCustom={(text, unit, secs) => { durationTouched.current = true; setCustomTtl(text); setCustomTtlUnit(unit); setTtlSeconds(secs); setTtlCutFrom(undefined); }}
        />

        <div className="field-editable">
          <label style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={alwaysDisclose || discloseIdentity}
              disabled={alwaysDisclose}
              onChange={e => setDiscloseIdentity(e.target.checked)}
              style={{ marginTop: '0.15rem' }}
            />
            <span style={{ fontSize: '0.8rem' }}>
              Show my verified name on actions under this mandate
              <div style={{ fontSize: '0.7rem', color: 'var(--text-tertiary)', marginTop: '0.15rem' }}>
                Adds "verified by Suveren" with your name to outgoing content. Takes effect
                only if your identity is verified; otherwise actions stay pseudonymous.
                {alwaysDisclose && ' Always on — you chose this in Settings.'}
              </div>
            </span>
          </label>
        </div>

        {/* ── The record: decisions made in the earlier steps, quiet by design.
              Each block links back to the step that owns it. ── */}
        <div className="info-section-label">What you are signing — set in previous steps</div>

        <div className="info-block">
          <div className="info-head">
            <span className="info-title">Intent</span>
            <button className="info-edit" data-testid="edit-intent" onClick={() => navigate(`/mandates/new/intent?step=${WIZARD_STEP.intent}`)}>edit in step {shownStepNumber(WIZARD_STEP.intent)}</button>
          </div>
          <div style={{ whiteSpace: 'pre-wrap' }}>{gateData.gateContent.intent}</div>
        </div>

        {(!!boundsEntries.length || !!contextEntries.length) && (
          <div className="info-block">
            <div className="info-head">
              <span className="info-title">Scope &amp; Limits</span>
              <button className="info-edit" data-testid="edit-limits" onClick={() => navigate(`/mandates/new/intent?step=${WIZARD_STEP.limits}`)}>edit in step {shownStepNumber(WIZARD_STEP.limits)}</button>
            </div>
            <BoundsCutNotice cuts={boundsCut} profile={profile} current={gateData.bounds as Record<string, string | number>} shown={new Set(boundsEntries.map(([k]) => k))} />
            <dl className="info-kv">
              {chain && prepared && prepared.scope.map(r => (
                <span key={`p-${r.field}`} style={{ display: 'contents' }}><dt>{r.label}</dt><dd>{limitValueText({ unit: r.unit }, r.value)}</dd></span>
              ))}
              {chain && prepared && prepared.bounds.map(r => (
                <span key={`p-${r.field}`} style={{ display: 'contents' }}><dt>{r.label}</dt><dd>{limitValueText({ unit: r.unit }, r.value)}</dd></span>
              ))}
              {!(chain && prepared) && contextEntries.map(([k, v]) => (
                <span key={k} style={{ display: 'contents' }}>
                  <dt>{scopeLabel(k, profile?.scopeSchema)}</dt>
                  <dd>{formatScopeFieldValue(k, v, profile?.scopeSchema?.fields?.[k], sourceManifests, gateData.contextLabels)}</dd>
                </span>
              ))}
              {!(chain && prepared) && boundsEntries.map(([k, v]) => (
                <span key={k} style={{ display: 'contents' }}>
                  <dt>{limitLabel(k)}</dt>
                  <dd>{limitValueText(profile?.boundsSchema?.fields?.[k], v as string | number)}</dd>
                </span>
              ))}
            </dl>
            {limitAboveHardCap && (
              <p role="alert" className="msg-error" data-testid="limit-above-hard-cap" style={{ margin: '0.5rem 0 0' }}>
                {S13.giveLimitAboveHardCap(limitAboveHardCap.label, limitAboveHardCap.value, limitAboveHardCap.cap, limitAboveHardCap.opts)}
              </p>
            )}
          </div>
        )}

        <div className="info-block">
        <div className="info-head">
          <span className="info-title">Authority</span>
        </div>
        <dl className="info-kv">
          <dt>Profile</dt>
          <dd>
            {profileDisplayName(authData.profileId)}
            <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', marginTop: '0.125rem' }}>{authData.profileId}</div>
          </dd>
          {!authData.isPersonal && authData.groupName && (
            <>
              <dt>Team</dt>
              <dd>{authData.groupName}</dd>
            </>
          )}
          {/* Approvers row — always visible in team mode so the creator
              knows whether anyone else can read their intent. Hidden for a
              personal workspace, where approvers are never required. */}
          {!authData.isPersonal && (
            <>
              <dt>Approvers</dt>
              <dd>
                {!profileConfigLoaded ? (
                  <span style={{ color: 'var(--text-tertiary)' }}>Loading…</span>
                ) : !right.can ? (
                  <>
                    <span className="msg-error">
                      {right.code === 'PROFILE_NOT_ENABLED_FOR_GROUP' ? `Not enabled for ${authData.groupName ?? 'this team'}` : 'You cannot give this mandate'}
                    </span>
                    {right.code === 'OWNER_NOT_APPROVER' && <div>{approverNamesStr}</div>}
                    <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', marginTop: '0.125rem' }}>
                      {right.reason} {right.fix}
                    </div>
                    {right.adminCanEnable && teamSettingsHref(spUrl, authData.groupId) && (
                      <a className="btn btn-secondary btn-sm" style={{ marginTop: '0.5rem', textDecoration: 'none' }} href={teamSettingsHref(spUrl, authData.groupId)} target="_blank" rel="noopener noreferrer" data-testid="enable-in-team-settings">
                        {ENABLE_IN_TEAM_SETTINGS}
                      </a>
                    )}
                  </>
                ) : chain && approverIds.length > 0 ? (
                  <GiveApprovers
                    capText={approvalCapText}
                    capForm={approvalCapForm}
                    allCapsText={giveCapText}
                    anyCap={hasCaps}
                    refusedLine={capCannotBeCleared ? approversSubLine : hardCapsText ? hardCapSentence(hardCapsText, hardCaps.length) : undefined}
                    cannotClear={capCannotBeCleared}
                    count={profileConfig?.approvals ?? 1}
                    approvers={approverLines(approverIds.map((id, i) => ({ userId: id, name: approverNames[i] ?? id })), unconfirmedIds)}
                    adminName={adminName || S13.heldAdminUnknown}
                    ownId={user?.id}
                    mode={toProtocolMode(commitMode)}
                  />
                ) : (
                  <>
                    {approverNamesStr}
                    {approversSubLine && (
                      <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', marginTop: '0.125rem' }}>
                        {approversSubLine}
                      </div>
                    )}
                  </>
                )}
              </dd>
            </>
          )}
        </dl>
        </div>

        {/* Duplicate bounds — advisory; the user probably meant to Extend.
            Per-ceremony identity makes a twin harmless on the AS, so this
            never blocks — it just points at the cheaper path. */}
        {duplicateBoundsCount > 0 ? (
          <div style={{
            display: 'flex', gap: '0.625rem',
            padding: '0.75rem 0.875rem', marginBottom: '1.25rem',
            border: '1px dashed var(--border-strong)', borderLeft: '3px dashed var(--text-primary)',
            borderRadius: '0.5rem', background: 'var(--bg-elevated)',
            fontSize: '0.82rem', color: 'var(--text-primary)',
          }}>
            <span aria-hidden="true" style={{ fontWeight: 700 }}>!</span>
            <div>
              <div style={{ fontWeight: 600, marginBottom: '0.2rem' }}>
                Identical limits to an existing grant
              </div>
              <div>
                {duplicateBoundsCount === 1
                  ? `An active grant on ${overlapProfileName} already has exactly these limits.`
                  : `${duplicateBoundsCount} active grants on ${overlapProfileName} already have exactly these limits.`}
                {' '}If you meant to give the existing grant more time, use <strong>Extend</strong> on
                the Mandates page instead — authorizing here creates a separate,
                independent grant with its own intent and usage counters.
              </div>
            </div>
          </div>
        ) : null}

        {/* Structural overlap — advisory; fires only on genuine scope overlap */}
        {hasOverlap ? (
          <div style={{
            display: 'flex', gap: '0.625rem',
            padding: '0.75rem 0.875rem', marginBottom: '1.25rem',
            border: '1px dashed var(--border-strong)', borderLeft: '3px dashed var(--text-primary)',
            borderRadius: '0.5rem', background: 'var(--bg-elevated)',
            fontSize: '0.82rem', color: 'var(--text-primary)',
          }}>
            <span aria-hidden="true" style={{ fontWeight: 700 }}>!</span>
            <div>
              <div style={{ fontWeight: 600, marginBottom: '0.2rem' }}>
                Overlapping scope
              </div>
              <div>{overlapWarningText}</div>
            </div>
          </div>
        ) : null}

        </fieldset>
        {atLeastOneUnmet.length > 0 && profile && (
          <p className="cta-helper" data-testid="at-least-one-needed" style={{ marginBottom: '0.5rem' }}>
            {atLeastOneSignHint(profile, atLeastOneUnmet[0])}
          </p>
        )}

        {chain && prepared?.blocked && prepared.blocked.code !== 'approver_identity_unconfirmed' && !phoneOffered && (
          <p role="alert" data-testid="give-prepare-blocked" className="msg-error">{giveErrorText({ code: prepared.blocked.code, approverNames: driver.blockedNames })}</p>
        )}
        {chain && !prepared && prepareError && <p role="alert" data-testid="give-prepare-error" className="msg-error">{prepareError}</p>}
        {chain && !phoneOffered && !byPassword && prepared?.blocked?.code !== 'no_check_key' && phoneGive.s === 'offered' && (
          <p className="cta-helper" data-testid="give-touch-note" style={{ marginBottom: '0.5rem' }}>
            {S13.giveTouchNote.replace('{area}', profileDisplayName(authData.profileId))}
            {approverBlocked && <> <button type="button" className="info-edit" onClick={() => setPrepareTick(0)}>{S13.heldCheckAgain}</button></>}
          </p>
        )}

        {/* Every refusal of the give sits right above the button that was pressed, never at the top of a long form (owner,
            2026-12-30; GiveTouch.tsx): read out at once (role="alert"), and the button is offered again below it. */}
        {error && <div className="error-message" role="alert" data-testid="give-error">{error}</div>}
        {/* Shown wherever a give button is offered (the phone footer has one in "offered" and "stopped"), and also under an
            older refusal: that one is about the last attempt, this one about why the button is off now. */}
        {giveBlockedReason && giveBlockedReason !== error && (phoneGive.s === 'offered' || phoneGive.s === 'stopped') && (
          <p role="alert" className="msg-error" data-testid="give-blocked-reason" style={{ margin: '0 0 0.5rem' }}>{giveBlockedReason}</p>
        )}

        {phoneOffered || phoneGive.s !== 'offered' ? (
          <div className={phoneGive.s === 'given' ? 'card av3-card av3-given-alone' : 'card av3-card'} data-testid="give-phone-card" style={{ position: 'relative' }}>
            <GivePhoneFooter
              view={phoneGive.s === 'refused' ? { s: 'refused', message: phoneGive.message } : { s: phoneGive.s }}
              keptOnPhone={phoneGive.s === 'stopped' && phoneGive.kept === true}
              holdsOther={prepared?.phoneHoldsOther}
              disabled={!giveRequest || !prepared || approverBlocked || !authTitle.trim() || blockedByTeamGate || noModeAllowed || ttlSeconds <= 0 || ttlExceedsMax || atLeastOneUnmet.length > 0}
              seconds={driver.signedSeconds}
              onGive={() => { void handleGiveOnPhone(); }}
              onStop={handleStopPhone}
              onClose={() => {
                if (phoneGive.s === 'given') { navigate(`/mandates?highlight=${encodeURIComponent(phoneGive.authorizationId)}`); return; }
                if (phoneGive.s === 'offered') { navigate('/mandates/new/intent'); return; }
                driver.resetPhone();
              }}
            />
          </div>
        ) : chain && prepared?.blocked?.code === 'no_check_key' ? (
          // This computer has no key to confirm with and no phone can: no give button that cannot work, the next step instead.
          <div className="card av3-card" style={{ position: 'relative' }}>
            <footer className="av3-foot" data-testid="give-no-check-key">
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                <button type="button" className="btn btn-ghost" onClick={() => navigate('/mandates/new/intent')}>Back</button>
                <Link to="/settings" className="btn btn-primary btn-lg" style={{ flex: 1, textAlign: 'center' }} data-testid="give-no-check-key-settings">{S13.giveNoCheckKeyOpen}</Link>
              </div>
            </footer>
          </div>
        ) : chain && byPassword ? (
          <div className="card av3-card" style={{ position: 'relative' }}>
            <GivePasswordFooter
              view={touchView}
              disabled={submitting || approverBlocked || !prepared || !!prepared.blocked || !authTitle.trim() || blockedByTeamGate || noModeAllowed || ttlSeconds <= 0 || ttlExceedsMax || atLeastOneUnmet.length > 0}
              // A refusal (a wrong password too) shows in the page's error line above, and the footer stays at its offer.
              seconds={driver.signedSeconds}
              onGive={pw => { void handleCommit(pw); }}
              onBack={() => navigate('/mandates/new/intent')}
              onClose={() => {}}
              helloOffered={checkModes?.presenceForPassword === true}
            />
          </div>
        ) : chain ? (
          <div className="card av3-card" style={{ position: 'relative' }}>
            <GiveTouchFooter
              view={touchView}
              disabled={submitting || approverBlocked || !prepared || !!prepared.blocked || !authTitle.trim() || blockedByTeamGate || noModeAllowed || ttlSeconds <= 0 || ttlExceedsMax || atLeastOneUnmet.length > 0}
              seconds={driver.signedSeconds}
              onGive={() => { void handleCommit(); }}
              onBack={() => navigate('/mandates/new/intent')}
              onClose={() => {}}
            />
          </div>
        ) : (
        <div style={{ display: 'flex', gap: '0.5rem' }}>
            <button className="btn btn-ghost" disabled={submitting} onClick={() => navigate('/mandates/new/intent')}>Back</button>
            <button
              className="btn btn-primary btn-lg"
              style={{ flex: 1 }}
              onClick={() => void handleCommit()}
              disabled={giveDisabled}
            >
              {chain ? (submitting ? S13.giveBusy : S13.giveButton) : submitting ? 'Signing...' : commitMode === 'immediate' ? 'Sign mandate' : 'Sign mandate (asks first)'}
            </button>
          </div>
        )}

        {showBottomNote && (
          <div data-testid="give-bottom-note" style={{ marginTop: '1rem', fontSize: '0.75rem', color: 'var(--text-tertiary)', textAlign: 'center' }}>
            {bottomNote}
          </div>
        )}
      </div>
      </Gated>
      </LoadGate>
    </>
  );
}

/** DEC-98: the review card greyed out — title, summary, the detail blocks and the give button, at the real sizes. */
function GiveSkeleton({ bare }: { bare?: boolean }) {
  const card = (
    <div className="card" data-testid="give-skeleton">
      <SkelArea>
        <SkelLine w="35%" h="1.2rem" style={{ marginBottom: '0.5rem' }} />
        <SkelLine w="55%" style={{ marginBottom: '1.5rem' }} />
        <SkelLine w="80%" style={{ marginBottom: '1.25rem' }} />
        <SkelBlock h="6rem" radius="0.75rem" style={{ marginBottom: '0.75rem' }} />
        <SkelBlock h="5rem" radius="0.75rem" style={{ marginBottom: '0.75rem' }} />
        <SkelBlock h="4rem" radius="0.75rem" style={{ marginBottom: '1.5rem' }} />
        <SkelButton full large />
      </SkelArea>
    </div>
  );
  return bare ? card : <>{card}</>;
}

