/**
 * Who is a colleague: the team's signed member list, fetched from the Authority Server and verified HERE with hap-core
 * (DEC-73, design 20.21.2, 20.21.3, 20.21.6; build step 3). The Authority Server only carries; nothing it says about a member is
 * believed unless the admin's device signed it and the verification below holds.
 *
 *   - A MEMBER's gateway runs hap-core `verifyTeamTrust` on its own anchor ("I trust this admin for this team", signed by its own
 *     device), the admin's verified chain, every list version from its pin up, and the members' own leaves.
 *   - The ADMIN's gateway has no anchor: its own chain is the root. It walks the lists with `verifyMemberList` against its own chain.
 *   - The pin (highest version and hash accepted) lives in a sealed vault slot (lib/team-trust-store.ts); the Authority Server cannot
 *     lower it. Rollback, fork, a gap in the history, or a newer version that was refused: nothing is honoured and a warning code
 *     stays for the page. A failed fetch keeps the last verified state for 15 minutes, then refuses.
 *
 * Both list windows are paged: a window of lists holds at most 256 versions (`next_from`); its leaves are paged with a cursor
 * (`leaves_next_after`). Nothing is logged but codes.
 *
 * Pure of the vault and the Authority Server: everything it needs comes in through {@link TeamTrustEnv}.
 */

import type { ChainState, MemberList, TeamPin, TeamTrust } from '@hap/core/device-keys';
import { deviceKeys, isDeviceKeysError, type DeviceKeys } from './device-keys-lazy';
import { BLOCKING_CODES, TeamTrustRefused, type TeamTrustCode, type TeamTrustStore, type VerifiedTeam } from './team-trust-store';

/** How old a verified state may get before it is fetched again (design: every 5 minutes, with the grant re-check). */
export const TEAM_TRUST_REFRESH_SECONDS = 5 * 60;
/** How long the last verified state stays in force when a fetch does not succeed (the same window as grants, 4.4 "Freshness"). */
export const TEAM_TRUST_GRACE_SECONDS = 15 * 60;

/** After a refused or failed run, the next question waits this long before it fetches again. */
export const TEAM_TRUST_RETRY_SECONDS = 30;
const MAX_WINDOWS = 32;
const MAX_LEAF_PAGES = 10;
const MAX_ADMINS = 16;
/** Distinct still-listed leavers whose chains are fetched in one run. More than this cannot be judged and the list is refused (never skipped: a skipped leave keeps the leaver honoured). */
const MAX_LEAF_CHAINS = 64;
const DID = /^did:key:z[1-9A-HJ-NP-Za-km-z]{20,128}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A refusal with a code (the code is all the page needs). */
export class TeamTrustFailure extends Error {
  constructor(readonly code: TeamTrustCode, readonly version?: number) {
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
  | { ok: false; code: TeamTrustCode | 'no_team' };

// ─── fetch ────────────────────────────────────────────────────────────────

interface Page {
  adminDid: string | null;
  lists: { list: unknown; sigs: unknown }[];
  truncated: boolean;
  lastVersion: number;
  leaves: { leave: unknown; sig: unknown; memberDid: string }[];
}

/** One window of lists from `from`, and ALL of the leaves of that window (read on with the cursor until the Authority Server says it is done). */
async function fetchWindow(env: TeamTrustEnv, teamId: string, from: number): Promise<Page> {
  const base = `/api/teams/${encodeURIComponent(teamId)}/trust?from=${from}`;
  let first: any = null;
  const leaves: Page['leaves'] = [];
  let after = 0;
  for (let n = 0; n < MAX_LEAF_PAGES; n++) {
    const r = await env.get(n === 0 ? base : `${base}&leaves_after=${after}`);
    if (r.status === 404) throw new TeamTrustFailure('team_list_missing');
    if (r.status !== 200 || !isObj(r.body) || !Array.isArray(r.body.lists) || !Array.isArray(r.body.leaves)) throw new TeamTrustFailure('team_list_unreachable');
    if (n === 0) first = r.body;
    for (const l of r.body.leaves) {
      if (!isObj(l) || typeof l.member_did !== 'string' || !DID.test(l.member_did)) throw new TeamTrustFailure('team_list_invalid');
      leaves.push({ leave: l.leave, sig: l.sig, memberDid: l.member_did });
    }
    if (r.body.leaves_truncated !== true) {
      const lists = first.lists.filter(isObj) as { list: unknown; sigs: unknown }[];
      const versions = lists.map(l => (isObj(l.list) && typeof l.list.version === 'number' ? l.list.version : 0));
      return {
        adminDid: typeof first.admin_did === 'string' ? first.admin_did : null,
        lists,
        truncated: first.truncated === true,
        lastVersion: versions.length ? Math.max(...versions) : 0,
        leaves,
      };
    }
    const nextAfter = r.body.leaves_next_after;
    if (typeof nextAfter !== 'number' || !Number.isSafeInteger(nextAfter) || nextAfter <= after) throw new TeamTrustFailure('team_list_invalid');
    after = nextAfter;
  }
  throw new TeamTrustFailure('team_list_invalid');
}

/** The admins that signed (or handed over in) a window, with the chains this gateway verified for them. The anchored admin MUST have one. */
async function adminChainsOf(env: TeamTrustEnv, lists: Page['lists'], anchored: string | null): Promise<Record<string, ChainState>> {
  const dids = new Set<string>();
  if (anchored) dids.add(anchored);
  for (const l of lists) {
    if (!isObj(l.list)) continue;
    if (typeof l.list.admin_did === 'string' && DID.test(l.list.admin_did)) dids.add(l.list.admin_did);
    const h = l.list.handover;
    if (isObj(h) && typeof h.admin_did === 'string' && DID.test(h.admin_did)) dids.add(h.admin_did);
    if (dids.size > MAX_ADMINS) throw new TeamTrustFailure('team_list_invalid');
  }
  const out: Record<string, ChainState> = {};
  for (const did of dids) {
    if (did === env.ownDid) { out[did] = env.own; continue; }
    try { out[did] = await env.chain(did); } catch (e) {
      // The admin the member trusts must verify. Another admin that does not simply leaves its versions unverified (they are refused and reported).
      if (did === anchored) throw e;
    }
  }
  return out;
}

/**
 * The DIDs whose own signed `leave` applies at `best`, judged ONCE over every window read (a leave names the version at which the member
 * left; hap-core judges only the leaves of the window it is given and skips older ones). A leave applies when its version is not above
 * `best` and the member is named by every list from that version up to `best` (a person removed and added again is a new member).
 *
 * Only leavers the head list still names matter, so only their chains are fetched. A leave that CANNOT be judged because of this
 * module's limits (the leaver's chain is not available, more leavers than {@link MAX_LEAF_CHAINS}, a version missing from the lists
 * read) refuses the whole list instead of being skipped: a skipped leave keeps the leaver honoured. A leave that does not verify
 * (a forged or foreign one) is no leave and is ignored.
 */
async function appliedLeaves(env: TeamTrustEnv, dk: DeviceKeys, teamId: string, leaves: Page['leaves'], lists: Map<number, MemberList>, best: MemberList): Promise<Set<string>> {
  const named = new Set(best.members.map(m => m.did));
  const wanted = leaves.filter(l => named.has(l.memberDid) && l.memberDid !== best.admin_did);
  const who = [...new Set(wanted.map(l => l.memberDid))];
  if (who.length > MAX_LEAF_CHAINS) throw new TeamTrustFailure('team_list_invalid');
  const chains = new Map<string, ChainState>();
  for (const did of who) {
    if (did === env.ownDid) { chains.set(did, env.own); continue; }
    try { chains.set(did, await env.chain(did)); } catch { throw new TeamTrustFailure('team_list_unreachable'); }
  }
  const left = new Set<string>();
  for (const l of wanted) {
    let x;
    try { x = await dk.verifyLeave({ leave: l.leave, sig: l.sig }, { chain: chains.get(l.memberDid)!, expect: { team_id: teamId } }); } catch { continue; }
    if (x.list_version > best.version) continue;
    let continuous = true;
    for (let v = x.list_version; v <= best.version && continuous; v++) {
      const at = lists.get(v);
      if (!at) throw new TeamTrustFailure('team_list_history_gap');
      if (!at.members.some(m => m.did === x.member_did)) continuous = false;
    }
    if (continuous) left.add(x.member_did);
  }
  return left;
}

// ─── verify ───────────────────────────────────────────────────────────────

const toPin = (p: { version: number; hash: string } | null): TeamPin | null => (p ? { version: p.version, hash: p.hash } : null);

interface Verified { adminDid: string; version: number; hash: string; members: { did: string; name: string }[]; rejected: { version: number; code: string } | null; anchorPin?: TeamPin; head?: MemberList;
  /** A valid hand-over away from this person was found: they are a member now and need an anchor for the new admin (DEC-73 step 5). */
  handedOver?: { version: number; hash: string; adminDid: string } }

/** A member's check: the anchor, the admin's chain, the lists from the pin up, the leaves. */
async function verifyAsMember(env: TeamTrustEnv, dk: DeviceKeys, teamId: string): Promise<Verified> {
  const a = await env.get(`/api/teams/${encodeURIComponent(teamId)}/anchor`);
  if (a.status !== 200 || !isObj(a.body)) throw new TeamTrustFailure('team_list_unreachable');
  const anchorEnv = a.body.anchor;
  if (!isObj(anchorEnv) || !isObj(anchorEnv.anchor)) throw new TeamTrustFailure('team_anchor_missing');
  const anchorAdmin = typeof anchorEnv.anchor.admin_did === 'string' ? anchorEnv.anchor.admin_did : null;
  const anchor = { anchor: anchorEnv.anchor, sig: anchorEnv.sig, check: anchorEnv.check ?? undefined };

  const storePin = toPin(env.store.pin(teamId));
  // ALWAYS from version 1, whatever the pin: the Authority Server serves only the leaves that name a version at or above `from`, and a
  // member's signed leave names the version at which they left. Read from the pin up, a leave of an earlier version is never served, and
  // a later list that still names the leaver (the admin copied them forward) would honour them again. A long history is read window by
  // window; the pin is applied to the FINAL head only (a window that ends below the pin is not a rollback), and the leaves of every window
  // are judged once at the end ({@link appliedLeaves}), also those that name a version before a hand-over.
  let walkPin: TeamPin | null = null;
  let from = 1;
  const allLeaves: Page['leaves'] = [];
  const allLists = new Map<number, MemberList>();
  for (let round = 0; round < MAX_WINDOWS; round++) {
    const page = await fetchWindow(env, teamId, from);
    if (page.lists.length === 0) throw new TeamTrustFailure('team_list_missing');
    for (const e of page.lists) {
      let list: MemberList;
      try { list = dk.validateMemberList(e.list); } catch { continue; }   // hap-core refuses it below if it matters
      if (storePin && list.version === storePin.version && (await dk.memberListHash(list)) !== storePin.hash) throw new TeamTrustFailure('team_list_fork');
      allLists.set(list.version, list);
    }
    allLeaves.push(...page.leaves);
    const adminChains = await adminChainsOf(env, page.lists, anchorAdmin);
    // One window holds the whole history: the real pin goes to hap-core. Several: each window continues from the one before it.
    const pinArg = page.truncated || round > 0 ? walkPin : storePin;
    const trust: TeamTrust = await dk.verifyTeamTrust({
      team_id: teamId, anchor, anchorChain: env.own, anchorPin: toPin(env.store.anchorPin(teamId)),
      versions: page.lists, adminChains, pin: pinArg, leaves: [],
    });
    if (page.truncated) {
      // Not the last window: the next one starts at what was accepted here. Without progress the history cannot be walked.
      if (trust.version <= from) throw new TeamTrustFailure('team_list_history_gap');
      walkPin = trust.pin;
      from = trust.version;
      continue;
    }
    if (storePin) dk.checkTeamPin(trust.version, trust.hash, storePin);   // rollback or fork against the pin, on the final head only
    const a2 = dk.validateAnchor(anchor.anchor);
    const head = allLists.get(trust.version);
    if (!head) throw new TeamTrustFailure('team_list_invalid');
    const left = await appliedLeaves(env, dk, teamId, allLeaves, allLists, head);
    if (left.has(env.ownDid)) throw new TeamTrustFailure('team_not_a_member');
    return {
      adminDid: trust.admin_did, version: trust.version, hash: trust.hash,
      members: trust.members.filter(m => !left.has(m.did)).map(m => ({ did: m.did, name: m.name })),
      rejected: trust.rejected,
      head,
      anchorPin: { version: a2.version, hash: await dk.anchorHash(a2) },
    };
  }
  throw new TeamTrustFailure('team_list_history_gap');
}

/**
 * The admin's check. The admin has no anchor: every version in the walk must name this person as admin and verify against this
 * person's own chain (the pin stands in for the re-sign rule). The members' own leaves are applied here too, by the rule of hap-core's
 * `verifyTeamTrust` (a leaver is honoured nowhere, even before the admin signs a new list): each leave verifies against its member's chain
 * (same 64-chain cap), applies only if its list_version is not above the accepted version and the member stays listed in every window
 * version from there up; a leave that cannot be judged (history below the window, no chain) is skipped.
 *
 * Known limits, refused on the safe side: a history of more than 256 versions between the first list of the anchored admin and the pin
 * cannot be walked (`team_list_history_gap`), and a `from` the Authority Server does not honour ends in gap, missing or rollback.
 */
async function verifyAsAdmin(env: TeamTrustEnv, dk: DeviceKeys, teamId: string): Promise<Verified> {
  const storePin = toPin(env.store.pin(teamId));
  let pin = storePin;   // the walk's own pin: the real one, then what the window before accepted
  let from = 1;   // from the first version, never from the pin: see verifyAsMember (the leaves of earlier versions must be served)
  const allLeaves: Page['leaves'] = [];
  const allLists = new Map<number, MemberList>();
  for (let round = 0; round < MAX_WINDOWS; round++) {
    const page = await fetchWindow(env, teamId, from);
    const seen: { list: MemberList; hash: string; env: { list: unknown; sigs: unknown } }[] = [];
    for (const e of page.lists) {
      const list = dk.validateMemberList(e.list);
      if (list.team_id !== teamId) throw new TeamTrustFailure('team_list_invalid');
      const hash = await dk.memberListHash(list);
      const last = seen.find(x => x.list.version === list.version);
      if (last) { if (last.hash !== hash) throw new TeamTrustFailure('team_list_fork'); continue; }
      // The list at the pinned version must be the pinned one (read from version 1, the first-window check below no longer sees it).
      if (storePin && list.version === storePin.version && hash !== storePin.hash) throw new TeamTrustFailure('team_list_fork');
      seen.push({ list, hash, env: e });
    }
    seen.sort((x, y) => x.list.version - y.list.version);
    if (seen.length === 0) throw new TeamTrustFailure('team_list_missing');
    if (seen[0].list.version !== from) throw new TeamTrustFailure('team_list_history_gap');
    if (pin && from === pin.version && seen[0].hash !== pin.hash) throw new TeamTrustFailure('team_list_fork');

    // Walk upward; a list a later one hash-links to may have a signer that was removed since (it is endorsed by the later list).
    const strict: boolean[] = [];
    let lastOk = -1;
    let walkError: unknown = null;
    for (let i = 0; i < seen.length; i++) {
      const { list, env: e } = seen[i];
      // The history of an EARLIER admin, before this person took the team over (a hand-over to this person): it is not signed by this
      // person's chain, so it is carried by the hash links alone and vouched for by the hand-over list that names this person (checked
      // when that list is reached below, with the old admin's chain). Without such a list, nothing of it is accepted.
      if (list.admin_did !== env.ownDid && lastOk === -1) {
        if (i > 0 && list.prev !== seen[i - 1].hash) { walkError = new TeamTrustFailure('team_list_rejected', list.version); break; }
        walkError = new TeamTrustFailure('team_list_rejected', list.version);
        continue;
      }
      if (list.admin_did !== env.ownDid) {
        // Another admin: only a valid hand-over FROM this person (both signatures, linked to the list this person signed) is followed.
        if (i > 0 && lastOk === i - 1 && list.handover?.admin_did === env.ownDid && list.prev === seen[i - 1].hash && strict[i - 1]) {
          try {
            const next = await env.chain(list.admin_did);
            await dk.verifyMemberList(e, { chain: next, oldAdminChain: env.own, prev: seen[i - 1].list, pin, linked: false });
            dk.checkTeamPin(list.version, seen[i].hash, storePin);
            return { adminDid: list.admin_did, version: list.version, hash: seen[i].hash, members: [], rejected: null, handedOver: { version: list.version, hash: seen[i].hash, adminDid: list.admin_did } };
          } catch (err) { walkError = isDeviceKeysError(err) && (err.code === 'ROLLBACK' || err.code === 'FORK') ? err : new TeamTrustFailure('team_list_rejected', list.version); break; }
        }
        walkError = new TeamTrustFailure('team_list_rejected', list.version);
        break;
      }
      if (i > 0 && seen[i - 1].list.version !== list.version - 1) { walkError = new TeamTrustFailure('team_list_history_gap'); break; }
      const step: Record<string, unknown> = i > 0 ? { prev: seen[i - 1].list } : from === 1 ? { prev: null } : { first: true as const };
      // The first list of this person after an earlier admin's: a hand-over from that admin, verified with that admin's chain.
      if (i > 0 && lastOk === -1) {
        if (!list.handover || list.handover.admin_did !== seen[i - 1].list.admin_did || list.prev !== seen[i - 1].hash) { walkError = new TeamTrustFailure('team_list_rejected', list.version); break; }
        try { step.oldAdminChain = await env.chain(list.handover.admin_did); } catch { walkError = new TeamTrustFailure('team_admin_chain_invalid'); break; }
      }
      try {
        await dk.verifyMemberList(e, { chain: env.own, ...step, pin, linked: false });
        strict[i] = true;
      } catch (err) {
        const next = seen[i + 1];
        if (!next || next.list.prev !== seen[i].hash) { walkError = err; break; }
        try { await dk.verifyMemberList(e, { chain: env.own, ...step, pin, linked: true }); strict[i] = false; } catch (err2) { walkError = err2; break; }
      }
      lastOk = i;
    }
    if (lastOk < 0) throw walkError ?? new TeamTrustFailure('team_list_missing');
    let accepted = lastOk;
    while (accepted >= 0 && !strict[accepted] && !(pin && seen[accepted].list.version === pin.version && seen[accepted].hash === pin.hash)) accepted--;
    if (accepted < 0) throw walkError ?? new TeamTrustFailure('team_list_rejected', seen[lastOk].list.version);
    const best = seen[accepted];
    for (const x of seen.slice(0, accepted + 1)) allLists.set(x.list.version, x.list);
    allLeaves.push(...page.leaves);

    if (page.truncated) {
      if (best.list.version <= from) throw new TeamTrustFailure('team_list_history_gap');
      pin = { version: best.list.version, hash: best.hash };
      from = best.list.version;
      continue;
    }
    dk.checkTeamPin(best.list.version, best.hash, storePin);   // rollback or fork against the pin, on the final head only
    let rejected: Verified['rejected'] = null;
    if (accepted < lastOk) rejected = { version: seen[accepted + 1].list.version, code: 'NOT_ACTIVE' };
    else if (lastOk + 1 < seen.length) rejected = { version: seen[lastOk + 1].list.version, code: isDeviceKeysError(walkError) ? walkError.code : walkError instanceof TeamTrustFailure ? walkError.code : 'INVALID' };
    const left = await appliedLeaves(env, dk, teamId, allLeaves, allLists, best.list);
    return { adminDid: best.list.admin_did, version: best.list.version, hash: best.hash, members: best.list.members.filter(m => !left.has(m.did)).map(m => ({ did: m.did, name: m.name })), rejected, head: best.list };
  }
  throw new TeamTrustFailure('team_list_history_gap');
}

/** hap-core's and this module's failures, as the code the page shows. */
export function codeOfFailure(e: unknown): TeamTrustCode {
  if (e instanceof TeamTrustFailure) return e.code;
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
 * Fetch and verify the team's list now, and record the outcome: a good result moves the pin and replaces the cache; a refusal records
 * its code (a blocking one also drops the cache). Never throws for a refusal. A person in no team: `{ ok: false, code: 'no_team' }`.
 */
export async function refreshTeamTrust(env: TeamTrustEnv): Promise<RefreshResult> {
  const { store } = env;
  const now = env.now();
  let teamId = '';
  // The team known from the last run: a failure before the team is found again is still recorded against it.
  try { teamId = store.currentTeam() ?? ''; } catch { /* locked: nothing can be recorded, nothing is honoured */ }
  try {
    const dk = await deviceKeys();
    const g = await env.get('/api/groups');
    if (g.status !== 200 || !isObj(g.body) || !Array.isArray(g.body.groups)) throw new TeamTrustFailure('team_list_unreachable');
    const team = g.body.groups.find((x: unknown) => isObj(x) && !x.isPersonal && typeof x.id === 'string');
    if (!team) { store.setCurrentTeam(null); store.clearWarning(); return { ok: false, code: 'no_team' }; }
    teamId = (team as { id: string }).id;
    store.setCurrentTeam(teamId);

    // Which side this person is on is first the Authority Server's word and then CHECKED: an admin's lists must verify against its own
    // chain, a member's against its own anchor. A wrong claim ends in a refusal, never in a colleague.
    // (A `from` above any version asks for the head and the admin only.)
    const head = await env.get(`/api/teams/${encodeURIComponent(teamId)}/trust?from=2147483647&leaves_limit=1`);
    if (head.status === 404) throw new TeamTrustFailure('team_list_missing');
    if (head.status !== 200 || !isObj(head.body)) throw new TeamTrustFailure('team_list_unreachable');
    // A requester view (no `lists`): this person is not an active member of the team.
    if (!Array.isArray(head.body.lists)) throw new TeamTrustFailure('team_not_a_member');
    if (head.body.head === null) throw new TeamTrustFailure('team_list_missing');
    // Which side this person is on is decided by the admin of the version it PINNED, not by the Authority Server's word: a server that
    // names someone else as admin does not move an admin to the member path (the lists must then show a valid hand-over, or are refused).
    // Before any list was accepted, the server's word only picks the path to try; each path verifies against this person's own keys.
    const pinned = store.pinnedAdmin(teamId);
    const asAdmin = pinned !== null ? pinned === env.ownDid : head.body.admin_did === env.ownDid;
    const v = asAdmin ? await verifyAsAdmin(env, dk, teamId) : await verifyAsMember(env, dk, teamId);
    if (v.handedOver) {
      try { store.advancePin(teamId, v.handedOver.version, v.handedOver.hash, v.handedOver.adminDid, now); } catch (e) {
        if (e instanceof TeamTrustRefused && (e.reason === 'rollback' || e.reason === 'fork')) throw new TeamTrustFailure(e.reason === 'rollback' ? 'team_list_rollback' : 'team_list_fork');
        throw e;
      }
      throw new TeamTrustFailure('team_anchor_missing');
    }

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
    if (teamId) { try { store.warn(teamId, code, now, e instanceof TeamTrustFailure ? e.version : undefined); } catch { /* the slot cannot be written (locked): nothing is honoured anyway */ } }
    return { ok: false, code };
  }
}

/**
 * The verified team this gateway honours right now: the last verified state, if no blocking warning stands and it is not older than
 * the grace window. Reads only.
 */
export function honouredTeam(store: TeamTrustStore, now: number): VerifiedTeam | null {
  let v: VerifiedTeam | null;
  try {
    const w = store.warning();
    if (w && BLOCKING_CODES.has(w.code)) return null;
    v = store.verified();
  } catch { return null; }
  return v && now - v.verifiedAt <= TEAM_TRUST_GRACE_SECONDS ? v : null;
}

/** Is the last verification younger than the refresh time and without a warning? Then nothing needs fetching. */
export function teamTrustFresh(store: TeamTrustStore, now: number): boolean {
  try {
    const v = store.verified();
    return !!v && now - v.verifiedAt < TEAM_TRUST_REFRESH_SECONDS && store.warning() === null;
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
