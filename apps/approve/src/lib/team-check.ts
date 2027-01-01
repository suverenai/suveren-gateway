/**
 * What the phone verifies about a COLLEAGUE before it offers a decision on the colleague's request (team approval, slice S3).
 *
 * The proposal's owner is someone else. Nothing the Authority Server says about that person is believed; the phone checks, from the
 * bytes it holds, with hap-core:
 *
 *   1. the OWNER's device chain, from the genesis on, against the head this phone pinned before ({@link chainOfPerson});
 *   2. (in card-checks.ts) the owner's grant of exactly this mandate against that chain, and that this person is named as an approver;
 *   3. the TEAM's signed member list ({@link verifyTeam}): the walk itself is the gateway's shared one (`@suveren/team-trust-walk`: all windows
 *      from version 1, one list per version, every prev link, one walk with the real pin, the members' own leaves over all versions, hand-over
 *      rules). This file keeps what only the phone does: the reads (windows, chains), this person's own anchor, the pins in IndexedDB, and the
 *      reasons the card shows. Path by this person's OWN anchor, never by the server's word: with an anchor (a member, or an admin who was a
 *      member before) the walk follows any hand-over the anchored admin co-signed; without one, the founding admin (their own chain is the
 *      root), or `team_anchor_missing` (also for the old admin after a hand-over: they must anchor the new admin themselves).
 *   4. (in card-checks.ts) BOTH this person and the owner are on that verified list.
 *
 * The phone fetches fresh at every check, so a removal the admin signed is seen at the next card (there is no grace window here: the
 * gateway's 5 and 15 minutes do not apply). Only the leaves of this person and of the owner are judged: they are the people whose
 * removal changes what this phone decides.
 *
 * TRUST ON FIRST USE: the pins (the highest list version and hash accepted, the owner's chain head, this person's anchor line) live in
 * IndexedDB beside the grant pins and only move up. Until a pin exists nothing can tell a hostile server's older list, older anchor or
 * truncated owner chain from the newest one: the FIRST check of a team on this phone trusts what the server serves (as grant-check.ts does
 * for the first grant). The pins are lost when the app's data is cleared, the account forgotten or the browser evicts the storage; the
 * next check is then a first check again. The card says so (`firstCheck`). The Authority Server cannot lower a pin that exists. Every failure is a reason with its own sentence (texts.ts); nothing is guessed, nothing is cached as
 * a fallback.
 *
 * Limits: those of the shared walk (32 windows, 16 admins in one history).
 */
import * as dk from '@hap/core/device-keys';
import { verifyChain, verifyAnchor, anchorHash, type ChainState, type TeamPin } from '@hap/core/device-keys';
import { readHistory, verifyAsAdmin, verifyAsMember, WalkFailure, type WalkEnv, type WalkPage } from '@suveren/team-trust-walk';
import type { AsApi } from './as-api';
import { HeadRefusedError, type AccountStore } from './account-store';
import type { DeviceSession } from './session';
import { setReader } from '@suveren/approval-card/lib/tell-admin';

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

const DID = /^did:key:z[1-9A-HJ-NP-Za-km-z]{20,128}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const codeOf = (e: unknown): string => { const c = (e as { code?: unknown } | null)?.code; return typeof c === 'string' ? c : ''; };

/** The Authority Server's answer to a read, as a failure. */
function readFailure(d: Pick<TeamDeps, 'session' | 'bearer'>, r: { status: number; code: string }, fallback: TeamReason): TeamFailure {
  if (r.status === 401 || r.code === 'SESSION_EXPIRED') { d.session.lost(d.bearer); return new TeamFailure('session_ended'); }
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

// ─── the team's lists: the reads (the walk itself is the shared package) ──────────────────────────────

const MAX_LEAF_PAGES = 10;

/** One window of lists from `from`, and ALL of the leaves of that window (read on with the cursor until the server says it is done). */
async function fetchWindow(d: TeamDeps, teamId: string, from: number): Promise<WalkPage> {
  let first: Record<string, unknown> | null = null;
  const leaves: WalkPage['leaves'] = [];
  let after = 0;
  for (let n = 0; n < MAX_LEAF_PAGES; n++) {
    const r = await d.api.teamTrust(teamId, { from, ...(n > 0 ? { leavesAfter: after } : {}) }, d.bearer);
    if (!r.ok) throw readFailure(d, r, 'team_unavailable');
    const b = r.data;
    if (!Array.isArray(b.lists) || !Array.isArray(b.leaves)) throw new TeamFailure('team_unavailable');
    if (n === 0) first = b;
    for (const l of b.leaves) {
      if (!isObj(l) || typeof l.member_did !== 'string' || !DID.test(l.member_did)) throw new TeamFailure('team_list_invalid');
      leaves.push({ leave: l.leave, sig: l.sig, memberDid: l.member_did });
    }
    if (b.leaves_truncated !== true) {
      const ok = ((first as Record<string, unknown>).lists as unknown[]).filter(isObj) as { list: unknown; sigs: unknown }[];
      const versions = ok.map((l) => (isObj(l.list) && typeof l.list.version === 'number' ? l.list.version : 0));
      return { lists: ok, truncated: (first as Record<string, unknown>).truncated === true, lastVersion: versions.length ? Math.max(...versions) : 0, leaves };
    }
    const next = b.leaves_next_after;
    if (typeof next !== 'number' || !Number.isSafeInteger(next) || next <= after) throw new TeamFailure('team_list_invalid');
    after = next;
  }
  throw new TeamFailure('team_list_invalid');
}

const toPin = (p: { version: number; hash: string } | null | undefined): TeamPin | null => (p ? { version: p.version, hash: p.hash } : null);

/** The shared walk's reasons as the card's. */
function reasonOf(e: unknown): TeamFailure {
  if (e instanceof TeamFailure) return e;
  if (e instanceof WalkFailure) {
    switch (e.reason) {
      case 'missing': case 'unavailable': return new TeamFailure('team_unavailable');
      case 'anchor_missing': return new TeamFailure('team_anchor_missing');
      case 'fork': case 'gap': case 'rollback': case 'rejected': return new TeamFailure('team_list_changed');
      default: return new TeamFailure('team_list_invalid');
    }
  }
  return new TeamFailure('team_list_invalid');
}

/**
 * The team's verified member list, as this person sees it now. Throws a {@link TeamFailure}. A newer version the server served that does
 * not verify (a removed signer, a foreign admin, a broken signature) is `team_list_changed`: nothing is honoured while it stands.
 */
export async function verifyTeam(d: TeamDeps, teamId: string, owner: Watched): Promise<VerifiedTeam> {
  // The two people whose own leave decides this check; their chains are already verified. Nobody else's leave is judged.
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

  const walkEnv: WalkEnv = {
    dk, teamId, ownDid: d.ownDid, own: d.own,
    // the anchored admin's chain must verify (its failure refuses); another admin's only leaves its versions unverified
    adminChain: (did) => chainOfPerson(d, did),
    // this person's and the owner's leave are judged first and outside the budget of the shared walk: leaverChain answers null for everyone else
    judgeFirst: watch.map((w) => w.did),
    // only this person's and the owner's leaves are judged: nobody else's changes what this phone decides
    leaverChain: async (did) => watch.find((w) => w.did === did)?.chain ?? null,
  };
  const pin = toPin(pins);
  let w: Awaited<ReturnType<typeof verifyAsMember>>;
  let anchorPin: TeamPin | undefined;
  try {
    if (env) {
      let anchor;
      try { anchor = await verifyAnchor({ anchor: env.anchor, sig: env.sig, check: env.check ?? undefined }, { chain: d.own, pin: toPin(pins?.anchor), expect: { team_id: teamId } }); } catch (e) {
        throw new TeamFailure(codeOf(e) === 'ROLLBACK' || codeOf(e) === 'FORK' ? 'team_list_changed' : 'team_list_invalid');
      }
      if (anchor.admin_did === null) throw new TeamFailure('team_anchor_missing');
      const history = await readHistory(dk, teamId, (from) => fetchWindow(d, teamId, from));
      // A NEWER anchor than the one the pinned list was accepted under: this person decided again, and the walk may start at the anchored
      // admin's latest run above the pin. Otherwise it starts at that admin's first run (a former admin never takes the team back alone).
      w = await verifyAsMember(walkEnv, history, anchor.admin_did, pin, { anchorNewer: !!pins?.anchor && anchor.version > pins.anchor.version });
      anchorPin = { version: anchor.version, hash: await anchorHash(anchor) };
    } else if (head.data.admin_did === d.ownDid) {
      const history = await readHistory(dk, teamId, (from) => fetchWindow(d, teamId, from));
      w = await verifyAsAdmin(walkEnv, history, pin);
    } else {
      throw new TeamFailure('team_anchor_missing');
    }
  } catch (e) { throw reasonOf(e); }

  // Does the list this phone just verified name this account? Not: the person left the team (the pin says so, see TeamPins).
  const inList = d.ownDid === w.adminDid || w.members.some((m) => m.did === d.ownDid);
  // A pin that would go down is a rollback or a fork whatever the walk said.
  try {
    await d.accounts.noteTeamPin(teamId, { version: w.version, hash: w.hash, admin_did: w.adminDid, ...(anchorPin ? { anchor: anchorPin } : pins?.anchor ? { anchor: pins.anchor } : {}), ...(inList ? {} : { member: false }) });
  } catch (e) {
    if (e instanceof HeadRefusedError) throw new TeamFailure('team_list_changed');
    // a pin that could not be written does not fail the check
  }
  if (w.rejected) throw new TeamFailure('team_list_changed');
  // Who reads, for the ending of a message: from the list this phone just verified (the name is the one the admin signed in it).
  // Not on it: as the other teams this phone verified say, or alone (signed in, no team).
  if (!inList) { const standing = await d.accounts.teamStanding(d.ownDid); setReader(standing === 'admin' ? { kind: 'admin' } : standing === 'member' ? { kind: 'member' } : { kind: 'personal' }); }
  else setReader(d.ownDid === w.adminDid ? { kind: 'admin' } : { kind: 'member', adminName: w.members.find((m) => m.did === w.adminDid)?.name });
  return { firstCheck: pins === null, teamId, adminDid: w.adminDid, version: w.version, hash: w.hash, members: w.members };
}
