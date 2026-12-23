/**
 * TR5 (work-plan "Added 2026-10-14 — Team: permissions, above-cap approval,
 * read limits") — everything ApproverProposalCard needs about the TEAM's
 * current cap configuration for a given above-cap proposal: how many
 * distinct approvals it needs (default 1), who the configured approvers
 * are (by display name), and — when it can be determined from real data —
 * why this specific proposal is above cap at all.
 *
 * Scoped to the viewer's OWN active workspace's groupId (useAuth) — the AS
 * only ever returns an above-cap proposal via `GET /api/proposals?approver=me`
 * when it is scoped to the caller's active workspace group (WS2), so the
 * authorization's own groupId and the viewer's active one are the same
 * group by construction; no separate authorization lookup is needed.
 */
import { useEffect, useState } from 'react';
import { spClient, type Proposal, type ProfileConfig } from './sp-client';
import { effectiveApprovals } from './sp-client';
import { useAuth } from '../contexts/AuthContext';
import { useProfile } from '@suveren/approval-card/lib/profile-cache';
import { findAboveCapViolation, type AboveCapReason } from './team-caps';
import { buildMemberNameMap, buildFormsOf, buildPlainNameMap, namesFor, type MemberLike } from './member-names';

export interface NoteNames {
  plainNameOf: (label: string) => string;
  formsOf: (label: string | undefined) => string[];
  ownerDid: string | null;
}

export interface ApprovalTeamInfo {
  /** Still loading the team config / member names. */
  loading: boolean;
  profileConfig: ProfileConfig | null;
  /** `config.approvals`, defaulted to 1. */
  requiredApprovals: number;
  /** `pendingApprovers`, resolved to display names (falls back to the raw
   *  userId when unresolved) — parallel array to `proposal.pendingApprovers`. */
  approverNames: string[];
  /** userId → display name, for the proposer line. */
  nameOf: (userId: string) => string;
  /** For the "ask for changes" line: the plain name, every form (id, DID) of a person, and the mandate owner's DID (null until known). */
  noteNames: NoteNames;
  /** Why this proposal is above cap — null when it cannot be determined
   *  from real data (see team-caps.ts's `findAboveCapViolation`). */
  aboveCapReason: AboveCapReason | null;
}

/**
 * The count the owner SIGNED (`above_cap_approvals`), for the words "Needs N approvals" only: DISPLAY ONLY, nothing is decided or refused
 * on it. The Authority Server decides a proposal on the newest signed mandate of its authorization (its proposal object names no mandate), so
 * the page reads the newest one too: the same rule, not a guess. `mandateId` is for a caller that knows which mandate counts (tests). An integer of at least 1, else
 * undefined (the team's setting is shown then, as before). This page cannot check a mandate's signature or its owner's grant; the
 * gateway's own decision check (mcp-server device-decisions.ts) is what counts approvals.
 */
export function signedApprovalsFrom(attestations: ReadonlyArray<{ blob?: unknown }> | null | undefined, mandateId?: string): number | undefined {
  let best: { at: number; n: number } | undefined;
  for (const a of attestations ?? []) {
    if (typeof a?.blob !== 'string') continue;
    try {
      const b64 = a.blob.replace(/-/g, '+').replace(/_/g, '/');
      const p = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))).payload as { above_cap_approvals?: unknown; issued_at?: unknown; mandate_id?: unknown } | undefined;
      if (mandateId !== undefined && p?.mandate_id !== mandateId) continue;
      const n = p?.above_cap_approvals;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) continue;
      const at = typeof p?.issued_at === 'number' ? p.issued_at : 0;
      if (!best || at >= best.at) best = { at, n };
    } catch { /* not a mandate blob: names nothing */ }
  }
  return best?.n;
}

/** The DID of the mandate's owner, from the newest signed mandate of the authorization (the one the Authority Server decides on). */
export function ownerDidFrom(attestations: ReadonlyArray<{ blob?: unknown }> | null | undefined): string | null {
  let best: { at: number; did: string } | undefined;
  for (const a of attestations ?? []) {
    if (typeof a?.blob !== 'string') continue;
    try {
      const b64 = a.blob.replace(/-/g, '+').replace(/_/g, '/');
      const p = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))).payload as { mandate_owners?: Array<{ did?: unknown }>; issued_at?: unknown } | undefined;
      const did = p?.mandate_owners?.[0]?.did;
      if (typeof did !== 'string' || !did) continue;
      const at = typeof p?.issued_at === 'number' ? p.issued_at : 0;
      if (!best || at >= best.at) best = { at, did };
    } catch { /* not a mandate blob: names nothing */ }
  }
  return best?.did ?? null;
}

export function useApprovalTeamInfo(proposal: Proposal): ApprovalTeamInfo {
  const { groupId } = useAuth();
  const profile = useProfile(proposal.profileId);
  const [profileConfig, setProfileConfig] = useState<ProfileConfig | null>(null);
  const [nameMap, setNameMap] = useState<Map<string, string>>(new Map());
  const [signedApprovals, setSignedApprovals] = useState<number | undefined>(undefined);
  const [users, setUsers] = useState<MemberLike[]>([]);
  const [plainNames, setPlainNames] = useState<Map<string, string>>(new Map());
  const [ownerDid, setOwnerDid] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let live = true;
    if (!groupId) { setLoading(false); return; }
    setLoading(true);
    Promise.all([
      spClient.getTeamProfileConfig(groupId, proposal.profileId).catch(() => null),
      spClient.getGroupById(groupId).catch(() => null),
      spClient.listUsers().catch(() => []),
      spClient.getAttestations(proposal.authorizationId).catch(() => null),
    ]).then(([config, groupData, users, signed]) => {
      if (!live) return;
      setSignedApprovals(signedApprovalsFrom(signed?.attestations as Array<{ blob?: unknown }> | undefined));
      setOwnerDid(ownerDidFrom(signed?.attestations as Array<{ blob?: unknown }> | undefined));
      setUsers(users);
      setPlainNames(buildPlainNameMap(users, groupData?.members ?? []));
      setProfileConfig(config);
      setNameMap(buildMemberNameMap(users, groupData?.members ?? []));
    }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupId, proposal.profileId, proposal.authorizationId]);

  // The count the owner signed decides the proposal (v0.8); the team's setting of the day only where no mandate says it.
  const requiredApprovals = signedApprovals ?? effectiveApprovals(profileConfig ?? { approvers: [] });
  const approverNames = namesFor(proposal.pendingApprovers ?? [], nameMap);
  const nameOf = (userId: string): string => nameMap.get(userId) ?? userId;

  const aboveCapReason =
    profileConfig && profile?.boundsSchema?.fields
      ? findAboveCapViolation(proposal.executionContext, profileConfig, profile.boundsSchema.fields)
      : null;

  const formsOf = buildFormsOf(users);
  const noteNames: NoteNames = { plainNameOf: (label) => plainNames.get(label) ?? label, formsOf, ownerDid };

  return { loading, profileConfig, requiredApprovals, approverNames, nameOf, noteNames, aboveCapReason };
}
