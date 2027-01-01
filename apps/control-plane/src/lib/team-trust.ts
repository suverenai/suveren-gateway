/**
 * Who is a colleague: the team's signed member list, fetched from the Authority Server and verified HERE with hap-core
 * (DEC-73, design 20.21.2, 20.21.3, 20.21.6; build step 3). The Authority Server only carries; nothing it says about a member is
 * believed unless the admin's device signed it and the verification below holds.
 *
 * The WALK is ONE implementation shared with the phone app: `@suveren/team-trust-walk` (see its header). This file fetches (windows of
 * lists with their leaves, the chains of people), keeps the pin in the sealed slot and words the refusals.
 *
 *   - A person WITH an anchor ("I trust this admin for this team", signed by its own device; a member, or an admin who was a member
 *     before) takes the member path: the walk starts at the first list that admin signed and follows any hand-over the anchored admin
 *     co-signed. A person WITHOUT one whose own DID the server names as admin takes the admin path: its own chain is the root and every
 *     list from the first must be its own. The server's word never picks the path past what the person's own keys then verify.
 *   - The pin (highest version and hash accepted) lives in a sealed vault slot (lib/team-trust-store.ts); the Authority Server cannot
 *     lower it. Rollback, fork, a gap in the history, or a newer version that was refused: nothing is honoured and a warning code
 *     stays for the page. A failed fetch keeps the last verified state for 15 minutes, then refuses.
 *   - A member's own signed leave that does not verify, or whose chain is not available, is no leave and never blocks the list.
 *
 * Every window of lists is read from version 1 (a window holds at most 256 versions); a window's leaves are paged with a cursor
 * (`leaves_next_after`). Nothing is logged but codes.
 *
 * Pure of the vault and the Authority Server: everything it needs comes in through {@link TeamTrustEnv}.
 */

import type { ChainState, MemberList, TeamPin } from '@hap/core/device-keys';
import { listToConfirm, readHistory, verifyAsAdmin, verifyAsAdminByHandover, verifyAsMember, WalkFailure, type ListToConfirm, type WalkEnv, type WalkPage } from '@suveren/team-trust-walk';
import { deviceKeys, isDeviceKeysError, type DeviceKeys } from './device-keys-lazy';
import { BLOCKING_CODES, TeamTrustRefused, type TeamTrustCode, type TeamTrustStore, type VerifiedTeam } from './team-trust-store';

/** How old a verified state may get before it is fetched again (design: every 5 minutes, with the grant re-check). */
export const TEAM_TRUST_REFRESH_SECONDS = 5 * 60;
/** How long the last verified state stays in force when a fetch does not succeed (the same window as grants, 4.4 "Freshness"). */
export const TEAM_TRUST_GRACE_SECONDS = 15 * 60;

/** After a refused or failed run, the next question waits this long before it fetches again. */
export const TEAM_TRUST_RETRY_SECONDS = 30;
/** Pages of leaves read per window (the walk keeps a bounded, deduplicated part of them). Leaves beyond it are not read: they never block a list. */
const MAX_LEAF_PAGES = 10;
const DID = /^did:key:z[1-9A-HJ-NP-Za-km-z]{20,128}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A refusal with a code (the code is all the page needs). */
export class TeamTrustFailure extends Error {
  /** `changed`: this person's own statement is older than, or another than, the one this gateway accepted before (never a case for another path). */
  constructor(readonly code: TeamTrustCode, readonly version?: number, readonly changed = false) {
    super(code);
    this.name = 'TeamTrustFailure';
  }
}

export interface TeamTrustEnv {
  store: TeamTrustStore;
  /** The signed-in person: root DID and the chain this gateway already verified for it (the member's `anchorChain`, the admin's root). */
  ownDid: string;
  own: ChainState;
  /** A GET at the Authority Server as this person. Throws when it cannot be reached. */
  get(path: string): Promise<{ status: number; body: any }>;
  /**
   * Another person's device chain, verified from the genesis on against the head pinned before, and its pin moved forward
   * (lib/mandate-grants.ts `chainOf` and `DevicePinStore.advance`). Throws with a `code` when it does not verify
   * (`chain_rollback`, `chain_fork`, `chain_invalid`, `chain_unknown`, `as_*`).
   */
  chain(did: string): Promise<ChainState>;
  /** Epoch seconds. */
  now(): number;
}

export type RefreshResult =
  | { ok: true; team: VerifiedTeam }
  /** `personal_group`: the team asked for is this person's Personal group (no member list there); nothing was fetched or recorded. */
  | { ok: false; code: TeamTrustCode | 'no_team' | 'personal_group' };

// ─── fetch ────────────────────────────────────────────────────────────────

/** One window of lists from `from`, and the leaves of that window (read on with the cursor, at most {@link MAX_LEAF_PAGES} pages: the rest is not needed to verify the list). */
async function fetchWindow(env: TeamTrustEnv, teamId: string, from: number): Promise<WalkPage> {
  const base = `/api/teams/${encodeURIComponent(teamId)}/trust?from=${from}`;
  let first: any = null;
  const leaves: WalkPage['leaves'] = [];
  let after = 0;
  for (let n = 0; n < MAX_LEAF_PAGES; n++) {
    const r = await env.get(n === 0 ? base : `${base}&leaves_after=${after}`);
    if (r.status === 404) throw new TeamTrustFailure('team_list_missing');
    if (r.status !== 200 || !isObj(r.body) || !Array.isArray(r.body.lists) || !Array.isArray(r.body.leaves)) throw new TeamTrustFailure('team_list_unreachable');
    if (n === 0) first = r.body;
    // A leave of another shape is no leave: skipped, never a reason to refuse the list.
    for (const l of r.body.leaves) if (isObj(l) && typeof l.member_did === 'string' && DID.test(l.member_did)) leaves.push({ leave: l.leave, sig: l.sig, memberDid: l.member_did });
    const nextAfter = r.body.leaves_next_after;
    if (r.body.leaves_truncated !== true || typeof nextAfter !== 'number' || !Number.isSafeInteger(nextAfter) || nextAfter <= after) break;
    after = nextAfter;
  }
  const lists = first.lists.filter(isObj) as { list: unknown; sigs: unknown }[];
  const versions = lists.map(l => (isObj(l.list) && typeof l.list.version === 'number' ? l.list.version : 0));
  return { lists, truncated: first.truncated === true, lastVersion: versions.length ? Math.max(...versions) : 0, leaves };
}

// ─── verify ───────────────────────────────────────────────────────────────

const toPin = (p: { version: number; hash: string } | null): TeamPin | null => (p ? { version: p.version, hash: p.hash } : null);

interface Verified { adminDid: string; version: number; hash: string; members: { did: string; name: string }[]; rejected: { version: number; code: string } | null; anchorPin?: TeamPin; head?: MemberList }

/** What the shared walk needs from this gateway: its own chain and the verified chains of other people (the pins of the chains advance as they are read). */
function walkEnv(env: TeamTrustEnv, dk: DeviceKeys, teamId: string): WalkEnv {
  return {
    dk, teamId, ownDid: env.ownDid, own: env.own, judgeFirst: [env.ownDid],
    adminChain: (did) => env.chain(did),
    leaverChain: async (did) => { try { return await env.chain(did); } catch { return null; } },
  };
}

/** A member's check: this person's own anchor, then the shared walk from the first list of the admin it names. */
async function memberCheck(env: TeamTrustEnv, dk: DeviceKeys, teamId: string, anchorEnv: Record<string, unknown>): Promise<Verified> {
  let anchor;
  try {
    anchor = await dk.verifyAnchor({ anchor: anchorEnv.anchor, sig: anchorEnv.sig, check: anchorEnv.check ?? undefined }, { chain: env.own, pin: toPin(env.store.anchorPin(teamId)), expect: { team_id: teamId } });
  } catch (e) { throw new TeamTrustFailure('team_anchor_invalid', undefined, isDeviceKeysError(e) && (e.code === 'ROLLBACK' || e.code === 'FORK')); }
  if (anchor.admin_did === null) throw new TeamTrustFailure('team_anchor_missing');
  const history = await readHistory(dk, teamId, (from) => fetchWindow(env, teamId, from));
  // Is this anchor NEWER than the one the pinned list was accepted under? Only then did this person decide again, and the walk may start at
  // the anchored admin's latest run above the pin; otherwise it starts at that admin's first run (a former admin never takes the team back alone).
  const priorAnchor = env.store.anchorPin(teamId);
  const v = await verifyAsMember(walkEnv(env, dk, teamId), history, anchor.admin_did, toPin(env.store.pin(teamId)), { anchorNewer: priorAnchor !== null && anchor.version > priorAnchor.version });
  // This person's own signed leave applies: they are no member (and nobody's colleague) any more.
  if (v.left.has(env.ownDid) || !v.members.some(m => m.did === env.ownDid)) throw new TeamTrustFailure('team_not_a_member');   // the list must name this person
  return { adminDid: v.adminDid, version: v.version, hash: v.hash, members: v.members, rejected: v.rejected, head: v.head, anchorPin: { version: anchor.version, hash: await dk.anchorHash(anchor) } };
}

/** The admin's check: no anchor, the own chain is the root (shared walk). */
async function adminCheck(env: TeamTrustEnv, dk: DeviceKeys, teamId: string): Promise<Verified> {
  const history = await readHistory(dk, teamId, (from) => fetchWindow(env, teamId, from));
  const v = await verifyAsAdmin(walkEnv(env, dk, teamId), history, toPin(env.store.pin(teamId)));
  if (v.left.has(env.ownDid)) throw new TeamTrustFailure('team_not_a_member');
  return { adminDid: v.adminDid, version: v.version, hash: v.hash, members: v.members, rejected: v.rejected, head: v.head };
}

/**
 * The admin who GOT the team by a hand-over: their own anchor (to the admin before) no longer verifies, because the device that signed it
 * is gone, and the Authority Server takes no new anchor from an admin. Their own chain is the root from the hand-over on (shared walk).
 */
async function handedAdminCheck(env: TeamTrustEnv, dk: DeviceKeys, teamId: string): Promise<Verified> {
  const history = await readHistory(dk, teamId, (from) => fetchWindow(env, teamId, from));
  const v = await verifyAsAdminByHandover(walkEnv(env, dk, teamId), history, toPin(env.store.pin(teamId)));
  return { adminDid: v.adminDid, version: v.version, hash: v.hash, members: v.members, rejected: v.rejected, head: v.head };
}

/**
 * The newest list of a team this person is the admin of, when the device that signed it is gone, for the admin to confirm in person and
 * sign again (`listToConfirm` in the shared walk says what is checked and what is not). null: nothing to repair. Reads only: nothing is
 * stored, pinned or honoured. Throws a walk failure when anything else is wrong with the list.
 */
export async function listForRepair(env: TeamTrustEnv, teamId: string): Promise<ListToConfirm | null> {
  const dk = await deviceKeys();
  const history = await readHistory(dk, teamId, (from) => fetchWindow(env, teamId, from));
  return listToConfirm(walkEnv(env, dk, teamId), history, toPin(env.store.pin(teamId)));
}

/** hap-core's and this module's failures, as the code the page shows. */
export function codeOfFailure(e: unknown): TeamTrustCode {
  if (e instanceof TeamTrustFailure) return e.code;
  if (e instanceof WalkFailure) {
    switch (e.reason) {
      case 'missing': return 'team_list_missing';
      case 'unavailable': return 'team_list_unreachable';
      case 'fork': return 'team_list_fork';
      case 'gap': return 'team_list_history_gap';
      case 'rollback': return 'team_list_rollback';
      case 'rejected': return 'team_list_rejected';
      case 'anchor_missing': return 'team_anchor_missing';
      case 'admin_chain_invalid': return 'team_admin_chain_invalid';
      default: return 'team_list_invalid';
    }
  }
  if (isDeviceKeysError(e)) {
    switch (e.code) {
      case 'ROLLBACK': return 'team_list_rollback';
      case 'FORK': return 'team_list_fork';
      case 'HISTORY_GAP': return 'team_list_history_gap';
      case 'NOT_A_MEMBER': return 'team_not_a_member';
      case 'NO_TRUST': return 'team_list_missing';
      default: return 'team_list_invalid';
    }
  }
  const code = (e as { code?: unknown })?.code;
  if (typeof code === 'string') {
    // verified chain of the admin (lib/mandate-grants.ts `chainOf`)
    if (code === 'chain_rollback' || code === 'chain_fork' || code === 'chain_invalid' || code === 'head_mismatch') return 'team_admin_chain_invalid';
    if (code === 'chain_unknown') return 'team_admin_chain_invalid';
    if (code.startsWith('as_') || code === 'locked' || code === 'not_signed_in') return 'team_list_unreachable';
  }
  return 'team_list_invalid';
}

// ─── the entry points ─────────────────────────────────────────────────────

/**
 * Fetch and verify ONE team's list (security review 4c: the team is named by the caller, never taken as "the first one the Authority
 * Server lists"). Throws a {@link TeamTrustFailure} / walk failure for a refusal; records nothing itself except a hand-over's pin.
 */
async function verifyTeamNow(env: TeamTrustEnv, dk: DeviceKeys, teamId: string, now: number): Promise<Verified> {
  const { store } = env;
  // (A `from` above any version asks for the head and the admin only.)
  const head = await env.get(`/api/teams/${encodeURIComponent(teamId)}/trust?from=2147483647&leaves_limit=1`);
  if (head.status === 404) throw new TeamTrustFailure('team_list_missing');
  if (head.status !== 200 || !isObj(head.body)) throw new TeamTrustFailure('team_list_unreachable');
  // A requester view (no `lists`): this person is not an active member of the team.
  if (!Array.isArray(head.body.lists)) throw new TeamTrustFailure('team_not_a_member');
  if (head.body.head === null) throw new TeamTrustFailure('team_list_missing');
  // Which path: this person's OWN anchor (their signature, verified against their own chain) makes them a member of the admin it names;
  // without one, only the founding admin (the lists all theirs) can verify. The server's word about who is admin picks nothing.
  const a = await env.get(`/api/teams/${encodeURIComponent(teamId)}/anchor`);
  if (a.status !== 200 || !isObj(a.body)) throw new TeamTrustFailure('team_list_unreachable');
  const anchorEnv = isObj(a.body.anchor) && isObj(a.body.anchor.anchor) ? a.body.anchor : null;
  if (anchorEnv) {
    try { return await memberCheck(env, dk, teamId, anchorEnv); } catch (e) {
      // Only when the anchor itself no longer verifies AND this person is named the admin: their own signatures decide then, not the server's word.
      if (!(e instanceof TeamTrustFailure && e.code === 'team_anchor_invalid' && !e.changed) || head.body.admin_did !== env.ownDid) throw e;
      return handedAdminCheck(env, dk, teamId);
    }
  }
  if (head.body.admin_did === env.ownDid || store.pinnedAdmin(teamId) === env.ownDid) {
    // (An admin this gateway pinned as the admin stays on this path whoever the server now names: the lists then show a valid hand-over or are refused.)
    try { return await adminCheck(env, dk, teamId); } catch (e) {
      if (e instanceof WalkFailure && e.handedOver) {
        // A valid hand-over away from this person: they are a member now. The pin moves to it, and they anchor the new admin themselves.
        try { store.advancePin(teamId, e.handedOver.version, e.handedOver.hash, e.handedOver.adminDid, now); } catch (e2) {
          if (e2 instanceof TeamTrustRefused && (e2.reason === 'rollback' || e2.reason === 'fork')) throw new TeamTrustFailure(e2.reason === 'rollback' ? 'team_list_rollback' : 'team_list_fork');
          throw e2;
        }
      }
      throw e;
    }
  }
  throw new TeamTrustFailure('team_anchor_missing');
}

/**
 * Fetch and verify a team's list now, and record the outcome: a good result moves the pin and replaces the cache; a refusal records
 * its code (a blocking one also drops the cache). Never throws for a refusal. A person in no team: `{ ok: false, code: 'no_team' }`.
 *
 * `teamId` (security review 4c): the team a mandate's owner-signed grant names. Exactly THAT team's list and pin are verified, never
 * another one the Authority Server lists. A Personal group has no list: `personal_group`, nothing recorded. Without `teamId` (the Team
 * page): the team last verified if it is still listed, else the listed teams in turn; a team that answers that this person is no active
 * member there (one they left) is passed over while another one is left to try.
 */
export async function refreshTeamTrust(env: TeamTrustEnv, wantTeam?: string): Promise<RefreshResult> {
  const { store } = env;
  const now = env.now();
  let teamId = '';
  // The team known from the last run: a failure before the team is found again is still recorded against it.
  try { teamId = store.currentTeam() ?? ''; } catch { /* locked: nothing can be recorded, nothing is honoured */ }
  try {
    const dk = await deviceKeys();
    const g = await env.get('/api/groups');
    if (g.status !== 200 || !isObj(g.body) || !Array.isArray(g.body.groups)) throw new TeamTrustFailure('team_list_unreachable');
    const listed = (g.body.groups as unknown[]).filter((x): x is { id: string; isPersonal?: unknown } => isObj(x) && typeof x.id === 'string');
    let candidates: string[];
    if (wantTeam !== undefined) {
      if (listed.some(x => x.id === wantTeam && x.isPersonal === true)) return { ok: false, code: 'personal_group' };
      candidates = [wantTeam];
    } else {
      const teams = listed.filter(x => !x.isPersonal).map(x => x.id);
      if (teams.length === 0) { store.setCurrentTeam(null); store.clearWarning(); return { ok: false, code: 'no_team' }; }
      let cur: string | null = null;
      try { cur = store.currentTeam(); } catch { /* as above */ }
      candidates = cur && teams.includes(cur) ? [cur, ...teams.filter(t => t !== cur)] : teams;
    }

    let v: Verified | null = null;
    for (let k = 0; k < candidates.length && !v; k++) {
      try { v = await verifyTeamNow(env, dk, candidates[k], now); } catch (e) {
        // A team this person is no active member of is passed over while another one is left to try (it records nothing).
        if (k < candidates.length - 1 && e instanceof TeamTrustFailure && e.code === 'team_not_a_member') continue;
        teamId = candidates[k];
        store.setCurrentTeam(teamId);
        throw e;
      }
      teamId = candidates[k];
      store.setCurrentTeam(teamId);
    }
    if (!v) throw new TeamTrustFailure('team_not_a_member');

    const team2: VerifiedTeam = { adminDid: v.adminDid, version: v.version, hash: v.hash, members: v.members, ...(v.head ? { head: v.head } : {}), verifiedAt: now };
    try { store.accept(teamId, team2, v.anchorPin); } catch (e) {
      if (e instanceof TeamTrustRefused && (e.reason === 'rollback' || e.reason === 'fork')) throw new TeamTrustFailure(e.reason === 'rollback' ? 'team_list_rollback' : 'team_list_fork');
      throw e;
    }
    if (v.rejected) {
      store.warn(teamId, 'team_list_rejected', now, v.rejected.version);
      return { ok: false, code: 'team_list_rejected' };
    }
    return { ok: true, team: team2 };
  } catch (e) {
    let code = codeOfFailure(e);
    // A team this gateway already PINNED a list for can never be "without a list" again: that answer is the Authority Server
    // taking the list back (a rollback), never a team that has none. Blocking, and the admin is never offered a second version 1.
    if (code === 'team_list_missing' && teamId) { try { if (store.pin(teamId)) code = 'team_list_rollback'; } catch { code = 'team_list_rollback'; } }
    if (teamId) { try { store.warn(teamId, code, now, e instanceof TeamTrustFailure || e instanceof WalkFailure ? e.version : undefined); } catch { /* the slot cannot be written (locked): nothing is honoured anyway */ } }
    return { ok: false, code };
  }
}

/**
 * The verified team this gateway honours right now: the last verified state, if no blocking warning stands and it is not older than
 * the grace window. Reads only.
 */
export function honouredTeam(store: TeamTrustStore, now: number, teamId?: string): VerifiedTeam | null {
  let v: VerifiedTeam | null;
  try {
    // Asked for a team (the one a mandate's grant names): only that team's verified list is ever the answer (security review 4c).
    if (teamId !== undefined && store.currentTeam() !== teamId) return null;
    const w = store.warning();
    if (w && BLOCKING_CODES.has(w.code)) return null;
    v = store.verified();
  } catch { return null; }
  // A verification stamped in the future (the clock was set back) cannot be aged: it is treated as stale, never as young.
  return v && v.verifiedAt <= now && now - v.verifiedAt <= TEAM_TRUST_GRACE_SECONDS ? v : null;
}

/** Is the last verification younger than the refresh time and without a warning? Then nothing needs fetching. */
export function teamTrustFresh(store: TeamTrustStore, now: number): boolean {
  try {
    const v = store.verified();
    return !!v && v.verifiedAt <= now && now - v.verifiedAt < TEAM_TRUST_REFRESH_SECONDS && store.warning() === null;
  } catch { return false; }
}

/** A refusal was recorded a moment ago: do not ask the Authority Server again for every question while it stands (the page's own refresh still does). */
function recentlyRefused(store: TeamTrustStore, now: number): boolean {
  try { const w = store.warning(); return !!w && now - w.at < TEAM_TRUST_RETRY_SECONDS; } catch { return false; }
}

/** Fetch again when the last verification is older than the refresh time (or there is none), then say what is honoured. */
export async function ensureTeamTrust(env: TeamTrustEnv): Promise<VerifiedTeam | null> {
  if (!teamTrustFresh(env.store, env.now()) && !recentlyRefused(env.store, env.now())) await refreshTeamTrust(env);
  return honouredTeam(env.store, env.now());
}
