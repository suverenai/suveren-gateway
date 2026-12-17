/**
 * The device check an approval on the gateway page needs (B3, owner decision 2026-12-17: option 1 of the approval mockup).
 *
 * Approving ("commit") a proposal through `/device-decision` is refused unless the request carries a check proof that
 *  - was made by this computer's own check key: a touch (Touch ID), or the unlock password typed for this one action on a
 *    computer without Touch ID (lib/platform-checks.ts, the machinery "Give this mandate" uses; nothing new in the crypto);
 *  - is bound to THIS proposal and THIS content fingerprint (the signed object names both);
 *  - is fresh ({@link APPROVE_CHECK_TTL_SECONDS}) and can be used ONCE.
 *
 * Reject, "Ask for changes" and withdraw never come here: they can only stop an action.
 *
 * The proof on the wire is an opaque random token (`checkProof`, 43 characters base64url). It is made by
 * `POST /device-decision/:id/check` after the check key signed the object below (the signature is verified here with hap-core
 * before a token exists), and presented as `checkProof` on the approve request. The gateway keeps only the SHA-256 of the token, in
 * memory: a restart or a lock forgets every proof (fail closed, the person checks again). The token is never forwarded to the
 * Authority Server and never logged.
 *
 * Codes are neutral; the words are the maintainer's.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { PlatformChecks, CheckKeyStore, CheckAuth } from './platform-checks';
import { CheckError } from './platform-checks';
import { canonicalJson } from './change-confirmation';

/** How long a proof stays good. One approval takes seconds; a minute covers a slow phone-less retry and nothing more. */
export const APPROVE_CHECK_TTL_SECONDS = 60;
/** The most proofs held at once (each is a few dozen bytes). Older ones go first. */
export const APPROVE_CHECK_MAX_HELD = 64;
/** The object the check key signs. The helper's prompt text for it is fixed: no name, tool or person in it. */
export const APPROVE_OBJECT_TYP = 'suveren-proposal-approve';
/** What a name in the object may look like (area, action): short, plain characters only, so no quote or free text can ride in it. */
export const APPROVE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/;

/**
 * The words the prompt names: the area (the mandate's profile name) and the action type of the bound proposal, both from the
 * gateway's own records, never from text an AI wrote. Null when either is not plain (nothing is asked for it).
 */
export function approveLabel(profileId: unknown, actionType: unknown): { area: string; action: string } | null {
  if (typeof profileId !== 'string' || typeof actionType !== 'string') return null;
  const seg = profileId.slice(profileId.lastIndexOf('/') + 1);
  const raw = seg.includes('@') ? seg.slice(0, seg.indexOf('@')) : seg;
  const area = raw.charAt(0).toUpperCase() + raw.slice(1);
  if (!APPROVE_NAME_RE.test(area) || !APPROVE_NAME_RE.test(actionType)) return null;
  return { area, action: actionType };
}

export type ApproveCheckCode =
  | 'check_required'      // the approve request carried no proof
  | 'check_invalid'       // unknown, used, expired, or made for another proposal or other content
  | 'no_check_key'        // this computer has nothing to check with (the phone can approve)
  | 'check_busy'          // another approval check is waiting for its touch
  | 'check_unreadable'    // how this computer approves could not be read (the Authority Server did not answer)
  | 'check_unavailable'   // the check could not be made (no helper, no touch)
  | 'check_password_required' | 'wrong_password' | 'too_many_attempts';

export class ApproveCheckRefusal extends Error {
  constructor(readonly status: number, readonly code: string, readonly extra: Record<string, unknown> = {}) {
    super(code);
    this.name = 'ApproveCheckRefusal';
  }
}

/** How this computer approves now, for the page (the same facts the give page uses). */
export interface ApproveWay {
  /** `touch` | `password`: this computer has a check key its chain names. `phone`: another device of the chain does. `none`: neither. */
  via: 'touch' | 'password' | 'phone' | 'none' | 'unknown';
  /** Windows, unlock by Windows Hello on: Windows Hello may stand in for typing the password. */
  presenceForPassword: boolean;
  /** The phone of the chain can approve (also true with a check key here: the page offers it only where this computer cannot). */
  phone: boolean;
}

export interface ApproveChecksDeps {
  checks: PlatformChecks;
  checkStore: CheckKeyStore;
  /** What the give page asks: does this computer have a check key its chain names, does a phone? Throws when it cannot be known. */
  way: () => Promise<{ touch: boolean; phone: boolean; password: boolean }>;
  /** Is a device chain stored here? Without one nothing can be approved on this computer, and that is known, not unreadable. Default: yes. */
  hasChain?: () => boolean;
  /** Epoch seconds. */
  now?: () => number;
  ttlSeconds?: number;
}

interface Held { proposalId: string; contentHash: string; expiresAt: number }

const digestOf = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

export class ApproveChecks {
  private readonly held = new Map<string, Held>();
  /** One approval check at a time: a second one while a touch is awaited is refused, so nothing can be swapped under a touch. */
  private inFlight = false;
  private readonly now: () => number;
  private readonly ttl: number;

  constructor(private readonly d: ApproveChecksDeps) {
    this.now = d.now ?? (() => Math.floor(Date.now() / 1000));
    this.ttl = d.ttlSeconds ?? APPROVE_CHECK_TTL_SECONDS;
  }

  /** Forget every proof (the gateway locked). */
  clear(): void { this.held.clear(); }

  /** An approval check is waiting for its touch now. */
  busy(): boolean { return this.inFlight; }

  /** How this computer approves now. A way that cannot be known reads as `none`: the page then offers nothing that could not work. */
  async approveWay(): Promise<ApproveWay> {
    const presenceForPassword = this.d.checks.presenceForPassword();
    if (this.d.hasChain && !this.d.hasChain()) return { via: 'none', presenceForPassword, phone: false };
    try {
      const w = await this.d.way();
      return { via: w.touch ? 'touch' : w.password ? 'password' : w.phone ? 'phone' : 'none', presenceForPassword, phone: w.phone };
    } catch {
      // Not "nothing is set up": it could not be read, and the page says so.
      return { via: 'unknown', presenceForPassword, phone: false };
    }
  }

  /**
   * Make the check for ONE proposal and its content fingerprint: the check key signs the bound object (a touch, or the unlock
   * password in `auth`), the signature is verified, and a single-use proof is returned. Throws {@link ApproveCheckRefusal}.
   */
  async issue(proposalId: string, contentHash: string, label: { area: string; action: string }, auth: CheckAuth | undefined): Promise<{ checkProof: string; expiresIn: number }> {
    if (this.inFlight) throw new ApproveCheckRefusal(409, 'check_busy');
    this.inFlight = true;
    try {
      return await this.issueNow(proposalId, contentHash, label, auth);
    } finally {
      this.inFlight = false;
    }
  }

  private async issueNow(proposalId: string, contentHash: string, label: { area: string; action: string }, auth: CheckAuth | undefined): Promise<{ checkProof: string; expiresIn: number }> {
    let way;
    try { way = await this.d.way(); } catch { throw new ApproveCheckRefusal(409, 'check_unreadable'); }
    // A key this computer's chain does not name is no check: the phone (or Settings) is the way.
    if (!way.touch && !way.password) throw new ApproveCheckRefusal(409, 'no_check_key');
    let key;
    try { key = this.d.checkStore.read(); } catch { throw new ApproveCheckRefusal(409, 'check_unavailable'); }
    if (!key) throw new ApproveCheckRefusal(409, 'no_check_key');

    const issuedAt = this.now();
    const object = { typ: APPROVE_OBJECT_TYP, v: 1, proposal_id: proposalId, content_hash: contentHash, area: label.area, action: label.action, nonce: randomBytes(16).toString('base64url'), issued_at: issuedAt };
    try {
      await this.d.checks.sign(key, new TextEncoder().encode(canonicalJson(object)), undefined, undefined, auth);
    } catch (err) {
      throw this.refusalOf(err);
    }
    const checkProof = randomBytes(32).toString('base64url');
    this.sweep();
    while (this.held.size >= APPROVE_CHECK_MAX_HELD) this.held.delete(this.held.keys().next().value as string);
    this.held.set(digestOf(checkProof), { proposalId, contentHash, expiresAt: this.now() + this.ttl });
    return { checkProof, expiresIn: this.ttl };
  }

  /**
   * Spend a proof for the approval of `proposalId` with `contentHash`. A proof is spent by being PRESENTED, whatever the verdict:
   * a proof tried against another proposal is gone, so a replay cannot be retried until it fits. Throws {@link ApproveCheckRefusal};
   * returns only when the proof was known, unspent, fresh and bound to exactly this proposal and content.
   */
  consume(proof: unknown, proposalId: string, contentHash: string): void {
    if (proof === undefined || proof === null || proof === '') throw new ApproveCheckRefusal(403, 'check_required');
    if (typeof proof !== 'string' || proof.length > 128) throw new ApproveCheckRefusal(403, 'check_invalid');
    const key = digestOf(proof);
    const h = this.held.get(key);
    this.held.delete(key);
    if (!h) throw new ApproveCheckRefusal(403, 'check_invalid');
    if (this.now() >= h.expiresAt) throw new ApproveCheckRefusal(403, 'check_invalid');
    if (h.proposalId !== proposalId || h.contentHash !== contentHash) throw new ApproveCheckRefusal(403, 'check_invalid');
  }

  private sweep(): void {
    const t = this.now();
    for (const [k, v] of this.held) if (t >= v.expiresAt) this.held.delete(k);
  }

  private refusalOf(err: unknown): ApproveCheckRefusal {
    if (err instanceof ApproveCheckRefusal) return err;
    if (err instanceof CheckError) {
      switch (err.code) {
        case 'check_password_required': return new ApproveCheckRefusal(400, 'check_password_required');
        case 'wrong_password': return new ApproveCheckRefusal(401, 'wrong_password');
        case 'too_many_attempts': return new ApproveCheckRefusal(429, 'too_many_attempts', err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {});
        case 'no_check_key': return new ApproveCheckRefusal(409, 'no_check_key');
        // Cancelled, busy, no touch, a helper that failed: nothing was approved and the page may offer the check again.
        default: return new ApproveCheckRefusal(409, 'check_unavailable', err.helperCode ? { helperCode: err.helperCode } : {});
      }
    }
    return new ApproveCheckRefusal(409, 'check_unavailable');
  }
}
