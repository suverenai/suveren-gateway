/**
 * Changes of a team's member list after the join, on this computer (DEC-73 step 5, design 20.21.3 re-sign rule, 20.21.5 "Change of
 * admin" and "A new identity", 20.21.8). Builds on step 3's verifier (the verified head comes from {@link TeamTrustPort}) and step 4's
 * join (compare codes, anchor, signing with the touch): this file only adds what changes in a list that already exists.
 *
 *   admin:   remove someone (they left, were removed) · replace someone who took a new identity (a new join: codes compared again, a new
 *            anchor) · sign the same members again when the device that signed the list is gone (re-sign) · hand over (3 steps).
 *            The same for a computer that cannot check the list by itself, because the device that signed it is gone (a recovery with
 *            the master code, a new computer after the signing one was removed): the REPAIR. The admin sees every name, types the code
 *            of the list that a member's Team page shows, and signs exactly the list shown, without the people who left.
 *   member:  see that the admin changed (compare the new admin's code and anchor again: step 4's member screen does it).
 *
 * Deferred (DEC-82): a take-over by a member when the admin took a new identity (needs the two-person support confirmation first; removed).
 *
 * The Authority Server only POINTS (`GET /api/teams/:id/offers`). Everything that is signed is built from the list THIS gateway verified
 * and from the person's own
 * chain. Nothing is signed before the touch; the helper builds the touch prompt from the object and the list before it (`previous`), so
 * the page and the AI cannot say what the touch is for. Codes only in refusals.
 */
import { randomBytes } from 'node:crypto';
import type { MemberList, TeamMember } from '@hap/core/device-keys';
import { teamListCode, type ListToConfirm } from '@suveren/team-trust-walk';
import { deviceKeys, isDeviceKeysError } from './device-keys-lazy';
import { asErrorCode } from './device-as-client';
import { GrantRefusal, type Session, TeamTrustUnavailable } from './mandate-grants';
import { JoinRefusal, leaversStillListed, type TeamJoin } from './team-join';
import type { CheckAuth } from './platform-checks';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const DID = /^did:key:z[1-9A-HJ-NP-Za-km-z]{20,128}$/;
const refuse = (code: string, status = 422, extra?: Record<string, unknown>): never => { throw new JoinRefusal(code, status, extra); };

/** A hand-over the old admin started waits this long for the new admin (the Authority Server lets a proposal live 7 days). */
export const HANDOVER_CHOICE_SECONDS = 7 * 24 * 60 * 60;

/**
 * One signer of a member list, as hap-core's `verifySigner` checks it (that function is not exported): an ACTIVE device of the chain,
 * the signature over the list's signed bytes, the named head of the chain, and the device's check over the object hash. Throws a hap-core
 * error (`isDeviceKeysError`) when anything is wrong. Used to judge the new admin's signature before the old admin spends her touch.
 */
async function verifyOneSigner(dk: Awaited<ReturnType<typeof deviceKeys>>, list: MemberList, entry: unknown, chain: Parameters<typeof dk.checkNamedHead>[0]): Promise<void> {
  if (!isObj(entry) || entry.key_id !== list.key_id || typeof entry.sig !== 'string') return dk.fail('MALFORMED', 'the new admin\'s signature entry');
  const dev = chain.devices[list.key_id];
  if (!dev || dev.removed_seq !== null) return dk.fail('NOT_ACTIVE', 'not an active device of the new admin');
  let ok = false;
  try { ok = await dk.verifyEd25519(dk.b64uDecode(dev.sign_pub), dk.signedBytes(list), dk.b64uBytes(entry.sig, 64, 'sig')); } catch { ok = false; }
  if (!ok) return dk.fail('BAD_SIGNATURE');
  dk.checkNamedHead(chain, list.chain_seq, list.chain_head);
  if (dev.added_seq > list.chain_seq) return dk.fail('NOT_ACTIVE', 'device was not admitted at the named head');
  const ck = dk.checkKeyAt(chain, list.key_id, list.chain_seq);
  if (!ck || entry.check === undefined || entry.check === null) return dk.fail('CHECK_REQUIRED');
  let proof;
  try { proof = dk.validateCheckProof(ck.type, entry.check); } catch { return dk.fail('CHECK_REQUIRED', 'malformed check'); }
  if (!(await dk.verifyCheck(ck, await dk.objectHash(list), proof))) return dk.fail('CHECK_REQUIRED', 'check does not verify');
}

export type RemoveReason = 'left' | 'removed' | 'not_member';

export interface RemoveOffer { did: string; name: string; reason: RemoveReason }
export interface ReplaceOffer {
  oldDid: string;
  /** null while the person has not set up the new identity yet. */
  newDid: string | null;
  name: string;
  userId: string;
  triesLeft: number;
  compared: boolean;
  anchor: 'none' | 'ok' | 'invalid';
}
export interface HandoverView {
  you: 'old_admin' | 'new_admin';
  /** `named`: the old admin named her device; the new admin builds and signs. `signed`: the new admin signed; the old admin signs last. */
  stage: 'named' | 'signed';
  newAdminName: string | null;
}

export interface AdminChanges {
  role: 'admin';
  version: number;
  yourCode: string;
  remove: RemoveOffer[];
  replace: ReplaceOffer[];
  /** The device that signed the current list is gone: offer the same list again, signed by a device that stays. */
  resign: boolean;
  handover: HandoverView | null;
  /** Other members of the verified list a hand-over can name. */
  candidates: { did: string; name: string }[];
  /** The code of the list this gateway verified (24 digits). */
  listCode: string;
}
/** The list this computer could not verify, for the admin to confirm in person. Nothing is honoured because of it. */
export interface RepairChanges {
  role: 'repair';
  /** Exactly this list is signed again: the page sends version and hash back. */
  version: number;
  hash: string;
  /** Epoch s of the newest version, as signed. */
  changedAt: number;
  /** Everyone who stays, this person first. */
  members: { did: string; name: string; since: number; you: boolean }[];
  /** Still named, but they left or were removed: taken off in the same step. */
  off: RemoveOffer[];
  /** Somebody else stays on the list: a member's list code must match before anything is signed. */
  codeNeeded: boolean;
  compared: boolean;
  triesLeft: number;
}
export interface MemberChanges {
  role: 'member';
  /** The Authority Server names another admin than the one this person's anchor names: compare codes and anchor again. */
  adminChanged: boolean;
  /** The admin took a new identity and cannot sign: the admin must set up the team again (a take-over is deferred, DEC-82). */
  adminGone: boolean;
  /** This person is the proposed new admin of a hand-over. */
  handover: HandoverView | null;
  /** The code of the list this gateway verified, for the admin to ask for after they set up a new computer. null: no verified list here. */
  listCode: string | null;
}
export type TeamChanges = AdminChanges | MemberChanges | RepairChanges;

export interface TeamChangesDeps {
  join: TeamJoin;
  now?: () => number;
}

export class TeamListChanges {
  private readonly now: () => number;
  /** Whom the old admin chose at step 1 of a hand-over, and when (epoch s), per team. In memory: a restart forgets it and she asks again. */
  private readonly chosen = new Map<string, { did: string; at: number }>();
  constructor(private readonly d: TeamChangesDeps) {
    this.now = d.now ?? (() => Math.floor(Date.now() / 1000));
  }

  private get join(): TeamJoin { return this.d.join; }

  active(): boolean { return this.join.active(); }

  private path(teamId: string, rest: string): string { return `/api/teams/${encodeURIComponent(teamId)}${rest}`; }

  private async offersOf(s: Session, teamId: string): Promise<Record<string, any>> {
    const r = await this.join.call(s, 'GET', this.path(teamId, '/offers'));
    if (r.status === 403 || r.status === 404) return refuse('team_unknown', r.status);
    if (r.status !== 200 || !isObj(r.body)) return refuse('as_answer_invalid', 502);
    return r.body;
  }

  /** The verified head (step 3), or null when it cannot be had (blocked, stale, the admin's chain gone). */
  private async verifiedHead(s: Session, teamId: string): Promise<{ list: MemberList; hash: string } | null> {
    try { return await this.join.d.trust.head(teamId, s); } catch (e) {
      if (e instanceof TeamTrustUnavailable) return null;
      throw e;
    }
  }

  private async requireHead(s: Session, teamId: string): Promise<{ list: MemberList; hash: string }> {
    const h = await this.verifiedHead(s, teamId);
    if (!h) return refuse('trust_unavailable', 422);
    return h;
  }

  private async adminHead(s: Session, teamId: string): Promise<{ list: MemberList; hash: string }> {
    const h = await this.requireHead(s, teamId);
    if (h.list.admin_did !== s.stored.rootDid) return refuse('not_admin', 403);
    return h;
  }

  /**
   * A new version that keeps everybody (a replacement, a re-sign, a hand-over) must not copy forward someone who left or was removed:
   * the next version would name them again. The removal is signed first (the Authority Server's routes for these changes cannot remove).
   * Trusts the Authority Server's `offers.remove` to know who left; a leave it holds back is judged by every reader from the leaves.
   */
  private async noLeaversListed(s: Session, teamId: string, head: { list: MemberList }): Promise<void> {
    if (leaversStillListed(await this.offersOf(s, teamId), head.list).length > 0) return refuse('remove_first', 409);
  }

  /** The comparison is for ONE replacement: this person, this old identity, this new identity. */
  private replaceKey(teamId: string, userId: string, oldDid: string, newDid: string): string { return `r:${teamId}:${userId}:${oldDid}:${newDid}`; }

  // ─── what is on offer ────────────────────────────────────────────────────

  async status(teamIdIn: unknown): Promise<TeamChanges> {
    const teamId = this.join.teamId(teamIdIn);
    const dk = await deviceKeys();
    const s = await this.join.session();
    const offers = await this.offersOf(s, teamId);
    const head = await this.verifiedHead(s, teamId);
    const hand = await this.handoverOf(s, teamId);
    const handView = (h: NonNullable<typeof hand>, names?: Map<string, string>): HandoverView => ({ you: h.you, stage: h.stage, newAdminName: h.newDid && names ? names.get(h.newDid) ?? null : null });
    if (!head || head.list.admin_did !== s.stored.rootDid) {
      const anchor = await this.ownAnchorAdmin(s, teamId);
      const asAdmin = typeof offers.admin_did === 'string' ? offers.admin_did : null;
      if (!head && asAdmin === s.stored.rootDid) {
        const c = await this.repairOf(s, teamId, offers);
        if (c) return c.view;
      }
      return {
        role: 'member',
        // (A person is never asked to compare codes with themselves: an admin whose list cannot be checked here is not "a new admin".)
        adminChanged: !!asAdmin && !!anchor && anchor !== asAdmin && asAdmin !== s.stored.rootDid,
        adminGone: offers.admin_gone === true,
        handover: hand && hand.you === 'new_admin' ? handView(hand) : null,
        listCode: head ? await teamListCode(teamId, head.hash) : null,
      };
    }
    const names = new Map(head.list.members.map(m => [m.did, m.name]));
    const remove: RemoveOffer[] = [];
    for (const o of Array.isArray(offers.remove) ? offers.remove : []) {
      if (!isObj(o) || typeof o.did !== 'string' || o.did === s.stored.rootDid || !names.has(o.did)) continue;
      const reason: RemoveReason = o.reason === 'left' || o.reason === 'removed' ? o.reason : 'not_member';
      remove.push({ did: o.did, name: names.get(o.did)!, reason });
    }
    const replace: ReplaceOffer[] = [];
    for (const o of Array.isArray(offers.replace) ? offers.replace : []) {
      if (!isObj(o) || typeof o.old_did !== 'string' || typeof o.user_id !== 'string' || !names.has(o.old_did) || o.old_did === s.stored.rootDid) continue;
      const newDid = typeof o.new_did === 'string' && DID.test(o.new_did) ? o.new_did : null;
      const key = newDid ? this.replaceKey(teamId, o.user_id, o.old_did, newDid) : '';
      replace.push({
        oldDid: o.old_did, newDid, name: names.get(o.old_did)!, userId: o.user_id,
        triesLeft: newDid ? this.join.adminGate.triesLeft(key) : 0, compared: newDid ? this.join.adminGate.matched(key) : false,
        anchor: newDid ? await this.join.anchorState(s, teamId, o.user_id, newDid) : 'none',
      });
    }
    return {
      role: 'admin', version: head.list.version, yourCode: await dk.identityCode(s.stored.rootDid), remove, replace,
      resign: !dk.isActive(s.own, head.list.key_id),
      handover: hand && hand.you === 'old_admin' ? handView(hand, names) : null,
      candidates: head.list.members.filter(m => m.did !== s.stored.rootDid).map(m => ({ did: m.did, name: m.name })),
      listCode: await teamListCode(teamId, head.hash),
    };
  }

  // ─── the repair: a list this computer cannot verify, because the device that signed it is gone ───

  /** The tries count per team, whatever list the server shows. A match counts for this list with these people taken off: when either changes, the code is asked again. */
  private repairTries(teamId: string): string { return `l:${teamId}`; }
  private repairKey(teamId: string, hash: string, off: string[]): string { return `l:${teamId}:${hash}:${[...off].sort().join(',')}`; }

  /** The list to confirm as it is NOW, and what the page shows of it. null: there is none (nothing to repair, or something else is wrong). */
  private async repairOf(s: Session, teamId: string, offers: Record<string, any>): Promise<{ list: ListToConfirm; view: RepairChanges } | null> {
    const list = await this.join.d.trust.forRepair?.(teamId, s) ?? null;
    if (!list) return null;
    const me = s.stored.rootDid;
    const gone = new Map<string, RemoveReason>();
    for (const o of Array.isArray(offers.remove) ? offers.remove : []) {
      if (isObj(o) && typeof o.did === 'string' && o.did !== me) gone.set(o.did, o.reason === 'left' || o.reason === 'removed' ? o.reason : 'not_member');
    }
    for (const did of list.left) if (did !== me) gone.set(did, 'left');   // their own signed leave, checked here
    const stay = list.members.filter(m => !gone.has(m.did));
    const off = list.members.filter(m => gone.has(m.did)).map(m => ({ did: m.did, name: m.name, reason: gone.get(m.did)! }));
    const key = this.repairKey(teamId, list.hash, off.map(o => o.did));
    const view: RepairChanges = {
      role: 'repair', version: list.version, hash: list.hash, changedAt: list.head.created_at,
      members: [...stay.filter(m => m.did === me), ...stay.filter(m => m.did !== me)].map(m => ({ ...m, you: m.did === me })),
      off,
      codeNeeded: stay.some(m => m.did !== me),
      compared: this.join.adminGate.matched(key), triesLeft: this.join.adminGate.triesLeft(this.repairTries(teamId)),
    };
    return { list, view };
  }

  /** The list to confirm, and only if it is still exactly the one the page showed (version, hash and who is taken off). */
  private async repairShown(s: Session, teamId: string, shown: unknown): Promise<{ list: ListToConfirm; view: RepairChanges }> {
    if (!isObj(shown) || typeof shown.version !== 'number' || typeof shown.hash !== 'string' || !Array.isArray(shown.off) || !shown.off.every(d => typeof d === 'string')) return refuse('bad_request', 400);
    if (await this.verifiedHead(s, teamId)) return refuse('resign_not_needed', 409);
    const offers = await this.offersOf(s, teamId);
    if (offers.admin_did !== s.stored.rootDid) return refuse('not_admin', 403);
    const c = await this.repairOf(s, teamId, offers);
    if (!c) return refuse('trust_unavailable', 422);
    const off = new Set(shown.off as string[]);
    if (c.view.version !== shown.version || c.view.hash !== shown.hash || off.size !== c.view.off.length || !c.view.off.every(o => off.has(o.did))) return refuse('list_changed', 409);
    return c;
  }

  /** The code a member read from their Team page, against the code of the list shown here. Three tries, as for an identity code. */
  async repairCheck(teamIdIn: unknown, shown: unknown, typed: unknown): Promise<{ match: true } | { match: false; triesLeft: number }> {
    const teamId = this.join.teamId(teamIdIn);
    if (typeof typed !== 'string' || typed.length > 64) return refuse('bad_request', 400);
    const s = await this.join.session();
    const c = await this.repairShown(s, teamId, shown);
    return this.join.adminGate.attempt(this.repairTries(teamId), await teamListCode(teamId, c.list.hash), typed, this.repairKey(teamId, c.list.hash, c.view.off.map(o => o.did)));
  }

  /**
   * The admin confirmed the names (and a member's code matched): the next version on exactly the list shown, with the same entries minus the
   * people who left, signed by this computer. The Authority Server and every member's gateway then check it as any other version.
   */
  async repairSign(teamIdIn: unknown, shown: unknown, auth?: CheckAuth): Promise<{ version: number }> {
    const teamId = this.join.teamId(teamIdIn);
    const s = await this.join.session();
    const c = await this.repairShown(s, teamId, shown);
    const key = this.repairKey(teamId, c.list.hash, c.view.off.map(o => o.did));
    if (c.view.codeNeeded && !this.join.adminGate.matched(key)) return refuse('list_code_needed', 409);
    const off = new Set(c.view.off.map(o => o.did));
    const next = await this.signNext(s, { list: c.list.head, hash: c.list.hash }, c.list.head.members.filter(m => !off.has(m.did)), {}, auth);
    await this.post(s, this.path(teamId, off.size > 0 ? '/members/remove' : '/members/resign'), next);
    this.join.adminGate.forget(key);
    this.join.adminGate.forget(this.repairTries(teamId));
    return { version: next.list.version };
  }

  private async ownAnchorAdmin(s: Session, teamId: string): Promise<string | null> {
    const r = await this.join.call(s, 'GET', this.path(teamId, '/anchor'));
    if (r.status !== 200 || !isObj(r.body)) return null;
    const a = r.body.anchor;
    return isObj(a) && isObj(a.anchor) && typeof a.anchor.admin_did === 'string' ? a.anchor.admin_did : null;
  }

  // ─── building and posting a list ─────────────────────────────────────────

  /** The next list on the verified head with `members` (entries as signed before, or a rebuilt one), signed by this computer's device. */
  private async signNext(s: Session, head: { list: MemberList; hash: string }, members: TeamMember[], rest: { admin_did?: string; handover?: MemberList['handover']; signer?: Session } = {}, auth?: CheckAuth): Promise<{ list: MemberList; sigs: unknown[] }> {
    const dk = await deviceKeys();
    const sorted = [...members].sort((a, b) => (a.did < b.did ? -1 : a.did > b.did ? 1 : 0));
    const list = dk.buildMemberList({
      team_id: head.list.team_id, version: head.list.version + 1, prev: head.hash, admin_did: rest.admin_did ?? s.stored.rootDid, members: sorted,
      handover: rest.handover ?? null,
      key_id: s.stored.keyId, chain_seq: s.own.head.seq, chain_head: s.own.head.hash,
      created_at: this.now(), nonce: dk.b64uEncode(randomBytes(16)),
    });
    try { dk.validateMemberList(list); } catch { return refuse('list_invalid'); }
    const { sig, check } = await this.join.signWithCheck(s, list, undefined, head.list, auth);
    return { list, sigs: [{ key_id: s.stored.keyId, sig, check }] };
  }

  private async post(s: Session, path: string, body: unknown, ok: number[] = [200, 201]): Promise<any> {
    const r = await this.join.call(s, 'POST', path, body);
    if (!ok.includes(r.status)) return refuse(asErrorCode(r.body) ?? 'list_refused', r.status === 409 ? 409 : 422);
    // The list may have changed (a removal, a replacement, a hand-over): read it again now, so the next change builds on the new head and not on
    // the one kept for up to 5 minutes (a second removal or an add right after a removal was refused with LIST_HEAD_MOVED).
    await this.join.verifyAgain();
    return r.body;
  }

  /** Remove one person from the list (they left, or the AS ended their membership). One touch. */
  async removeMember(teamIdIn: unknown, didIn: unknown, auth?: CheckAuth): Promise<{ version: number }> {
    const teamId = this.join.teamId(teamIdIn);
    if (typeof didIn !== 'string' || !DID.test(didIn)) return refuse('bad_request', 400);
    const s = await this.join.session();
    const head = await this.adminHead(s, teamId);
    if (didIn === s.stored.rootDid) return refuse('bad_request', 400);
    if (!head.list.members.some(m => m.did === didIn)) return refuse('not_a_member', 409);
    const next = await this.signNext(s, head, head.list.members.filter(m => m.did !== didIn), {}, auth);
    await this.post(s, this.path(teamId, '/members/remove'), next);
    return { version: next.list.version };
  }

  /** Step 1 of a new identity: the typed code of the NEW identity, against the DID the Authority Server names for that person. */
  async replaceCheck(teamIdIn: unknown, userIdIn: unknown, oldDidIn: unknown, typed: unknown): Promise<{ match: true } | { match: false; triesLeft: number }> {
    const teamId = this.join.teamId(teamIdIn);
    const userId = this.join.userId(userIdIn);
    if (typeof oldDidIn !== 'string' || !DID.test(oldDidIn)) return refuse('bad_request', 400);
    if (typeof typed !== 'string' || typed.length > 64) return refuse('bad_request', 400);
    const dk = await deviceKeys();
    const s = await this.join.session();
    const o = (await this.status(teamId));
    const offer = o.role === 'admin' ? o.replace.find(x => x.userId === userId && x.oldDid === oldDidIn) : undefined;
    if (!offer) return refuse('no_replacement', 404);
    if (!offer.newDid) return refuse('new_identity_missing', 409);
    return this.join.adminGate.attempt(this.replaceKey(teamId, userId, offer.oldDid, offer.newDid), await dk.identityCode(offer.newDid), typed);
  }

  /** Step 2: the touch signs the list that replaces the old DID by the new one. Needs the code to have matched AND the person's new anchor to verify. */
  async replaceMember(teamIdIn: unknown, userIdIn: unknown, oldDidIn: unknown, auth?: CheckAuth): Promise<{ version: number }> {
    const teamId = this.join.teamId(teamIdIn);
    const userId = this.join.userId(userIdIn);
    if (typeof oldDidIn !== 'string' || !DID.test(oldDidIn)) return refuse('bad_request', 400);
    const dk = await deviceKeys();
    const s = await this.join.session();
    const head = await this.adminHead(s, teamId);
    const offers = await this.offersOf(s, teamId);
    const o = (Array.isArray(offers.replace) ? offers.replace : []).find((x: any) => isObj(x) && x.user_id === userId);
    if (!o || typeof o.old_did !== 'string' || typeof o.new_did !== 'string' || !DID.test(o.new_did)) return refuse('no_replacement', 404);
    // The person the admin compared is the one named in the offer NOW: an offer that changed since (another old identity) starts again.
    if (o.old_did !== oldDidIn) return refuse('replacement_changed', 409);
    const oldEntry = head.list.members.find(m => m.did === o.old_did);
    if (!oldEntry || o.old_did === s.stored.rootDid) return refuse('no_replacement', 404);
    await this.noLeaversListed(s, teamId, head);
    if (!this.join.adminGate.matched(this.replaceKey(teamId, userId, o.old_did, o.new_did))) return refuse('not_compared', 409);
    if ((await this.join.anchorState(s, teamId, userId, o.new_did)) !== 'ok') return refuse('anchor_required', 409);
    let added: TeamMember;
    try { added = await dk.buildTeamMember(o.new_did, oldEntry.name); } catch { return refuse('list_invalid'); }
    const next = await this.signNext(s, head, [...head.list.members.filter(m => m.did !== o.old_did), added], {}, auth);
    await this.post(s, this.path(teamId, '/members/replace'), next);
    this.join.adminGate.forget(this.replaceKey(teamId, userId, o.old_did, o.new_did));
    return { version: next.list.version };
  }

  /** Re-sign: the same members again, signed by a device that stays, once the signer of the current list is gone (checked HERE against the own chain). One touch. */
  async resign(teamIdIn: unknown, auth?: CheckAuth): Promise<{ version: number }> {
    const teamId = this.join.teamId(teamIdIn);
    const dk = await deviceKeys();
    const s = await this.join.session();
    const head = await this.adminHead(s, teamId);
    if (dk.isActive(s.own, head.list.key_id)) return refuse('resign_not_needed', 409);
    await this.noLeaversListed(s, teamId, head);
    const next = await this.signNext(s, head, head.list.members, {}, auth);
    await this.post(s, this.path(teamId, '/members/resign'), next);
    return { version: next.list.version };
  }

  // ─── hand-over, signed by both ───────────────────────────────────────────

  private async handoverOf(s: Session, teamId: string): Promise<(HandoverView & { raw: Record<string, any>; newDid: string | null }) | null> {
    const r = await this.join.call(s, 'GET', this.path(teamId, '/handover'));
    if (r.status !== 200 || !isObj(r.body) || !isObj(r.body.handover)) return null;
    const h = r.body.handover as Record<string, any>;
    if (h.you !== 'old_admin' && h.you !== 'new_admin') return null;
    const newDid = isObj(h.list) && typeof h.list.admin_did === 'string' ? h.list.admin_did : null;
    return { you: h.you, stage: h.list ? 'signed' : 'named', newAdminName: null, newDid, raw: h };
  }

  /** The old admin names the new admin and her own device. Nothing is signed. */
  async handoverOffer(teamIdIn: unknown, didIn: unknown): Promise<{ ok: true }> {
    const teamId = this.join.teamId(teamIdIn);
    if (typeof didIn !== 'string' || !DID.test(didIn)) return refuse('bad_request', 400);
    const s = await this.join.session();
    const head = await this.adminHead(s, teamId);
    if (!head.list.members.some(m => m.did === didIn) || didIn === s.stored.rootDid) return refuse('not_a_member', 409);
    await this.noLeaversListed(s, teamId, head);   // the new admin builds the next list from this one: it must not carry a leaver
    await this.post(s, this.path(teamId, '/handover'), { new_admin_did: didIn, handover: { key_id: s.stored.keyId, chain_seq: s.own.head.seq, chain_head: s.own.head.hash } });
    this.chosen.set(teamId, { did: didIn, at: this.now() });
    return { ok: true };
  }

  /** The new admin builds the list with the device the old admin named and signs it (one touch). */
  async handoverBuild(teamIdIn: unknown, auth?: CheckAuth): Promise<{ version: number }> {
    const teamId = this.join.teamId(teamIdIn);
    const s = await this.join.session();
    const head = await this.requireHead(s, teamId);
    const hand = await this.handoverOf(s, teamId);
    if (!hand || hand.you !== 'new_admin' || hand.stage !== 'named') return refuse('no_handover', 404);
    if (!head.list.members.some(m => m.did === s.stored.rootDid)) return refuse('not_a_member', 409);
    // P1: the new admin's devices become the root of the team's trust: two that can sign, as for version 1.
    if ((await deviceKeys()).grantingDevices(s.own).length < 2) return refuse('second_device_needed', 409);
    const hd = hand.raw.handover;
    if (!isObj(hd) || typeof hd.key_id !== 'string' || typeof hd.chain_head !== 'string' || !Number.isSafeInteger(hd.chain_seq)) return refuse('as_answer_invalid', 502);
    const next = await this.signNext(s, head, head.list.members, {
      admin_did: s.stored.rootDid, handover: { admin_did: head.list.admin_did, key_id: hd.key_id, chain_seq: hd.chain_seq as number, chain_head: hd.chain_head },
    }, auth);
    await this.post(s, this.path(teamId, '/handover/list'), next);
    return { version: next.list.version };
  }

  /** The old admin checks what the new admin signed, adds her signature (one touch); the Authority Server stores the list. */
  async handoverSign(teamIdIn: unknown, auth?: CheckAuth): Promise<{ version: number }> {
    const teamId = this.join.teamId(teamIdIn);
    const dk = await deviceKeys();
    const s = await this.join.session();
    const head = await this.adminHead(s, teamId);
    const hand = await this.handoverOf(s, teamId);
    if (!hand || hand.you !== 'old_admin' || hand.stage !== 'signed') return refuse('no_handover', 404);
    // Only the person SHE chose at step 1, on this computer, and only within 7 days: the Authority Server cannot swap the new admin.
    const choice = this.chosen.get(teamId);
    if (!choice || this.now() - choice.at > HANDOVER_CHOICE_SECONDS) return refuse('handover_not_chosen', 409);
    let list: MemberList;
    try { list = dk.validateMemberList(hand.raw.list); } catch { return refuse('list_invalid'); }
    const theirs = hand.raw.sigs;
    const h = list.handover;
    const same = list.members.length === head.list.members.length && list.members.every((m, i) => m.did === head.list.members[i].did && m.name === head.list.members[i].name);
    if (list.team_id !== teamId || list.version !== head.list.version + 1 || list.prev !== head.hash || !same
      || list.admin_did !== choice.did || !head.list.members.some(m => m.did === list.admin_did) || list.admin_did === s.stored.rootDid
      || !h || h.admin_did !== s.stored.rootDid || h.key_id !== s.stored.keyId) return refuse('handover_mismatch', 409);
    if (!Array.isArray(theirs) || theirs.length !== 1 || !isObj(theirs[0])) return refuse('as_answer_invalid', 502);
    // the new admin's chain, verified here
    let theirChain;
    try { theirChain = await this.join.d.grants.verifiedChainOf(list.admin_did, s); } catch (e) {
      if (e instanceof GrantRefusal) return refuse(e.code, 422);
      throw e;
    }
    // The new admin's signature (and its check, and the named head of the new admin's chain) is verified BEFORE her touch is spent.
    try { await verifyOneSigner(dk, list, theirs[0], theirChain); } catch (e) {
      return refuse(isDeviceKeysError(e) ? 'handover_invalid' : 'handover_mismatch', 409);
    }
    const { sig, check } = await this.join.signWithCheck(s, list, undefined, head.list, auth);
    const mine = { key_id: s.stored.keyId, sig, check };
    try {
      // both signatures once more, together, as the Authority Server and every member will
      await dk.verifyMemberList({ list, sigs: [theirs[0], mine] }, { chain: theirChain, oldAdminChain: s.own, prev: head.list });
    } catch (e) {
      return refuse(isDeviceKeysError(e) ? 'handover_invalid' : 'handover_mismatch', 409);
    }
    await this.post(s, this.path(teamId, '/handover/sign'), { sigs: [mine] });
    return { version: list.version };
  }

  async handoverWithdraw(teamIdIn: unknown): Promise<{ ok: true }> {
    const teamId = this.join.teamId(teamIdIn);
    const s = await this.join.session();
    const r = await this.join.call(s, 'DELETE', this.path(teamId, '/handover'));
    if (r.status !== 200 && r.status !== 404) return refuse(asErrorCode(r.body) ?? 'withdraw_refused', 422);
    return { ok: true };
  }
}
