/**
 * What the phone verifies about a COLLEAGUE before it offers a decision on the colleague's request (team approval, slice S3).
 *
 * The proposal's owner is someone else. Nothing the Authority Server says about that person is believed; the phone checks, from the
 * bytes it holds, with hap-core:
 *
 *   1. the OWNER's device chain, from the genesis on, against the head this phone pinned before ({@link chainOfPerson});
 *   2. (in card-checks.ts) the owner's grant of exactly this mandate against that chain, and that this person is named as an approver;
 *   3. the TEAM's signed member list ({@link verifyTeam}), walked here with hap-core's `verifyMemberList` (the same rules the gateway applies, control-plane `team-trust.ts`):
 *        - with an ANCHOR (a member, or an admin who was a member before): this person's own signed "I trust this admin for this team"; the
 *          walk starts at the first list that admin signed and follows any hand-over the anchored admin co-signed;
 *        - without one, the FOUNDING ADMIN: their own chain is the root and every list from their first one must be theirs. When the admin
 *          handed over away from them they are a member now and must anchor the new admin themselves: `team_anchor_missing`;
 *        - with neither: `team_anchor_missing`. The server's word never picks the path.
 *   4. (in card-checks.ts) BOTH this person and the owner are on that verified list.
 *
 * The phone fetches fresh at every check, so a removal the admin signed is seen at the next card (there is no grace window here: the
 * gateway's 5 and 15 minutes do not apply). ALL windows of lists are read from version 1 (the server serves 256 versions at a time) and
 * the leaves of this person and of the owner from all of them. The pin is applied to the final head only. Lists below the walk's start
 * (before an anchored admin's first list, e.g. before a hand-over) are trusted only through the hash chain up to a verified list, and a
 * leave naming such a version is judged on them: it applies when the member stays listed in every version from there to the accepted one.
 *
 * TRUST ON FIRST USE: the pins (the highest list version and hash accepted, the owner's chain head, this person's anchor line) live in
 * IndexedDB beside the grant pins and only move up. Until a pin exists nothing can tell a hostile server's older list, older anchor or
 * truncated owner chain from the newest one: the FIRST check of a team on this phone trusts what the server serves (as grant-check.ts does
 * for the first grant). The pins are lost when the app's data is cleared, the account forgotten or the browser evicts the storage; the
 * next check is then a first check again. The card says so (`firstCheck`). The Authority Server cannot lower a pin that exists. Every failure is a reason with its own sentence (texts.ts); nothing is guessed, nothing is cached as
 * a fallback.
 *
 * Known limits (refused on the safe side): more than 32 windows (8192 versions) or more than 16 admins in one history is
 * `team_list_changed` / `team_list_invalid`. Only the leaves of this person and of the owner are read: nobody else's removal changes
 * what this phone decides, and theirs cannot fill a cap.
 */
import {
  verifyChain, verifyAnchor, verifyMemberList, verifyLeave, validateMemberList, memberListHash, anchorHash, checkTeamPin,
  type ChainState, type MemberList, type TeamPin,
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

interface Entry { list: MemberList; hash: string; env: { list: unknown; sigs: unknown } }
interface Verified { adminDid: string; version: number; hash: string; members: { did: string; name: string }[]; rejected: { version: number; code: string } | null; anchorPin?: TeamPin }

/** hap-core's refusals as the phone's reasons. */
function reasonOf(e: unknown): TeamFailure {
  if (e instanceof TeamFailure) return e;
  if (isDkError(e)) {
    const c = codeOf(e);
    if (c === 'ROLLBACK' || c === 'FORK' || c === 'HISTORY_GAP') return new TeamFailure('team_list_changed');
    if (c === 'NO_TRUST') return new TeamFailure('team_unavailable');
  }
  return new TeamFailure('team_list_invalid');
}

/**
 * EVERY window of lists from version 1 to the head (the server serves at most 256 versions per window), and the leaves of this person and
 * the owner from all of them. The versions must be contiguous from 1. Nothing is trusted yet: the walk verifies, and the hash chain below
 * the walk's start is checked after it.
 */
async function readHistory(d: TeamDeps, teamId: string): Promise<{ seen: Entry[]; leaves: Map<string, Page['leaves'][number]> }> {
  const byVersion = new Map<number, Entry>();
  const leaves = new Map<string, Page['leaves'][number]>();
  let from = 1;
  for (let round = 0; ; round++) {
    if (round >= MAX_WINDOWS) throw new TeamFailure('team_list_changed');
    const page = await fetchWindow(d, teamId, from);
    addLeaves(leaves, page);
    if (page.lists.length === 0) throw new TeamFailure('team_unavailable');
    for (const e of page.lists) {
      let list: MemberList;
      try { list = validateMemberList(e.list); } catch { throw new TeamFailure('team_list_invalid'); }
      if (list.team_id !== teamId) throw new TeamFailure('team_list_invalid');
      const hash = await memberListHash(list);
      const had = byVersion.get(list.version);
      if (had) { if (had.hash !== hash) throw new TeamFailure('team_list_changed'); continue; }
      byVersion.set(list.version, { list, hash, env: e });
    }
    if (!page.truncated) break;
    if (page.lastVersion < from) throw new TeamFailure('team_list_changed');
    from = page.lastVersion + 1;
  }
  const seen = [...byVersion.values()].sort((x, y) => x.list.version - y.list.version);
  if (seen.some((x, i) => x.list.version !== i + 1)) throw new TeamFailure('team_list_changed');
  return { seen, leaves };
}

/**
 * Walk the lists upward from `start`: each verifies against its predecessor with its own admin's chain (a change of admin needs the
 * old and the new admin; the `start` list is the one this person's anchor, or own signature, vouches for). A list a later one hash-links
 * to may have a signer removed since (it is endorsed by the later list); the newest accepted one must be strictly valid or be the pin.
 * `only`: a list of another admin ends the walk with the reason that fits (admin path: this person handed over, or something is wrong).
 */
async function walk(d: TeamDeps, seen: Entry[], start: number, chains: Record<string, ChainState>, pin: TeamPin | null, only: string | null): Promise<{ accepted: number; rejected: Verified['rejected'] }> {
  const strict: boolean[] = [];
  let lastOk = start - 1;
  let walkError: unknown = null;
  for (let i = start; i < seen.length; i++) {
    const { list, env } = seen[i];
    if (only !== null && list.admin_did !== only) {
      // The admin handed over away from this person: they are a member now and must anchor the new admin themselves (a person's act).
      throw new TeamFailure(list.handover?.admin_did === only ? 'team_anchor_missing' : 'team_list_changed');
    }
    const chain = chains[list.admin_did];
    const oldChain = list.handover ? chains[list.handover.admin_did] : undefined;
    if (!chain || (list.handover && !oldChain)) { walkError = new TeamFailure('team_list_invalid'); break; }
    const step = i > 0 ? { prev: seen[i - 1].list } : { prev: null };
    const base = { chain, ...(oldChain ? { oldAdminChain: oldChain } : {}), ...step, anchored: i === start, ...(pin ? { pin } : {}) };
    try {
      await verifyMemberList(env, { ...base, linked: false });
      strict[i] = true;
    } catch (err) {
      const next = seen[i + 1];
      if (!next || next.list.prev !== seen[i].hash) { walkError = err; break; }
      try { await verifyMemberList(env, { ...base, linked: true }); strict[i] = false; } catch (err2) { walkError = err2; break; }
    }
    lastOk = i;
  }
  if (lastOk < start) throw reasonOf(walkError ?? new TeamFailure('team_unavailable'));
  let accepted = lastOk;
  while (accepted >= start && !strict[accepted] && !(pin && seen[accepted].list.version === pin.version && seen[accepted].hash === pin.hash)) accepted--;
  if (accepted < start) throw reasonOf(walkError);
  let rejected: Verified['rejected'] = null;
  if (accepted < lastOk) rejected = { version: seen[accepted + 1].list.version, code: 'NOT_ACTIVE' };
  else if (lastOk + 1 < seen.length) rejected = { version: seen[lastOk + 1].list.version, code: codeOf(walkError) || 'INVALID' };
  return { accepted, rejected };
}

/**
 * What the verified walk leaves: the pin rules, the hash chain below the walk's start (so a list the walk did not sign-check is still the
 * one the verified list was made on), and the leaves of this person and the owner, judged over ALL versions held (a leave below the start
 * or below the pin is judged too: it applies when the member stays listed in every version from there to the accepted one).
 */
async function conclude(teamId: string, seen: Entry[], accepted: number, pin: TeamPin | null, watch: Watched[], leaves: Map<string, Page['leaves'][number]>): Promise<{ best: Entry; left: Set<string> }> {
  const best = seen[accepted];
  for (let i = 1; i <= accepted; i++) if (seen[i].list.prev !== seen[i - 1].hash) throw new TeamFailure('team_list_changed');
  if (pin) {
    try { checkTeamPin(best.list.version, best.hash, pin); } catch (e) { throw reasonOf(e); }
    const at = seen[pin.version - 1];
    if (!at || at.hash !== pin.hash) throw new TeamFailure('team_list_changed');
  }
  const left = new Set<string>();
  for (const l of leaves.values()) {
    const w = watch.find((x) => x.did === l.memberDid);
    if (!w) continue;
    let x;
    try { x = await verifyLeave({ leave: l.leave, sig: l.sig }, { chain: w.chain, expect: { team_id: teamId } }); } catch { continue; /* a leave that does not verify is not one */ }
    if (x.list_version > best.list.version || x.member_did === best.list.admin_did) continue;
    let continuous = true;
    for (let v = x.list_version; v <= best.list.version && continuous; v++) if (!seen[v - 1].list.members.some((m) => m.did === x.member_did)) continuous = false;
    if (continuous) left.add(x.member_did);
  }
  return { best, left };
}

const membersOf = (best: Entry, left: Set<string>) => best.list.members.filter((m) => !left.has(m.did)).map((m) => ({ did: m.did, name: m.name }));

/** A member's check: this person's own anchor names the admin; the walk starts at the first list that admin signed. */
async function verifyAsMember(d: TeamDeps, teamId: string, pins: Awaited<ReturnType<AccountStore['teamPin']>>, watch: Watched[], anchorEnv: Record<string, unknown>): Promise<Verified> {
  let anchor;
  try { anchor = await verifyAnchor({ anchor: anchorEnv.anchor, sig: anchorEnv.sig, check: anchorEnv.check ?? undefined }, { chain: d.own, pin: toPin(pins?.anchor), expect: { team_id: teamId } }); } catch (e) { throw reasonOf(e); }
  if (anchor.admin_did === null) throw new TeamFailure('team_anchor_missing');
  const { seen, leaves } = await readHistory(d, teamId);
  const start = seen.findIndex((x) => x.list.admin_did === anchor.admin_did);
  if (start < 0) throw new TeamFailure('team_unavailable');
  const chains = await adminChainsOf(d, seen.map((x) => x.env), anchor.admin_did);
  const pin = toPin(pins);
  const { accepted, rejected } = await walk(d, seen, start, chains, pin, null);
  const { best, left } = await conclude(teamId, seen, accepted, pin, watch, leaves);
  return { adminDid: best.list.admin_did, version: best.list.version, hash: best.hash, members: membersOf(best, left), rejected, anchorPin: { version: anchor.version, hash: await anchorHash(anchor) } };
}

/** The admin's check: no anchor, the own chain is the root. The walk starts at the first list this person signed and ends with the last of theirs. */
async function verifyAsAdmin(d: TeamDeps, teamId: string, pins: Awaited<ReturnType<AccountStore['teamPin']>>, watch: Watched[]): Promise<Verified> {
  const { seen, leaves } = await readHistory(d, teamId);
  const start = seen.findIndex((x) => x.list.admin_did === d.ownDid);
  if (start < 0) throw new TeamFailure('team_anchor_missing');
  const chains = await adminChainsOf(d, seen.map((x) => x.env), d.ownDid);
  const pin = toPin(pins);
  const { accepted, rejected } = await walk(d, seen, start, chains, pin, d.ownDid);
  const { best, left } = await conclude(teamId, seen, accepted, pin, watch, leaves);
  return { adminDid: best.list.admin_did, version: best.list.version, hash: best.hash, members: membersOf(best, left), rejected };
}

/**
 * The team's verified member list, as this person sees it now. Throws a {@link TeamFailure}. A newer version the server served that does
 * not verify (a removed signer, a foreign admin, a broken signature) is `team_list_changed`: nothing is honoured while it stands.
 *
 * Which path: a person with an anchor (a member, or an admin who was a member before) follows it, through any hand-over the anchored
 * admin co-signed; a person without one is the founding admin (the lists must be theirs) or has no anchor yet (`team_anchor_missing`).
 * The server's word never picks the path: the anchor is this person's own signature, the admin path needs the lists to carry theirs.
 */
export async function verifyTeam(d: TeamDeps, teamId: string, owner: Watched): Promise<VerifiedTeam> {
  // The two people whose own leave decides this check; their chains are already verified.
  const watch: Watched[] = [{ did: d.ownDid, chain: d.own }, owner];
  let pins: Awaited<ReturnType<AccountStore['teamPin']>>;
  try { pins = await d.accounts.teamPin(teamId); } catch { throw new TeamFailure('reads_failed'); }
  // The head and the admin only (a `from` above any version).
  const head = await d.api.teamTrust(teamId, { from: 2147483647, leavesLimit: 1 }, d.bearer);
  if (!head.ok) throw readFailure(d, head, 'team_unavailable');
  // A requester view (no `lists`): this person is not an active member of the team.
  if (!Array.isArray(head.data.lists)) throw new TeamFailure('team_unavailable');
  const headRef = head.data.head;
  if (!isObj(headRef) || typeof headRef.version !== 'number') throw new TeamFailure('team_unavailable');
  // The server's newest version is BELOW what this phone accepted before: a rollback, whatever else it says.
  if (pins && headRef.version < pins.version) throw new TeamFailure('team_list_changed');
  const a = await d.api.teamAnchor(teamId, d.bearer);
  if (!a.ok) throw readFailure(d, a, 'team_unavailable');
  const env = isObj(a.data) && isObj(a.data.anchor) && isObj(a.data.anchor.anchor) ? a.data.anchor : null;
  let v: Verified;
  try {
    if (env) v = await verifyAsMember(d, teamId, pins, watch, env);
    else if (head.data.admin_did === d.ownDid) v = await verifyAsAdmin(d, teamId, pins, watch);
    else throw new TeamFailure('team_anchor_missing');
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
