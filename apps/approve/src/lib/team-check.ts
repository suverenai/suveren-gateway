/**
 * What the phone verifies about a COLLEAGUE before it offers a decision on the colleague's request (team approval, slice S3).
 *
 * The proposal's owner is someone else. Nothing the Authority Server says about that person is believed; the phone checks, from the
 * bytes it holds, with hap-core:
 *
 *   1. the OWNER's device chain, from the genesis on, against the head this phone pinned before ({@link chainOfPerson});
 *   2. (in card-checks.ts) the owner's grant of exactly this mandate against that chain, and that this person is named as an approver;
 *   3. the TEAM's signed member list ({@link verifyTeam}), checked the way the gateway checks it (control-plane `team-trust.ts`):
 *        - as a MEMBER: this person's own anchor ("I trust this admin for this team", signed by one of their own devices), the admin's
 *          verified chain, every list version from this phone's pin up, and the members' own leaves, by hap-core `verifyTeamTrust`;
 *        - as the ADMIN: the person has no anchor, their own chain is the root; every version must name them and verify against it.
 *      Which side this person is on is decided by the admin of the version this phone PINNED; before any pin, the server's word only
 *      picks the path to try, and each path verifies against this person's own keys. A wrong claim ends in a refusal.
 *   4. (in card-checks.ts) BOTH this person and the owner are on that verified list.
 *
 * The phone fetches fresh at every check, so a removal the admin signed is seen at the next card (there is no grace window here: the
 * gateway's 5 and 15 minutes do not apply). The lists are always read from version 1 and the leaves of this person and of the owner
 * from the start of the history, whatever the pin says (a leave below the pin is not lost); a leave that cannot be judged because the
 * history is longer than one window is a refusal (`team_list_changed`).
 *
 * TRUST ON FIRST USE: the pins (the highest list version and hash accepted, the owner's chain head, this person's anchor line) live in
 * IndexedDB beside the grant pins and only move up. Until a pin exists nothing can tell a hostile server's older list, older anchor or
 * truncated owner chain from the newest one: the FIRST check of a team on this phone trusts what the server serves (as grant-check.ts does
 * for the first grant). The pins are lost when the app's data is cleared, the account forgotten or the browser evicts the storage; the
 * next check is then a first check again. The card says so (`firstCheck`). The Authority Server cannot lower a pin that exists. Every failure is a reason with its own sentence (texts.ts); nothing is guessed, nothing is cached as
 * a fallback.
 *
 * Known limits (refused on the safe side): a hand-over of the admin role away from this person is not followed (`team_list_changed`);
 * a history of more than 256 list versions cannot be walked from version 1 (`team_list_changed`). Only the leaves of this person and of
 * the owner are read: nobody else's removal changes what this phone decides, and theirs cannot fill a cap.
 */
import {
  verifyChain, verifyTeamTrust, verifyMemberList, verifyLeave, validateAnchor, validateMemberList, memberListHash, anchorHash, checkTeamPin,
  type ChainState, type MemberList, type TeamPin, type TeamTrust,
} from '@hap/core/device-keys';
import type { AsApi } from './as-api';
import { HeadRefusedError, type AccountStore } from './account-store';
import type { DeviceSession } from './session';

/** The reasons this module gives; card-checks.ts carries them on to the card. */
export type TeamReason =
  | 'session_ended' | 'reads_failed'
  | 'owner_chain_unavailable' | 'owner_chain_invalid' | 'owner_chain_changed'
  | 'team_unavailable' | 'team_list_invalid' | 'team_list_changed' | 'team_anchor_missing' | 'you_not_in_team';

export class TeamFailure extends Error {
  constructor(readonly reason: TeamReason) {
    super(reason);
    this.name = 'TeamFailure';
  }
}

/** A person whose own leave decides this check (this person, the owner) with their verified chain. */
export interface Watched { did: string; chain: ChainState }

export interface TeamDeps {
  api: AsApi;
  accounts: AccountStore;
  session: DeviceSession;
  bearer: string;
  /** This person's own verified chain (the open session's) and root DID. */
  own: ChainState;
  ownDid: string;
}

export interface VerifiedTeam {
  /** No pin of this team existed before this check: the server's word was taken as it came (trust on first use). */
  firstCheck: boolean;
  teamId: string;
  adminDid: string;
  version: number;
  hash: string;
  members: { did: string; name: string }[];
}

const MAX_WINDOWS = 32;
const MAX_LEAF_PAGES = 10;
const MAX_ADMINS = 16;
const DID = /^did:key:z[1-9A-HJ-NP-Za-km-z]{20,128}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const codeOf = (e: unknown): string => { const c = (e as { code?: unknown } | null)?.code; return typeof c === 'string' ? c : ''; };
const isDkError = (e: unknown): boolean => e instanceof Error && e.name === 'DeviceKeysError';

/** The Authority Server's answer to a read, as a failure. */
function readFailure(d: TeamDeps, r: { status: number; code: string }, fallback: TeamReason): TeamFailure {
  if (r.status === 401 || r.code === 'SESSION_EXPIRED') { d.session.lost(); return new TeamFailure('session_ended'); }
  return new TeamFailure(fallback);
}

// ─── another person's chain ──────────────────────────────────────────────────────────────

/**
 * A person's device chain, fetched and verified from the genesis on against the head this phone pinned for them, and the pin moved
 * forward. Throws a {@link TeamFailure}: `owner_chain_unavailable` (not reachable, unknown), `owner_chain_changed` (rollback or fork:
 * an alarm, never an update), `owner_chain_invalid`.
 */
export async function chainOfPerson(d: Pick<TeamDeps, 'api' | 'accounts' | 'session' | 'bearer'>, did: string): Promise<ChainState> {
  if (!DID.test(did)) throw new TeamFailure('owner_chain_invalid');
  const got = await d.api.chain(did, d.bearer);
  if (!got.ok) throw readFailure(d as TeamDeps, got, 'owner_chain_unavailable');
  let pin: { seq: number; hash: string } | null;
  try { pin = await d.accounts.chainPin(did); } catch { throw new TeamFailure('reads_failed'); }
  let state: ChainState;
  try {
    state = await verifyChain({ expectedRootDid: did, entries: got.data.entries as never, ...(pin ? { storedHead: pin } : {}) });
  } catch (e) {
    const c = codeOf(e);
    if (c === 'ROLLBACK' || c === 'FORK') throw new TeamFailure('owner_chain_changed');
    throw new TeamFailure('owner_chain_invalid');
  }
  try { await d.accounts.noteChainPin(did, state.head); } catch (e) {
    if (e instanceof HeadRefusedError) throw new TeamFailure('owner_chain_changed');
    // a pin that cannot be written does not fail the check: it was read, and the chain verified against it
  }
  return state;
}

// ─── the team's lists ───────────────────────────────────────────────────────────────────

interface Page {
  adminDid: string | null;
  lists: { list: unknown; sigs: unknown }[];
  truncated: boolean;
  lastVersion: number;
  leaves: { leave: unknown; sig: unknown; memberDid: string }[];
}

/** One window of lists from `from`, and ALL of the leaves of that window (read on with the cursor until the server says it is done). */
async function fetchWindow(d: TeamDeps, teamId: string, from: number): Promise<Page> {
  let first: Record<string, unknown> | null = null;
  const leaves: Page['leaves'] = [];
  let after = 0;
  for (let n = 0; n < MAX_LEAF_PAGES; n++) {
    const r = await d.api.teamTrust(teamId, { from, ...(n > 0 ? { leavesAfter: after } : {}) }, d.bearer);
    if (!r.ok) throw readFailure(d, r, r.status === 404 ? 'team_unavailable' : 'team_unavailable');
    const b = r.data;
    if (!Array.isArray(b.lists) || !Array.isArray(b.leaves)) throw new TeamFailure('team_unavailable');
    if (n === 0) first = b;
    for (const l of b.leaves) {
      if (!isObj(l) || typeof l.member_did !== 'string' || !DID.test(l.member_did)) throw new TeamFailure('team_list_invalid');
      leaves.push({ leave: l.leave, sig: l.sig, memberDid: l.member_did });
    }
    if (b.leaves_truncated !== true) {
      const lists = (first as Record<string, unknown>).lists as unknown[];
      const ok = lists.filter(isObj) as { list: unknown; sigs: unknown }[];
      const versions = ok.map((l) => (isObj(l.list) && typeof l.list.version === 'number' ? l.list.version : 0));
      return {
        adminDid: typeof (first as Record<string, unknown>).admin_did === 'string' ? ((first as Record<string, unknown>).admin_did as string) : null,
        lists: ok, truncated: (first as Record<string, unknown>).truncated === true, lastVersion: versions.length ? Math.max(...versions) : 0, leaves,
      };
    }
    const next = b.leaves_next_after;
    if (typeof next !== 'number' || !Number.isSafeInteger(next) || next <= after) throw new TeamFailure('team_list_invalid');
    after = next;
  }
  throw new TeamFailure('team_list_invalid');
}

/** The chains of the admins that signed a window (and the anchored one, which MUST verify). Another admin whose chain fails leaves its versions unverified. */
async function adminChainsOf(d: TeamDeps, lists: Page['lists'], anchored: string | null): Promise<Record<string, ChainState>> {
  const dids = new Set<string>();
  if (anchored) dids.add(anchored);
  for (const l of lists) {
    if (!isObj(l.list)) continue;
    if (typeof l.list.admin_did === 'string' && DID.test(l.list.admin_did)) dids.add(l.list.admin_did);
    const h = l.list.handover;
    if (isObj(h) && typeof h.admin_did === 'string' && DID.test(h.admin_did)) dids.add(h.admin_did);
    if (dids.size > MAX_ADMINS) throw new TeamFailure('team_list_invalid');
  }
  const out: Record<string, ChainState> = {};
  for (const did of dids) {
    if (did === d.ownDid) { out[did] = d.own; continue; }
    try { out[did] = await chainOfPerson(d, did); } catch (e) {
      if (did === anchored) throw e instanceof TeamFailure && e.reason === 'session_ended' ? e : new TeamFailure('team_list_invalid');
    }
  }
  return out;
}

/** The leaves of the WATCHED people only (this person and the owner), each with that person's verified chain. */
function leavesWithChains(page: Pick<Page, 'leaves'>, watch: Watched[]): { env: { leave: unknown; sig: unknown }; chain: ChainState; memberDid: string }[] {
  const out: { env: { leave: unknown; sig: unknown }; chain: ChainState; memberDid: string }[] = [];
  for (const l of page.leaves) {
    const w = watch.find((x) => x.did === l.memberDid);
    if (w) out.push({ env: { leave: l.leave, sig: l.sig }, chain: w.chain, memberDid: l.memberDid });
  }
  return out;
}

/** Add a window's leaves to what was read before (the same signed leave is kept once). */
function addLeaves(into: Map<string, Page['leaves'][number]>, page: Page): void {
  for (const l of page.leaves) into.set(JSON.stringify([l.leave, l.sig]), l);
}

const toPin = (p: { version: number; hash: string } | null | undefined): TeamPin | null => (p ? { version: p.version, hash: p.hash } : null);

interface Verified { adminDid: string; version: number; hash: string; members: { did: string; name: string }[]; rejected: TeamTrust['rejected']; anchorPin?: TeamPin }

/** hap-core's refusals as the phone's reasons. */
function reasonOf(e: unknown): TeamFailure {
  if (e instanceof TeamFailure) return e;
  if (isDkError(e)) {
    const c = codeOf(e);
    if (c === 'ROLLBACK' || c === 'FORK' || c === 'HISTORY_GAP') return new TeamFailure('team_list_changed');
    if (c === 'NO_TRUST') return new TeamFailure('team_unavailable');
    // verifyTeamTrust: this person's own device is not on the newest verified list (never listed, removed, or left)
    if (c === 'NOT_A_MEMBER') return new TeamFailure('you_not_in_team');
  }
  return new TeamFailure('team_list_invalid');
}

/** A member's check: the anchor, the admin's chain, the lists from the pin up, the leaves. */
async function verifyAsMember(d: TeamDeps, teamId: string, pins: { version: number; hash: string; anchor?: { version: number; hash: string } } | null, watch: Watched[]): Promise<Verified> {
  const a = await d.api.teamAnchor(teamId, d.bearer);
  if (!a.ok) throw readFailure(d, a, 'team_unavailable');
  const env = isObj(a.data) && isObj(a.data.anchor) ? a.data.anchor : null;
  if (!env || !isObj(env.anchor)) throw new TeamFailure('team_anchor_missing');
  const anchor = { anchor: env.anchor, sig: env.sig, check: env.check ?? undefined };
  let anchorAdmin: string | null;
  try { anchorAdmin = validateAnchor(env.anchor).admin_did; } catch { throw new TeamFailure('team_list_invalid'); }
  if (anchorAdmin === null) throw new TeamFailure('team_anchor_missing');

  let pin = toPin(pins);
  // Always from version 1: the server hands over only the leaves of versions from `from` up, and a leave below the pin must not be lost.
  let from = 1;
  const allLeaves = new Map<string, Page['leaves'][number]>();
  for (let round = 0; round < MAX_WINDOWS; round++) {
    const page = await fetchWindow(d, teamId, from);
    addLeaves(allLeaves, page);
    if (page.lists.length === 0) throw new TeamFailure('team_unavailable');
    if (page.truncated && pin && page.lastVersion < pin.version) throw new TeamFailure('team_list_changed');
    const adminChains = await adminChainsOf(d, page.lists, anchorAdmin);
    let trust: TeamTrust;
    const leaves = leavesWithChains({ leaves: [...allLeaves.values()] }, watch);
    try {
      trust = await verifyTeamTrust({
        team_id: teamId, anchor, anchorChain: d.own, anchorPin: toPin(pins?.anchor),
        versions: page.lists, adminChains, pin, leaves,
      });
    } catch (e) {
      throw reasonOf(e);
    }
    // A leave of this person or the owner that hap-core could not place in the history it was given is never ignored.
    if (trust.skipped_leaves.some((k) => k.code === 'HISTORY_GAP')) throw new TeamFailure('team_list_changed');
    if (page.truncated) {
      if (trust.version <= from) throw new TeamFailure('team_list_changed');
      pin = trust.pin;
      from = trust.version;
      continue;
    }
    let anchorPin: TeamPin;
    try { const a2 = validateAnchor(anchor.anchor); anchorPin = { version: a2.version, hash: await anchorHash(a2) }; } catch { throw new TeamFailure('team_list_invalid'); }
    return { adminDid: trust.admin_did, version: trust.version, hash: trust.hash, members: trust.members.map((m) => ({ did: m.did, name: m.name })), rejected: trust.rejected, anchorPin };
  }
  throw new TeamFailure('team_list_changed');
}

/** DIDs whose own verified `leave` applies at `best` (the rule of hap-core's `verifyTeamTrust`, for the admin's walk). */
function appliedLeaves(teamId: string, leavesIn: { env: { leave: unknown; sig: unknown }; chain: ChainState }[], lists: MemberList[], best: MemberList): Promise<Set<string>> {
  return appliedLeavesOf(teamId, leavesIn, lists, best);
}
async function appliedLeavesOf(teamId: string, leavesIn: { env: { leave: unknown; sig: unknown }; chain: ChainState }[], lists: MemberList[], best: MemberList): Promise<Set<string>> {
  const left = new Set<string>();
  for (const l of leavesIn) {
    try {
      const x = await verifyLeave(l.env, { chain: l.chain, expect: { team_id: teamId } });
      if (x.list_version > best.version || x.member_did === best.admin_did) continue;
      let continuous = true;
      for (let v = x.list_version; v <= best.version && continuous; v++) {
        const at = lists.find((m) => m.version === v);
        // A version of the history this walk does not hold: the leave cannot be judged, and it is never ignored.
        if (!at) throw new TeamFailure('team_list_changed');
        if (!at.members.some((m) => m.did === x.member_did)) continuous = false;
      }
      if (continuous) left.add(x.member_did);
    } catch (e) { if (e instanceof TeamFailure) throw e; /* judged alone: a leave that does not verify or apply is skipped */ }
  }
  return left;
}

/**
 * The admin's check. The admin has no anchor: every version in the walk must name this person as admin and verify against this person's
 * own chain (the pin stands in for the re-sign rule). The members' own leaves are applied too (a leaver is honoured nowhere).
 */
async function verifyAsAdmin(d: TeamDeps, teamId: string, pins: { version: number; hash: string } | null, watch: Watched[]): Promise<Verified> {
  let pin = toPin(pins);
  let from = 1;
  const allLeaves = new Map<string, Page['leaves'][number]>();
  for (let round = 0; round < MAX_WINDOWS; round++) {
    const page = await fetchWindow(d, teamId, from);
    addLeaves(allLeaves, page);
    const seen: { list: MemberList; hash: string; env: { list: unknown; sigs: unknown } }[] = [];
    for (const e of page.lists) {
      let list: MemberList;
      try { list = validateMemberList(e.list); } catch { throw new TeamFailure('team_list_invalid'); }
      if (list.team_id !== teamId) throw new TeamFailure('team_list_invalid');
      const hash = await memberListHash(list);
      const last = seen.find((x) => x.list.version === list.version);
      if (last) { if (last.hash !== hash) throw new TeamFailure('team_list_changed'); continue; }
      seen.push({ list, hash, env: e });
    }
    seen.sort((x, y) => x.list.version - y.list.version);
    if (seen.length === 0) throw new TeamFailure('team_unavailable');
    if (seen[0].list.version !== from) throw new TeamFailure('team_list_changed');
    if (pin && from === pin.version && seen[0].hash !== pin.hash) throw new TeamFailure('team_list_changed');

    const strict: boolean[] = [];
    let lastOk = -1;
    let walkError: unknown = null;
    for (let i = 0; i < seen.length; i++) {
      const { list, env: e } = seen[i];
      // A list of another admin is only ever a hand-over this phone does not follow: it ends the walk.
      if (list.admin_did !== d.ownDid) { walkError = new TeamFailure('team_list_changed'); break; }
      if (i > 0 && seen[i - 1].list.version !== list.version - 1) { walkError = new TeamFailure('team_list_changed'); break; }
      const step = i > 0 ? { prev: seen[i - 1].list } : from === 1 ? { prev: null } : { first: true as const };
      try {
        await verifyMemberList(e, { chain: d.own, ...step, pin, linked: false });
        strict[i] = true;
      } catch (err) {
        const next = seen[i + 1];
        if (!next || next.list.prev !== seen[i].hash) { walkError = err; break; }
        try { await verifyMemberList(e, { chain: d.own, ...step, pin, linked: true }); strict[i] = false; } catch (err2) { walkError = err2; break; }
      }
      lastOk = i;
    }
    if (lastOk < 0) throw reasonOf(walkError ?? new TeamFailure('team_unavailable'));
    let accepted = lastOk;
    while (accepted >= 0 && !strict[accepted] && !(pin && seen[accepted].list.version === pin.version && seen[accepted].hash === pin.hash)) accepted--;
    if (accepted < 0) throw reasonOf(walkError);
    const best = seen[accepted];
    try { checkTeamPin(best.list.version, best.hash, pin); } catch (e) { throw reasonOf(e); }

    if (page.truncated) {
      if (best.list.version <= from) throw new TeamFailure('team_list_changed');
      pin = { version: best.list.version, hash: best.hash };
      from = best.list.version;
      continue;
    }
    let rejected: Verified['rejected'] = null;
    if (accepted < lastOk) rejected = { version: seen[accepted + 1].list.version, code: 'NOT_ACTIVE' };
    else if (lastOk + 1 < seen.length) rejected = { version: seen[lastOk + 1].list.version, code: codeOf(walkError) || 'INVALID' };
    const left = await appliedLeaves(teamId, leavesWithChains({ leaves: [...allLeaves.values()] }, watch), seen.slice(0, accepted + 1).map((x) => x.list), best.list);
    return { adminDid: best.list.admin_did, version: best.list.version, hash: best.hash, members: best.list.members.filter((m) => !left.has(m.did)).map((m) => ({ did: m.did, name: m.name })), rejected };
  }
  throw new TeamFailure('team_list_changed');
}

/**
 * The team's verified member list, as this person sees it now. Throws a {@link TeamFailure}. A newer version the server served that does
 * not verify (a removed signer, a foreign admin, a broken signature) is `team_list_changed`: nothing is honoured while it stands.
 */
export async function verifyTeam(d: TeamDeps, teamId: string, owner: Watched): Promise<VerifiedTeam> {
  // The two people whose own leave decides this check; their chains are already verified.
  const watch: Watched[] = [{ did: d.ownDid, chain: d.own }, owner];
  let pins: Awaited<ReturnType<AccountStore['teamPin']>>;
  try { pins = await d.accounts.teamPin(teamId); } catch { throw new TeamFailure('reads_failed'); }
  // The head and the admin only (a `from` above any version): which side this person is on.
  const head = await d.api.teamTrust(teamId, { from: 2147483647, leavesLimit: 1 }, d.bearer);
  if (!head.ok) throw readFailure(d, head, 'team_unavailable');
  // A requester view (no `lists`): this person is not an active member of the team.
  if (!Array.isArray(head.data.lists)) throw new TeamFailure('team_unavailable');
  const headRef = head.data.head;
  if (!isObj(headRef) || typeof headRef.version !== 'number') throw new TeamFailure('team_unavailable');
  // The server's newest version is BELOW what this phone accepted before: a rollback, whatever else it says.
  if (pins && headRef.version < pins.version) throw new TeamFailure('team_list_changed');
  const asAdmin = pins ? pins.admin_did === d.ownDid : head.data.admin_did === d.ownDid;
  let v: Verified;
  try {
    v = asAdmin ? await verifyAsAdmin(d, teamId, pins, watch) : await verifyAsMember(d, teamId, pins, watch);
  } catch (e) { throw reasonOf(e); }
  // A pin that would go down is a rollback or a fork whatever the walk said.
  try {
    await d.accounts.noteTeamPin(teamId, { version: v.version, hash: v.hash, admin_did: v.adminDid, ...(v.anchorPin ? { anchor: v.anchorPin } : pins?.anchor ? { anchor: pins.anchor } : {}) });
  } catch (e) {
    if (e instanceof HeadRefusedError) throw new TeamFailure('team_list_changed');
    // a pin that could not be written does not fail the check
  }
  if (v.rejected) throw new TeamFailure('team_list_changed');
  return { firstCheck: pins === null, teamId, adminDid: v.adminDid, version: v.version, hash: v.hash, members: v.members };
}
