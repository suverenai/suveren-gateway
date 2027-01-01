/**
 * The join of a new member to a team, on this computer (DEC-73, design 20.21.5; build step 4): the member's part (compare
 * the admin's identity code, sign the anchor "I trust this admin for this team") and the admin's part (compare the member's
 * identity code, see the member's anchor, sign member list version n+1).
 *
 * What the screens may rely on, all enforced HERE and not by the page:
 *   - each side shows only its OWN code, computed from the DID in the vault or the chain, never one the Authority Server names;
 *   - the other person's code is typed on the screen and compared HERE with `identityCode(did)` of the DID the Authority Server
 *     named. Three wrong codes close that join on this side (`tries_used`); a right code is remembered in memory (a restart
 *     asks again) for 30 minutes and only for that team and that DID;
 *   - nothing is signed before its comparison matched: the member's anchor needs the admin's code to have matched, the admin's
 *     list needs the member's code to have matched AND the member's anchor to verify against the member's own chain (hap-core
 *     `verifyAnchor`, naming this team and this admin). The Authority Server enforces only what it can see;
 *   - the touch (the check of this computer) is the step: the helper builds the prompt from the object that is signed
 *     (lib/platform-checks.ts, packages/unlock-helper/DESIGN.md 3.3), so the page cannot say what the touch is for.
 *
 * Step 3 (team trust: pins, the verified head list) owns the verified head list; this file takes it as {@link TeamTrustPort}
 * (MandateGrants.teamTrustPort(), pinned admin, rollback refused) and has no verifier of its own.
 *
 * Codes only in refusals, never a signature, nonce, key or name in a log. Wording is the maintainer's (see the page's texts).
 */

import { randomBytes } from 'node:crypto';
import type { ChainState, MemberList, TeamAnchor, TeamMember } from '@hap/core/device-keys';
import { platformCheckKey, platformCheckProof } from '@suveren/unlock-helper';
import type { Vault } from './vault';
import { deviceKeys, isDeviceKeysError } from './device-keys-lazy';
import type { DeviceChainStore } from './device-chain-store';
import { asErrorCode } from './device-as-client';
import { loadDeviceSigningKey } from './e2e-key-manager';
import { GrantRefusal, type MandateGrants, type Session, type TeamTrustPort, TeamTrustUnavailable } from './mandate-grants';
import { CheckError, passwordCheckRefusal, type CheckAuth, type CheckKeyStore, type PlatformChecks } from './platform-checks';

export const MAX_TRIES = 3;
/** A matched comparison stays good this long (epoch ms), then the code is asked again. */
export const MATCH_TTL_MS = 30 * 60_000;

const TEAM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const USER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const digitsOf = (s: string): string => s.replace(/\D/g, '');

/** A refusal with a neutral code (the page maps it to its words). `status` is the HTTP status the route answers. */
export class JoinRefusal extends Error {
  constructor(readonly code: string, readonly status = 422, readonly extra: Record<string, unknown> = {}) {
    super(code);
    this.name = 'JoinRefusal';
  }
}

const refuse = (code: string, status = 422, extra?: Record<string, unknown>): never => { throw new JoinRefusal(code, status, extra); };

/**
 * The tries and the matches of one side of a join. Pure (a clock in, nothing else), kept apart from the network code so a test
 * can run every rule: 3 tries, then locked; a match is for one (team, DID) only and runs out.
 */
export class CodeGate {
  private readonly tries = new Map<string, number>();
  private readonly matches = new Map<string, number>();
  constructor(private readonly now: () => number = () => Date.now(), private readonly max = MAX_TRIES, private readonly ttlMs = MATCH_TTL_MS) {}

  /**
   * `key` names the side, the team and the other person's DID: a match for one DID never counts for another. `matchKey`: where a match is kept
   * when it must be narrower than what the tries are counted for.
   */
  attempt(key: string, expectedCode: string, typed: string, matchKey = key): { match: true } | { match: false; triesLeft: number } {
    const used = this.tries.get(key) ?? 0;
    if (used >= this.max) return refuse('tries_used', 423, { triesLeft: 0 });
    const t = digitsOf(typed);
    if (t.length > 0 && t === digitsOf(expectedCode)) {
      this.tries.delete(key);
      this.matches.set(matchKey, this.now() + this.ttlMs);
      return { match: true };
    }
    this.tries.set(key, used + 1);
    return { match: false, triesLeft: this.max - used - 1 };
  }

  matched(key: string): boolean {
    const until = this.matches.get(key);
    if (until === undefined) return false;
    if (until <= this.now()) { this.matches.delete(key); return false; }
    return true;
  }

  triesLeft(key: string): number {
    return Math.max(0, this.max - (this.tries.get(key) ?? 0));
  }

  /** The join ended (withdrawn, done, the other person changed): start over. */
  forget(key: string): void {
    this.tries.delete(key);
    this.matches.delete(key);
  }
}

export interface TeamJoinDeps {
  vault: Vault;
  store: DeviceChainStore;
  grants: MandateGrants;
  checks?: PlatformChecks;
  checkStore?: CheckKeyStore;
  /** Step 3's verified head list (`MandateGrants.teamTrustPort()`): `null` is a team with no list; a thrown TeamTrustUnavailable is "cannot say" and nothing is signed. */
  trust: TeamTrustPort;
  /** Epoch seconds. */
  now?: () => number;
  /** Epoch ms, for the gate. */
  nowMs?: () => number;
}

export interface MemberView {
  yourCode: string;
  triesLeft: number;
  /** This side compared the admin's code (in memory; lost on a restart). */
  compared: boolean;
  /** This person's anchor for the team is stored at the Authority Server: they are waiting for the admin. */
  anchored: boolean;
  /**
   * Where the team's member list stands for this person, as THIS gateway verified it: `none` (no list yet, or it cannot be verified
   * yet), `listed` (the verified list names this person), `unlisted` (a verified list exists and does not name this person: an
   * existing member the admin has not added yet), `again` (this person's own statement about the admin was signed by a device they no
   * longer have: they compare the admin's code and sign it again; the admin does nothing).
   */
  list: 'none' | 'listed' | 'unlisted' | 'again';
}

export interface AdminRequest {
  userId: string;
  /** The name from the sign-up: NOT checked, the screen says so. */
  memberName: string;
  /** The request carries a root DID (a chain account). Without one this screen cannot join the person. */
  hasDid: boolean;
  triesLeft: number;
  compared: boolean;
  /** The member's anchor: none yet, valid against the member's own chain naming this team and this admin, or not valid. */
  anchor: 'none' | 'ok' | 'invalid';
}

export interface AdminView {
  yourCode: string;
  requests: AdminRequest[];
  /** The newest list this gateway verified, or null: the team has no list yet (the admin starts it). */
  list: { version: number } | null;
  /** How many devices of this person's chain can sign a list (an active device with a check key): version 1 needs two (P1: one device alone is the team's root with no recovery). */
  signingDevices: number;
  /** The name version 1 would carry for the admin (the account's name at the Authority Server, a label, never an identity): shown before it is signed. */
  yourName: string;
  /** Active members the list does not name yet (an existing team moving onto the list): the same steps as a request, no request behind them. */
  existing: AdminRequest[];
}

export class TeamJoin {
  private readonly now: () => number;
  readonly memberGate: CodeGate;
  readonly adminGate: CodeGate;
  /** The spent anchors whose one fresh list check already ran (team, person, list version it admitted in): after that, the 30 s hold. */
  private readonly freshChecked = new Set<string>();

  constructor(readonly d: TeamJoinDeps) {
    this.now = d.now ?? (() => Math.floor(Date.now() / 1000));
    this.memberGate = new CodeGate(d.nowMs);
    this.adminGate = new CodeGate(d.nowMs);
  }

  /** Does this gateway have a device chain? Both parts exist only then. */
  active(): boolean {
    return this.d.store.exists();
  }

  // ─── shared ──────────────────────────────────────────────────────────────

  async session(): Promise<Session> {
    try { return await this.d.grants.approvalSession(); } catch (e) { throw asJoinRefusal(e); }
  }

  async call(s: Session, method: string, path: string, body?: unknown) {
    try { return await this.d.grants.asCall(s, method, path, body); } catch (e) { throw asJoinRefusal(e); }
  }

  teamId(v: unknown): string {
    if (typeof v !== 'string' || !TEAM_ID.test(v)) return refuse('bad_request', 400);
    return v;
  }

  userId(v: unknown): string {
    if (typeof v !== 'string' || !USER_ID.test(v)) return refuse('bad_request', 400);
    return v;
  }

  /**
   * Sign `object` with this computer's device key and its check: one touch. `focus` picks the member a list's prompt names.
   * `auth`: the unlock password typed for this signature (the password check key); a Touch ID key ignores it.
   */
  async signWithCheck(s: Session, object: object, focus?: string, previous?: object, auth?: CheckAuth): Promise<{ sig: string; check: { signature: string } }> {
    const { d } = this;
    const dk = await deviceKeys();
    if (!d.checks || !d.checkStore) return refuse('no_check_key');
    let checkKey;
    try { checkKey = d.checkStore.read(); } catch { return refuse('check_key_unreadable'); }
    const device = s.own.devices[s.stored.keyId];
    if (!checkKey || !device?.check || !dk.checkKeysEqual(device.check, platformCheckKey(checkKey.publicKey))) return refuse('no_check_key');
    const signing = loadDeviceSigningKey(d.vault);
    if (!signing || (await dk.keyIdOf(signing.publicKey)) !== s.stored.keyId) return refuse('key_mismatch');
    const sig = await dk.signObject(object, signing.privateSeed);
    try {
      const check = await d.checks.sign(checkKey, dk.signedBytes(object), focus, previous ? dk.signedBytes(previous) : undefined, auth);
      return { sig, check: platformCheckProof(check.signature) };
    } catch (e) {
      const pw = passwordCheckRefusal(e);
      if (pw) return refuse(pw.code, pw.status, pw.extra);
      if (e instanceof CheckError) return refuse('check_failed', 422, { reason: e.helperCode ?? e.code });
      throw e;
    }
  }

  // ─── the member's part ───────────────────────────────────────────────────

  /** The admin's root DID as the Authority Server names it for this team (a requester may read it). */
  private async adminDidFor(s: Session, teamId: string): Promise<string> {
    const r = await this.call(s, 'GET', `/api/teams/${encodeURIComponent(teamId)}/trust`);
    if (r.status === 404) return refuse('team_unknown', 404);
    if (r.status !== 200 || !isObj(r.body)) return refuse('as_answer_invalid', 502);
    const did = r.body.admin_did;
    if (typeof did !== 'string' || !did.startsWith('did:key:')) return refuse('admin_unknown', 409);
    return did;
  }

  private memberKey(teamId: string, adminDid: string): string { return `m:${teamId}:${adminDid}`; }

  /** `admitted`: the list version this anchor already admitted the person in (a spent anchor: a person removed and added again signs a new one), or null. */
  private async ownAnchorOf(s: Session, teamId: string): Promise<{ anchor: TeamAnchor; hash: string; admitted: number | null } | null> {
    const r = await this.call(s, 'GET', `/api/teams/${encodeURIComponent(teamId)}/anchor`);
    if (r.status !== 200 || !isObj(r.body)) return refuse('as_answer_invalid', 502);
    const a = r.body.anchor;
    if (a === null || a === undefined) return null;
    if (!isObj(a) || !isObj(a.anchor) || typeof a.hash !== 'string') return refuse('as_answer_invalid', 502);
    return { anchor: a.anchor as unknown as TeamAnchor, hash: a.hash, admitted: Number.isSafeInteger(a.admitted_in_version) ? (a.admitted_in_version as number) : null };
  }

  /** Step 1 of the member's column: the member's own code and where this side stands. */
  async memberView(teamIdIn: unknown): Promise<MemberView> {
    const teamId = this.teamId(teamIdIn);
    const dk = await deviceKeys();
    const s = await this.session();
    const adminDid = await this.adminDidFor(s, teamId);
    const key = this.memberKey(teamId, adminDid);
    const mine = await this.ownAnchorOf(s, teamId);
    // A spent anchor: the admin used it to add this person (owner's walk 2026-12-30). A refusal this gateway recorded before the add
    // ("not on the list") may still be held for up to 30 s; it must not answer here, or the page offers the compare step again.
    // Once per spent anchor (per list version it admitted in): a person later taken off the list, page open, polls every 5 s, and each
    // poll must not become a full verification against the Authority Server; after the one fresh check the normal hold applies.
    const spent = !!mine && mine.anchor.member_did === s.stored.rootDid && mine.anchor.admin_did === adminDid && mine.admitted !== null;
    const freshKey = spent ? `${teamId}:${s.stored.rootDid}:${mine!.admitted}` : '';
    const fresh = spent && !this.freshChecked.has(freshKey);
    if (fresh) this.freshChecked.add(freshKey);
    return {
      yourCode: await dk.identityCode(s.stored.rootDid),
      triesLeft: this.memberGate.triesLeft(key),
      compared: this.memberGate.matched(key),
      // (A statement signed by a device that is gone counts for nobody: the person is not waiting for the admin, they sign it again.)
      anchored: !!mine && mine.anchor.admin_did === adminDid && mine.admitted === null && dk.isActive(s.own, mine.anchor.key_id),
      list: await this.listStateOf(s, teamId, fresh),
    };
  }

  /** What this gateway's own verification says about the list and this person. Never the Authority Server's word. */
  private async listStateOf(s: Session, teamId: string, fresh = false): Promise<'none' | 'listed' | 'unlisted' | 'again'> {
    let head;
    try { head = await this.d.trust.head(teamId, s, fresh ? { fresh: true } : undefined); } catch (e) {
      if (e instanceof TeamTrustUnavailable) {
        // A list exists but this person cannot verify it yet: no anchor of their own (never compared the admin) or not named on it.
        if (e.code === 'team_anchor_invalid') return 'again';
        return e.code === 'team_anchor_missing' || e.code === 'team_not_a_member' ? 'unlisted' : 'none';
      }
      throw e;
    }
    if (!head) return 'none';
    return head.list.members.some(m => m.did === s.stored.rootDid) ? 'listed' : 'unlisted';
  }

  /** Step 2: the typed code against `identityCode(admin_did)` of the DID the Authority Server names. */
  async memberCheck(teamIdIn: unknown, typed: unknown): Promise<{ match: true } | { match: false; triesLeft: number }> {
    const teamId = this.teamId(teamIdIn);
    if (typeof typed !== 'string' || typed.length > 64) return refuse('bad_request', 400);
    const dk = await deviceKeys();
    const s = await this.session();
    const adminDid = await this.adminDidFor(s, teamId);
    return this.memberGate.attempt(this.memberKey(teamId, adminDid), await dk.identityCode(adminDid), typed);
  }

  /** Step 3: the touch signs the anchor. Refused until the admin's code matched. */
  async memberAnchor(teamIdIn: unknown, auth?: CheckAuth): Promise<{ stored: true }> {
    const teamId = this.teamId(teamIdIn);
    const dk = await deviceKeys();
    const s = await this.session();
    const adminDid = await this.adminDidFor(s, teamId);
    const key = this.memberKey(teamId, adminDid);
    if (!this.memberGate.matched(key)) return refuse('not_compared', 409);
    const head = await this.ownAnchorOf(s, teamId);
    // A new identity (another root DID) starts a new line: version 1, prev null (the Authority Server and hap-core refuse a prev of another member DID).
    const prev = head && head.anchor.member_did === s.stored.rootDid ? head : null;
    // One match, one anchor: the match is used up once the anchor is stored, so a spent anchor never re-opens the touch step.
    // (Only while the device that signed it is still one of this person's: after it is gone nobody accepts that statement, and the next one is signed.)
    if (prev && prev.anchor.admin_did === adminDid && prev.admitted === null && dk.isActive(s.own, prev.anchor.key_id)) { this.memberGate.forget(key); return { stored: true }; }   // already said and not used yet; nothing new to sign (a spent anchor: removed and added again, sign the next one)
    const anchor = dk.buildAnchor({
      member_did: s.stored.rootDid, team_id: teamId, admin_did: adminDid,
      version: prev ? prev.anchor.version + 1 : 1, prev: prev ? prev.hash : null,
      key_id: s.stored.keyId, chain_seq: s.own.head.seq, chain_head: s.own.head.hash,
      created_at: this.now(), nonce: dk.b64uEncode(randomBytes(16)),
    });
    const { sig, check } = await this.signWithCheck(s, anchor, undefined, undefined, auth);
    const body = { anchor, sig, check };
    let r = await this.call(s, 'POST', `/api/teams/${encodeURIComponent(teamId)}/anchor`, body);
    if (r.status === 409 && asErrorCode(r.body) === 'CHAIN_HEAD_MOVED') r = await this.call(s, 'POST', `/api/teams/${encodeURIComponent(teamId)}/anchor`, body);
    if (r.status !== 200 && r.status !== 201) return refuse(asErrorCode(r.body) ?? 'anchor_refused', r.status === 409 ? 409 : 422);
    this.memberGate.forget(key);
    await this.verifyAgain();   // a member who signed again accepts the team at once, not after the 30 s an older refusal is kept
    return { stored: true };
  }

  /** The member's side is over (withdrawn, joined): the next join starts with three tries again. */
  memberForget(teamIdIn: unknown, adminDid: string): void {
    this.memberGate.forget(this.memberKey(this.teamId(teamIdIn), adminDid));
  }

  // ─── the admin's part ────────────────────────────────────────────────────

  private adminKey(teamId: string, userId: string, memberDid: string): string { return `a:${teamId}:${userId}:${memberDid}`; }

  private async requestsOf(s: Session, teamId: string): Promise<Array<{ userId: string; memberDid: string | null; memberName: string }>> {
    const r = await this.call(s, 'GET', `/api/groups/${encodeURIComponent(teamId)}/requests`);
    if (r.status === 403) return refuse('not_admin', 403);
    if (r.status !== 200 || !isObj(r.body) || !Array.isArray(r.body.requests)) return refuse('as_answer_invalid', 502);
    const out: Array<{ userId: string; memberDid: string | null; memberName: string }> = [];
    for (const q of r.body.requests) {
      if (!isObj(q) || typeof q.userId !== 'string') continue;
      const did = typeof q.memberDid === 'string' && q.memberDid.startsWith('did:key:') ? q.memberDid : null;
      const name = typeof q.memberName === 'string' && q.memberName ? q.memberName : typeof q.name === 'string' ? q.name : q.userId;
      out.push({ userId: q.userId, memberDid: did, memberName: name });
    }
    return out;
  }

  /** Active members the Authority Server says the head list does not name. Admin only (it answers 403 to anyone else). */
  async unlistedOf(s: Session, teamId: string): Promise<Array<{ userId: string; memberDid: string | null; memberName: string }>> {
    const r = await this.call(s, 'GET', `/api/teams/${encodeURIComponent(teamId)}/unlisted`);
    if (r.status === 403) return refuse('not_admin', 403);
    // No such route: an Authority Server from before this step (or device keys off there). Not "the team is unknown".
    if (r.status === 404) return refuse('as_too_old', 409);
    if (r.status !== 200 || !isObj(r.body) || !Array.isArray(r.body.members)) return refuse('as_answer_invalid', 502);
    const out: Array<{ userId: string; memberDid: string | null; memberName: string }> = [];
    for (const q of r.body.members) {
      if (!isObj(q) || typeof q.user_id !== 'string') continue;
      const did = typeof q.did === 'string' && q.did.startsWith('did:key:') ? q.did : null;
      out.push({ userId: q.user_id, memberDid: did, memberName: typeof q.name === 'string' && q.name ? q.name : q.user_id });
    }
    return out;
  }

  /** The member's anchor as the Authority Server carries it, verified here against the member's own chain. */
  async anchorState(s: Session, teamId: string, userId: string, memberDid: string): Promise<'none' | 'ok' | 'invalid'> {
    const dk = await deviceKeys();
    const r = await this.call(s, 'GET', `/api/teams/${encodeURIComponent(teamId)}/anchors/${encodeURIComponent(userId)}`);
    if (r.status !== 200 || !isObj(r.body)) return refuse('as_answer_invalid', 502);
    if (r.body.member_did !== memberDid) return 'invalid';
    const a = r.body.anchor;
    if (a === null || a === undefined) return 'none';
    if (!isObj(a)) return 'invalid';
    // An anchor that already admitted this person is spent (the Authority Server admits once): a person removed and added again signs a new one.
    if (Number.isSafeInteger(a.admitted_in_version)) return 'none';
    let chain: ChainState;
    try { chain = await this.d.grants.verifiedChainOf(memberDid, s); } catch (e) {
      if (e instanceof GrantRefusal && e.code === 'chain_unknown') return 'invalid';
      throw asJoinRefusal(e);
    }
    try {
      await dk.verifyAnchor({ anchor: a.anchor, sig: a.sig, check: a.check ?? undefined }, { chain, expect: { team_id: teamId, admin_did: s.stored.rootDid } });
      return 'ok';
    } catch (e) {
      if (isDeviceKeysError(e)) return 'invalid';
      throw e;
    }
  }

  /** Step 1 of the admin's column: the admin's own code and every request with where it stands. */
  async adminView(teamIdIn: unknown): Promise<AdminView> {
    const teamId = this.teamId(teamIdIn);
    const dk = await deviceKeys();
    const s = await this.session();
    const rowOf = async (q: { userId: string; memberDid: string | null; memberName: string }): Promise<AdminRequest> => {
      if (!q.memberDid) return { userId: q.userId, memberName: q.memberName, hasDid: false, triesLeft: 0, compared: false, anchor: 'none' };
      const key = this.adminKey(teamId, q.userId, q.memberDid);
      return {
        userId: q.userId, memberName: q.memberName, hasDid: true,
        triesLeft: this.adminGate.triesLeft(key), compared: this.adminGate.matched(key),
        anchor: await this.anchorState(s, teamId, q.userId, q.memberDid),
      };
    };
    const requests: AdminRequest[] = [];
    for (const q of await this.requestsOf(s, teamId)) requests.push(await rowOf(q));
    // The list this gateway verified. Without one nobody can be added yet: the admin starts it first, so no unlisted member is shown.
    const head = await this.verifiedHead(s, teamId);
    const existing: AdminRequest[] = [];
    if (head) {
      // An Authority Server without /unlisted has no "existing members" to offer; the join requests above still work.
      let unlisted: Awaited<ReturnType<TeamJoin['unlistedOf']>> = [];
      try { unlisted = await this.unlistedOf(s, teamId); } catch (e) { if (!(e instanceof JoinRefusal && e.code === 'as_too_old')) throw e; }
      for (const q of unlisted) existing.push(await rowOf(q));
    }
    return { yourCode: await dk.identityCode(s.stored.rootDid), requests, list: head ? { version: head.list.version } : null, signingDevices: dk.grantingDevices(s.own).length, yourName: await this.ownNameOf(s, teamId), existing };
  }

  /** The verified head list, or null when the team has none. An unverifiable list is a refusal (nothing is shown or signed on a guess). */
  private async verifiedHead(s: Session, teamId: string): Promise<{ list: MemberList; hash: string } | null> {
    try { return await this.d.trust.head(teamId, s); } catch (e) {
      if (e instanceof TeamTrustUnavailable) {
        // The Authority Server holds no list: the team has none yet (the admin starts it). Any other code is "cannot say".
        if (e.code === 'team_list_missing' && !this.d.trust.pinned?.(teamId)) return null;
        return refuse('trust_unavailable', 422, { reason: e.code });
      }
      throw e;
    }
  }

  /** A person to add: someone who asked to join, or an active member the list does not name yet. `request` is false for the second. */
  private async requestFor(s: Session, teamId: string, userId: string): Promise<{ memberDid: string; memberName: string; request: boolean }> {
    const q = (await this.requestsOf(s, teamId)).find(x => x.userId === userId);
    if (!q) {
      const e = (await this.unlistedOf(s, teamId)).find(x => x.userId === userId);
      if (!e) return refuse('no_join_request', 404);
      if (!e.memberDid) return refuse('member_has_no_chain', 409);
      return { memberDid: e.memberDid, memberName: e.memberName, request: false };
    }
    if (!q.memberDid) return refuse('member_has_no_chain', 409);
    return { memberDid: q.memberDid, memberName: q.memberName, request: true };
  }

  /** Step 2: the typed code against `identityCode(member_did)` of the DID in the request. */
  async adminCheck(teamIdIn: unknown, userIdIn: unknown, typed: unknown): Promise<{ match: true } | { match: false; triesLeft: number }> {
    const teamId = this.teamId(teamIdIn);
    const userId = this.userId(userIdIn);
    if (typeof typed !== 'string' || typed.length > 64) return refuse('bad_request', 400);
    const dk = await deviceKeys();
    const s = await this.session();
    const q = await this.requestFor(s, teamId, userId);
    return this.adminGate.attempt(this.adminKey(teamId, userId, q.memberDid), await dk.identityCode(q.memberDid), typed);
  }

  /** The newest verified list, from step 3's port (the pinned head; no other verifier exists). */
  async headList(s: Session, teamId: string): Promise<{ list: MemberList; hash: string }> {
    const head = await this.verifiedHead(s, teamId);
    if (!head) return refuse('no_member_list', 409);
    return head;
  }

  /**
   * Version 1 of the team's member list: the admin alone (hap-core: version 1 lists the admin only, no prev). The admin's own act
   * with a touch; nobody else is on it. Refused when the team already has a list, and when this person is not the team's admin.
   * Existing members and new people are added afterwards, one by one, each after a code comparison.
   */
  async adminCreateList(teamIdIn: unknown, auth?: CheckAuth, shownName?: unknown): Promise<{ version: number }> {
    const teamId = this.teamId(teamIdIn);
    const dk = await deviceKeys();
    const s = await this.session();
    // Only the admin may read the join requests: the Authority Server answers 403 to anyone else (not_admin). (Not /unlisted: an
    // older Authority Server has no such route and starting the list needs nothing new.)
    await this.requestsOf(s, teamId);
    // A list this gateway ever accepted is never started again, whatever the Authority Server now says (it could be hiding it).
    if (this.d.trust.pinned?.(teamId)) return refuse('list_exists', 409);
    if (await this.verifiedHead(s, teamId)) return refuse('list_exists', 409);
    // Version 1 makes this person's devices the root of the team's trust, and there is no recovery from a lost one yet: two devices that can
    // sign (a computer and a phone, or two computers), so that losing one is no loss of the team. The person adds the second first.
    if (dk.grantingDevices(s.own).length < 2) return refuse('second_device_needed', 409);
    let me: TeamMember;
    const name = await this.ownNameOf(s, teamId);
    // What the person was shown is what is signed: a name that changed since the screen was drawn starts again.
    if (shownName !== undefined && shownName !== name) return refuse('name_changed', 409);
    try { me = await dk.buildTeamMember(s.stored.rootDid, name); } catch { return refuse('list_invalid'); }
    const list = dk.buildMemberList({
      team_id: teamId, version: 1, prev: null, admin_did: s.stored.rootDid, members: [me], handover: null,
      key_id: s.stored.keyId, chain_seq: s.own.head.seq, chain_head: s.own.head.hash,
      created_at: this.now(), nonce: dk.b64uEncode(randomBytes(16)),
    });
    try { dk.validateMemberList(list); } catch { return refuse('list_invalid'); }
    // The helper describes version 1 (the admin alone) itself and names nobody.
    const { sig, check } = await this.signWithCheck(s, list, undefined, undefined, auth);
    const body = { list, sigs: [{ key_id: s.stored.keyId, sig, check }] };
    let r = await this.call(s, 'POST', `/api/teams/${encodeURIComponent(teamId)}/members`, body);
    if (r.status === 409 && asErrorCode(r.body) === 'CHAIN_HEAD_MOVED') r = await this.call(s, 'POST', `/api/teams/${encodeURIComponent(teamId)}/members`, body);
    if (r.status !== 201 && r.status !== 200) return refuse(asErrorCode(r.body) ?? 'list_refused', r.status === 409 ? 409 : 422);
    await this.verifyAgain();
    return { version: 1 };
  }

  /**
   * The list just changed: verify it again now, so the screens read the new head and not a refusal or an older head kept for up to
   * 30 s / 5 min. A failure here changes nothing that was signed; the next question verifies again.
   */
  async verifyAgain(): Promise<void> {
    try { await (this.d.grants as { teamTrustStatus?: (refresh: boolean) => Promise<unknown> }).teamTrustStatus?.(true); } catch { /* the next question verifies */ }
  }

  /** The admin's own name as the Authority Server holds it for this team (a label on the list, never an identity). */
  private async ownNameOf(s: Session, teamId: string): Promise<string> {
    const dk = await deviceKeys();
    const r = await this.call(s, 'GET', `/api/groups/${encodeURIComponent(teamId)}`);
    const me = r.status === 200 && isObj(r.body) && Array.isArray(r.body.members)
      ? r.body.members.find((m: unknown) => isObj(m) && typeof m.userId === 'string' && m.userId === (isObj(r.body) && isObj(r.body.group) ? r.body.group.createdBy : undefined))
      : undefined;
    const raw = isObj(me) && typeof me.name === 'string' ? me.name : '';
    return Array.from(raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim()).slice(0, dk.TEAM_MAX_NAME).join('') || 'Admin';
  }

  /** Step 5: the touch signs list version n+1. Refused until the code matched and the member's anchor verifies. */
  async adminAdd(teamIdIn: unknown, userIdIn: unknown, auth?: CheckAuth): Promise<{ version: number }> {
    const teamId = this.teamId(teamIdIn);
    const userId = this.userId(userIdIn);
    const dk = await deviceKeys();
    const s = await this.session();
    const q = await this.requestFor(s, teamId, userId);
    if (!this.adminGate.matched(this.adminKey(teamId, userId, q.memberDid))) return refuse('not_compared', 409);
    if ((await this.anchorState(s, teamId, userId, q.memberDid)) !== 'ok') return refuse('anchor_required', 409);
    const prev = await this.headList(s, teamId);
    if (prev.list.admin_did !== s.stored.rootDid) return refuse('not_admin', 403);
    if (prev.list.members.some(m => m.did === q.memberDid)) return refuse('already_member', 409);
    // A person who left (their own signed leave) or was removed is still named by the list until the admin signs it without them.
    // A new version must not copy them forward: the next version would name them again, and a gateway that already holds an
    // later version would honour them. The Authority Server's list route only ADDS (USE_REMOVE), so the removal is signed first.
    const offers = await this.call(s, 'GET', `/api/teams/${encodeURIComponent(teamId)}/offers`);
    if (offers.status !== 200 || !isObj(offers.body)) return refuse('as_answer_invalid', 502);
    if (leaversStillListed(offers.body, prev.list).length > 0) return refuse('remove_first', 409);
    const name = Array.from(q.memberName.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim()).slice(0, dk.TEAM_MAX_NAME).join('') || userId;
    let added: TeamMember;
    try { added = await dk.buildTeamMember(q.memberDid, name); } catch { return refuse('list_invalid'); }
    const members = [...prev.list.members, added].sort((a, b) => (a.did < b.did ? -1 : a.did > b.did ? 1 : 0));
    const list = dk.buildMemberList({
      team_id: teamId, version: prev.list.version + 1, prev: prev.hash, admin_did: s.stored.rootDid, members, handover: null,
      key_id: s.stored.keyId, chain_seq: s.own.head.seq, chain_head: s.own.head.hash,
      created_at: this.now(), nonce: dk.b64uEncode(randomBytes(16)),
    });
    try { dk.validateMemberList(list); } catch { return refuse('list_invalid'); }
    const { sig, check } = await this.signWithCheck(s, list, q.memberDid, prev.list, auth);
    const body = { list, sigs: [{ key_id: s.stored.keyId, sig, check }], ...(q.request ? { request_user_id: userId } : {}) };
    let r = await this.call(s, 'POST', `/api/teams/${encodeURIComponent(teamId)}/members`, body);
    if (r.status === 409 && asErrorCode(r.body) === 'CHAIN_HEAD_MOVED') r = await this.call(s, 'POST', `/api/teams/${encodeURIComponent(teamId)}/members`, body);
    if (r.status !== 201 && r.status !== 200) return refuse(asErrorCode(r.body) ?? 'list_refused', r.status === 409 ? 409 : 422);
    this.adminGate.forget(this.adminKey(teamId, userId, q.memberDid));
    await this.verifyAgain();
    return { version: list.version };
  }
}

/** The DIDs the Authority Server's offers say left or were removed that the verified head list still names (the next version must not copy them). */
export function leaversStillListed(offers: unknown, head: Pick<MemberList, 'members'>): string[] {
  const remove = isObj(offers) && Array.isArray(offers.remove) ? offers.remove : [];
  return remove.filter((x: unknown): x is { did: string } => isObj(x) && typeof x.did === 'string').map(x => x.did).filter(d => head.members.some(m => m.did === d));
}

/** The refusals of the shared grant code become this file's, so the route answers one shape. */
function asJoinRefusal(e: unknown): JoinRefusal | unknown {
  if (e instanceof JoinRefusal) return e;
  if (e instanceof GrantRefusal) {
    const status = e.code === 'locked' || e.code === 'not_signed_in' ? 401 : e.code === 'as_unreachable' || e.code === 'as_tls_mismatch' ? 502 : 422;
    return new JoinRefusal(e.code, status);
  }
  return e;
}
