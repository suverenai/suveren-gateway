/**
 * The verified walk of a team's signed member lists. ONE implementation for the phone app (apps/approve) and the gateway's control
 * plane (apps/control-plane lib/team-trust.ts). Pure: no network, no storage, no DOM. The caller fetches (a window of lists, the chain of
 * a person) and hands the answers in; hap-core's device-keys module is passed in as `dk` so each host loads it its own way.
 *
 * What it does, in this order (each step refuses on the safe side; nothing the Authority Server says is believed on its word):
 *   1. {@link readHistory}: EVERY window of lists from version 1 to the head (the server serves 256 versions at a time), the versions
 *      contiguous from 1, ONE list per version (a second hash at any version, across windows, is a fork), and the leaves of all windows,
 *      deduplicated and bounded.
 *   2. {@link verifyAsMember}: this person's own anchor names the admin; the walk starts at the first list that admin signed (only with
 *      `anchorNewer`, a newer anchor than the one the pin was accepted under, at the latest run of theirs above the pin) and follows any hand-over the anchored admin co-signed. {@link verifyAsAdmin}: no anchor; this person's own chain is the root and EVERY list
 *      from the first must be theirs; a later list of another admin is a hand-over away from them (`anchor_missing` with the hand-over).
 *   3. The walk (hap-core `verifyMemberList`, ONCE, with the real pin): each list against its predecessor with its own admin's chain. A
 *      list a later one hash-links to may have a signer removed since; the newest accepted one must be strictly valid or be the pin.
 *   4. {@link conclude}: the hash chain below the walk's start (so a list the walk did not sign-check is the one the verified list was
 *      made on), the pin (rollback, fork), and the members' own signed leaves over ALL versions held.
 *
 * LEAVES. A member's leave names the version at which they left. It applies when its version is not above the accepted head and the
 * member is named by every list from that version up to the head (a person removed and added again is a new member). A leave that does
 * not verify (a forged one, one the leaver's chain cannot confirm, a leaver whose chain is not available) is NOT a leave: it is ignored
 * and never blocks the list. A person is then honoured exactly as long as the lists name them. Only members the head still names, and
 * at most {@link LIMITS.leaversJudged} (every member a list can hold) of them, are judged; each with at most {@link LIMITS.leavesPerMember} distinct leaves.
 *
 * Reasons (neutral, each host words them): `missing` (no lists), `unavailable`, `invalid`, `fork`, `gap` (versions not contiguous),
 * `rollback`, `rejected` (the walk was refused at a version), `anchor_missing`, `admin_chain_invalid`.
 */
import type { ChainState, MemberList, TeamPin } from '@hap/core/device-keys';

/** The part of hap-core's device-keys module this walk uses (the host loads the module, the walk never imports it). */
export type DeviceKeysLib = Pick<typeof import('@hap/core/device-keys'), 'verifyMemberList' | 'verifyLeave' | 'validateMemberList' | 'memberListHash' | 'checkTeamPin'>;

export type WalkReason = 'missing' | 'unavailable' | 'invalid' | 'fork' | 'gap' | 'rollback' | 'rejected' | 'anchor_missing' | 'admin_chain_invalid';

/** An admin handed the team over away from this person: the pin may move to the hand-over list, and they must anchor the new admin. */
export interface HandedOver { version: number; hash: string; adminDid: string }

export class WalkFailure extends Error {
  constructor(readonly reason: WalkReason, readonly version?: number, readonly handedOver?: HandedOver) {
    super(reason);
    this.name = 'WalkFailure';
  }
}

/** Hard bounds: what is read and judged in one run. Beyond them the run is refused (windows, admins) or the surplus ignored (leaves). */
export const LIMITS = {
  /** Windows of lists read (256 versions each). */
  windows: 32,
  /** Distinct admins in one history. */
  admins: 16,
  /** Distinct leaves kept per leaver, and judged. */
  leavesPerMember: 16,
  /** Distinct leavers kept while reading (more are dropped: nobody can fill the budget of others). */
  leaversKept: 4096,
  /**
   * Leavers (beyond the ones the host named in `judgeFirst`) whose chain was obtained and whose leaves are judged in one run: every member
   * a list can name (hap-core's cap is 500), so that nobody's leave is ignored behind others'.
   */
  leaversJudged: 512,
  /** Chains asked for in one run beyond `judgeFirst`, whether obtained or not (a host that answers null must not be asked without end). */
  leaverChainAsks: 512,
} as const;

export interface LeafEntry { leave: unknown; sig: unknown; memberDid: string }

/** One window of lists from `from`, and ALL the leaves of that window (the host reads on with the server's cursor until done). */
export interface WalkPage {
  lists: { list: unknown; sigs: unknown }[];
  /** The server says more versions follow this window. */
  truncated: boolean;
  /** The highest version in this window (0 when none). */
  lastVersion: number;
  leaves: LeafEntry[];
}

export interface Entry { list: MemberList; hash: string; env: { list: unknown; sigs: unknown } }
export interface History { seen: Entry[]; leaves: Map<string, LeafEntry> }

const DID = /^did:key:z[1-9A-HJ-NP-Za-km-z]{20,128}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const codeOf = (e: unknown): string => { const c = (e as { code?: unknown } | null)?.code; return typeof c === 'string' ? c : ''; };
const isDkError = (e: unknown): boolean => e instanceof Error && e.name === 'DeviceKeysError';

/** hap-core's refusals as this walk's reasons. */
export function reasonOf(e: unknown): WalkFailure {
  if (e instanceof WalkFailure) return e;
  if (isDkError(e)) {
    const c = codeOf(e);
    if (c === 'ROLLBACK') return new WalkFailure('rollback');
    if (c === 'FORK') return new WalkFailure('fork');
    if (c === 'HISTORY_GAP') return new WalkFailure('gap');
    if (c === 'NO_TRUST') return new WalkFailure('unavailable');
  }
  return new WalkFailure('invalid');
}

/**
 * EVERY window of lists from version 1 to the head, and the leaves of all of them. `fetchWindow(from)` is the host's read. The versions
 * must be contiguous from 1 and each version has ONE list (a second hash at a version, in any window, is a `fork`). Leaves are kept
 * deduplicated, at most {@link LIMITS.leavesPerMember} per person and {@link LIMITS.leaversKept} persons, whatever the server sends.
 */
export async function readHistory(dk: DeviceKeysLib, teamId: string, fetchWindow: (from: number) => Promise<WalkPage>): Promise<History> {
  const byVersion = new Map<number, Entry>();
  const perMember = new Map<string, number>();
  const leaves = new Map<string, LeafEntry>();
  let from = 1;
  for (let round = 0; ; round++) {
    if (round >= LIMITS.windows) throw new WalkFailure('gap');
    const page = await fetchWindow(from);
    if (page.lists.length === 0) throw new WalkFailure(round === 0 ? 'missing' : 'gap');
    for (const l of page.leaves) {
      if (!DID.test(l.memberDid)) continue;
      const n = perMember.get(l.memberDid) ?? 0;
      if (n >= LIMITS.leavesPerMember || (n === 0 && perMember.size >= LIMITS.leaversKept)) continue;
      const key = JSON.stringify([l.leave, l.sig]);
      if (leaves.has(key)) continue;
      leaves.set(key, l);
      perMember.set(l.memberDid, n + 1);
    }
    for (const e of page.lists) {
      let list: MemberList;
      try { list = dk.validateMemberList(e.list); } catch { throw new WalkFailure('invalid'); }
      if (list.team_id !== teamId) throw new WalkFailure('invalid');
      const hash = await dk.memberListHash(list);
      const had = byVersion.get(list.version);
      if (had) { if (had.hash !== hash) throw new WalkFailure('fork', list.version); continue; }
      byVersion.set(list.version, { list, hash, env: e });
    }
    if (!page.truncated) break;
    if (page.lastVersion < from) throw new WalkFailure('gap');
    from = page.lastVersion + 1;
  }
  const seen = [...byVersion.values()].sort((x, y) => x.list.version - y.list.version);
  if (seen.some((x, i) => x.list.version !== i + 1)) throw new WalkFailure('gap');
  return { seen, leaves };
}

/** What the host gives the walk: who this person is, how to get other people's verified chains. */
export interface WalkEnv {
  dk: DeviceKeysLib;
  teamId: string;
  ownDid: string;
  /** This person's own verified chain. */
  own: ChainState;
  /** An admin's verified chain. Throws when it cannot be had; for the anchored admin that refuses the walk, for another admin it only leaves that admin's lists unverified. */
  adminChain(did: string): Promise<ChainState>;
  /** A member's verified chain, to judge their leave. null (or a throw): the leave cannot be confirmed and is ignored. */
  leaverChain(did: string): Promise<ChainState | null>;
  /**
   * The people whose own leave decides what the host does (this person, the owner of a mandate, its approvers). They are judged FIRST
   * and outside the budget of {@link LIMITS.leaversJudged}: a needed leave is never skipped because other people left before.
   */
  judgeFirst?: string[];
}

export interface Verified {
  adminDid: string;
  version: number;
  hash: string;
  /** The members of the accepted head, minus those whose own leave applies. */
  members: { did: string; name: string }[];
  /** The accepted head list. */
  head: MemberList;
  /** The members whose own signed leave applies (this person's DID among them is the host's to act on). */
  left: Set<string>;
  /** A newer version the server served that was refused, and why; the host decides what that means. */
  rejected: { version: number; code: string } | null;
}

/** The chains of the admins that signed or handed over in the history (the anchored one MUST verify). */
async function adminChainsOf(env: WalkEnv, seen: Entry[], anchored: string | null): Promise<Record<string, ChainState>> {
  const dids = new Set<string>();
  if (anchored) dids.add(anchored);
  for (const x of seen) {
    if (DID.test(x.list.admin_did)) dids.add(x.list.admin_did);
    const h = x.list.handover;
    if (isObj(h) && typeof h.admin_did === 'string' && DID.test(h.admin_did)) dids.add(h.admin_did);
    if (dids.size > LIMITS.admins) throw new WalkFailure('invalid');
  }
  const out: Record<string, ChainState> = {};
  for (const did of dids) {
    if (did === env.ownDid) { out[did] = env.own; continue; }
    try { out[did] = await env.adminChain(did); } catch (e) {
      // The admin this person trusts must verify (the host's own error passes through). Another admin that does not only leaves its versions unverified.
      if (did === anchored) throw e;
    }
  }
  return out;
}

/**
 * Walk the lists upward from `start`: each verifies against its predecessor with its own admin's chain (a change of admin needs the old
 * and the new admin; the `start` list is the one this person's anchor vouches for). A list a later one hash-links to may have a signer
 * removed since (it is endorsed by the later list); the newest accepted one must be strictly valid or be the pin.
 * `only`: a list of another admin ends the walk (admin path: this person handed over, or something is wrong).
 * `byAnchor`: the start list may be a change of admin with one signature, because this person's anchor vouches for it.
 */
async function walk(env: WalkEnv, seen: Entry[], start: number, chains: Record<string, ChainState>, pin: TeamPin | null, only: string | null, byAnchor = only === null): Promise<{ accepted: number; rejected: Verified['rejected'] }> {
  const strict: boolean[] = [];
  let lastOk = start - 1;
  let walkError: unknown = null;
  for (let i = start; i < seen.length; i++) {
    const { list, env: e } = seen[i];
    if (only !== null && list.admin_did !== only) {
      if (list.handover?.admin_did === only && list.prev === seen[i - 1]?.hash && lastOk === i - 1 && strict[i - 1] && chains[list.admin_did]) {
        // The admin handed over away from this person (both signatures, linked to the list this person signed): they are a member now
        // and must anchor the new admin themselves. Only a hand-over that verifies is reported (the host may move its pin to it).
        try {
          await env.dk.verifyMemberList(e, { chain: chains[list.admin_did], oldAdminChain: env.own, prev: seen[i - 1].list, ...(pin ? { pin } : {}), linked: false });
          if (pin) env.dk.checkTeamPin(list.version, seen[i].hash, pin);
        } catch (err) { throw isDkError(err) && (codeOf(err) === 'ROLLBACK' || codeOf(err) === 'FORK') ? reasonOf(err) : new WalkFailure('rejected', list.version); }
        throw new WalkFailure('anchor_missing', list.version, { version: list.version, hash: seen[i].hash, adminDid: list.admin_did });
      }
      throw new WalkFailure('rejected', list.version);
    }
    const chain = chains[list.admin_did];
    const oldChain = list.handover ? chains[list.handover.admin_did] : undefined;
    if (!chain || (list.handover && !oldChain)) { walkError = new WalkFailure('admin_chain_invalid', list.version); break; }
    const step = i > 0 ? { prev: seen[i - 1].list } : { prev: null };
    // `anchored` (a change of admin with one signature, because the members' own statements stand in) only for the list the anchor vouches for.
    const base = { chain, ...(oldChain ? { oldAdminChain: oldChain } : {}), ...step, anchored: byAnchor && i === start, ...(pin ? { pin } : {}) };
    try {
      await env.dk.verifyMemberList(e, { ...base, linked: false });
      strict[i] = true;
    } catch (err) {
      const next = seen[i + 1];
      if (!next || next.list.prev !== seen[i].hash) { walkError = err; break; }
      try { await env.dk.verifyMemberList(e, { ...base, linked: true }); strict[i] = false; } catch (err2) { walkError = err2; break; }
    }
    lastOk = i;
  }
  if (lastOk < start) throw reasonOf(walkError ?? new WalkFailure('unavailable'));
  let accepted = lastOk;
  while (accepted >= start && !strict[accepted] && !(pin && seen[accepted].list.version === pin.version && seen[accepted].hash === pin.hash)) accepted--;
  if (accepted < start) throw reasonOf(walkError);
  let rejected: Verified['rejected'] = null;
  if (accepted < lastOk) rejected = { version: seen[accepted + 1].list.version, code: 'NOT_ACTIVE' };
  else if (lastOk + 1 < seen.length) rejected = { version: seen[lastOk + 1].list.version, code: codeOf(walkError) || (walkError instanceof WalkFailure ? walkError.reason : 'INVALID') };
  return { accepted, rejected };
}

/**
 * What the verified walk leaves: the hash chain below the walk's start, the pin, and the members' own leaves judged over ALL versions
 * held. Only members the accepted head names are judged, so a leave of someone long gone costs nothing.
 */
async function conclude(env: WalkEnv, history: History, accepted: number, pin: TeamPin | null, rejected: Verified['rejected']): Promise<Verified> {
  const { seen, leaves } = history;
  const best = seen[accepted];
  for (let i = 1; i <= accepted; i++) if (seen[i].list.prev !== seen[i - 1].hash) throw new WalkFailure('gap', seen[i].list.version);
  if (pin) {
    try { env.dk.checkTeamPin(best.list.version, best.hash, pin); } catch (e) { throw reasonOf(e); }
    const at = seen[pin.version - 1];
    if (!at || at.hash !== pin.hash) throw new WalkFailure('fork', pin.version);
  }
  const named = new Set(best.list.members.map((m) => m.did));
  const byMember = new Map<string, LeafEntry[]>();
  for (const l of leaves.values()) {
    if (!named.has(l.memberDid) || l.memberDid === best.list.admin_did) continue;
    const mine = byMember.get(l.memberDid);
    if (mine) mine.push(l); else byMember.set(l.memberDid, [l]);
  }
  const left = new Set<string>();
  const priority = new Set(env.judgeFirst ?? []);
  const order = [...byMember.keys()].sort((x, y) => Number(priority.has(y)) - Number(priority.has(x)));
  let judged = 0;   // members of the budget whose chain was obtained
  let asked = 0;    // chains asked for beyond the named ones
  for (const did of order) {
    const first = priority.has(did);
    if (!first && (judged >= LIMITS.leaversJudged || asked >= LIMITS.leaverChainAsks)) continue;   // the surplus is ignored: a leave that is not judged is not a leave
    let chain: ChainState | null = null;
    if (did === env.ownDid) chain = env.own;
    else { if (!first) asked++; try { chain = await env.leaverChain(did); } catch { chain = null; } }
    if (!chain) continue;                         // the leave cannot be confirmed: ignored, the person stays as the lists name them
    if (!first) judged++;                         // only a member whose chain was obtained counts against the budget
    for (const l of byMember.get(did)!.slice(0, LIMITS.leavesPerMember)) {
      let x;
      try { x = await env.dk.verifyLeave({ leave: l.leave, sig: l.sig }, { chain, expect: { team_id: env.teamId } }); } catch { continue; /* not a leave */ }
      if (x.member_did !== did || x.list_version > best.list.version) continue;
      let continuous = true;
      for (let v = x.list_version; v <= best.list.version && continuous; v++) if (!seen[v - 1].list.members.some((m) => m.did === did)) continuous = false;
      if (continuous) { left.add(did); break; }
    }
  }
  return {
    adminDid: best.list.admin_did, version: best.list.version, hash: best.hash, head: best.list, left, rejected,
    members: best.list.members.filter((m) => !left.has(m.did)).map((m) => ({ did: m.did, name: m.name })),
  };
}

/**
 * A member's check: this person's own (already verified) anchor names `anchorAdmin`; the walk starts at the first list that admin
 * signed and follows any hand-over the anchored admin co-signed.
 */
export async function verifyAsMember(env: WalkEnv, history: History, anchorAdmin: string, pin: TeamPin | null, opts: { anchorNewer?: boolean } = {}): Promise<Verified> {
  const { seen } = history;
  // The walk starts at the FIRST list of the anchored admin: a later change of admin back to them needs the hand-over of the admin before
  // (a former admin does not take the team back alone). One exception, and only the host can grant it: `anchorNewer` says this person's
  // anchor is NEWER than the one the pinned list was accepted under, so this person decided again, knowingly, to trust that admin from here
  // on. Then the walk starts at the LATEST run of that admin that begins above the pin (the lists below are carried by the hash links).
  const runs: number[] = [];
  for (let i = 0; i < seen.length; i++) if (seen[i].list.admin_did === anchorAdmin && (i === 0 || seen[i - 1].list.admin_did !== anchorAdmin)) runs.push(i);
  let start = runs.length ? runs[0] : -1;
  if (opts.anchorNewer === true && pin) {
    const above = runs.filter((i) => seen[i].list.version > pin.version);
    if (above.length) start = above[above.length - 1];
  }
  if (start < 0) throw new WalkFailure('unavailable');
  const chains = await adminChainsOf(env, seen, anchorAdmin);
  const { accepted, rejected } = await walk(env, seen, start, chains, pin, null);
  return conclude(env, history, accepted, pin, rejected);
}

/**
 * The admin's check: no anchor, this person's own chain is the root, and EVERY list from the first must be theirs (a team whose first
 * list another admin signed was handed over to this person, who then has an anchor and takes {@link verifyAsMember}). A later list of
 * another admin is a hand-over away from them: `anchor_missing` carrying the hand-over.
 */
export async function verifyAsAdmin(env: WalkEnv, history: History, pin: TeamPin | null): Promise<Verified> {
  const { seen } = history;
  if (seen.length === 0 || seen[0].list.admin_did !== env.ownDid) throw new WalkFailure('anchor_missing');
  const chains = await adminChainsOf(env, seen, env.ownDid);
  const { accepted, rejected } = await walk(env, seen, 0, chains, pin, env.ownDid);
  return conclude(env, history, accepted, pin, rejected);
}

/**
 * The check of an admin who GOT the team by a hand-over and whose own anchor (to the admin before) no longer verifies, because the device
 * that signed it is gone. Their own device chain is the root, as for the founding admin: the walk starts at the first list this person
 * signed as admin. When that list took the team over, it must carry the hand-over signed by both (never the one-signature exception an
 * anchor allows), and the lists below it are carried by the hash links. The accepted head must name this person as admin and be signed by a
 * device they have now (or be the pin). Everything else is the ordinary walk.
 */
export async function verifyAsAdminByHandover(env: WalkEnv, history: History, pin: TeamPin | null): Promise<Verified> {
  const { seen } = history;
  const start = seen.findIndex((x) => x.list.admin_did === env.ownDid);
  if (start < 0) throw new WalkFailure('anchor_missing');
  const chains = await adminChainsOf(env, seen, env.ownDid);
  const { accepted, rejected } = await walk(env, seen, start, chains, pin, null, false);
  if (seen[accepted].list.admin_did !== env.ownDid) throw new WalkFailure('anchor_missing', seen[accepted].list.version);
  return conclude(env, history, accepted, pin, rejected);
}

/** A list the admin may confirm in person and sign again. It is NOT verified: nothing may be honoured because of it. */
export interface ListToConfirm {
  version: number;
  hash: string;
  head: MemberList;
  /** Everyone the head names, with the date (epoch s, as signed) of the version since which every list has named them. */
  members: { did: string; name: string; since: number }[];
  /** Members whose own signed leave applies. */
  left: Set<string>;
}

/**
 * The newest list of a team whose admin is this person, when only ONE thing is wrong with it: the device that signed it is no longer
 * theirs (a recovery with the master code, or the signing computer was removed). Everything a machine can check is checked:
 * every list from this person's first one on, signature, check and the point in the device list it names (hap-core's rule for a list that
 * a later one endorses), every hand-over with both signatures, every hash link down to version 1, and this gateway's pin when it has one.
 *
 * What it cannot see, and why a person must confirm: a hostile server that shows an OLDER list, and a list that a removed device signed
 * later with an older date. So the caller shows the names, asks for a member's {@link teamListCode}, and signs the next version on exactly
 * this hash. null: the list stands as it is (its signer is still a device of this person), there is nothing to repair.
 */
export async function listToConfirm(env: WalkEnv, history: History, pin: TeamPin | null): Promise<ListToConfirm | null> {
  const { seen } = history;
  const last = seen.length - 1;
  const start = seen.findIndex((x) => x.list.admin_did === env.ownDid);
  if (start < 0 || seen[last].list.admin_did !== env.ownDid) throw new WalkFailure('anchor_missing');
  const signer = env.own.devices[seen[last].list.key_id];
  if (!signer) throw new WalkFailure('invalid', seen[last].list.version);
  if (signer.removed_seq === null) return null;
  const chains = await adminChainsOf(env, seen, env.ownDid);
  for (let i = start; i <= last; i++) {
    const { list, env: e } = seen[i];
    const chain = chains[list.admin_did];
    const oldAdminChain = list.handover ? chains[list.handover.admin_did] : undefined;
    if (!chain || (list.handover && !oldAdminChain)) throw new WalkFailure('admin_chain_invalid', list.version);
    try {
      await env.dk.verifyMemberList(e, { chain, ...(oldAdminChain ? { oldAdminChain } : {}), prev: i > 0 ? seen[i - 1].list : null, ...(pin ? { pin } : {}), linked: true });
    } catch (err) { throw reasonOf(err); }
  }
  const v = await conclude(env, history, last, pin, null);
  const members = v.head.members.map((m) => {
    let i = last;
    while (i > 0 && seen[i - 1].list.members.some((x) => x.did === m.did)) i--;
    return { did: m.did, name: m.name, since: seen[i].list.created_at };
  });
  return { version: v.version, hash: v.hash, head: v.head, members, left: v.left };
}

/**
 * The code of one member list: 24 digits in groups of four, as an identity code, from the team id and the hash of the WHOLE list under a
 * label of its own (`sha256("suveren-team-list-code-v1" || 0x00 || team_id || 0x00 || list_hash)`, first 10 bytes, mod 10^24). A list has freely chosen
 * parts (dates, names, a nonce), so a short code could be matched by trying variants; 24 digits cannot.
 */
export async function teamListCode(teamId: string, listHash: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`suveren-team-list-code-v1\u0000${teamId}\u0000${listHash}`)));
  let n = 0n;
  for (let i = 0; i < 10; i++) n = (n << 8n) | BigInt(digest[i]);
  return ((n % 10n ** 24n).toString().padStart(24, '0').match(/.{4}/g) as string[]).join(' ');
}
