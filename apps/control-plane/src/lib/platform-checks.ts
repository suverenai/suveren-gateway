/**
 * This computer's check key (device-keys plan 3.1 `device.check` of type `platform`, DEC-47, 5a). Two kinds:
 *  - Touch ID (a Mac with the sensor): a P-256 key in the Secure Enclave that signs the hash of ONE object, only after a
 *    touch. The key blob sits in a sealed vault slot; the public key is in the device's chain entry. The helper builds the
 *    prompt text from the object, so nothing here can choose what the person reads.
 *  - The password check key (owner decision 2026-11-30; every computer without Touch ID): a software P-256 key whose private
 *    half is in the same sealed vault slot and which signs only inside a call that brings the unlock password
 *    (lib/password-check.ts). The chain names it as the same `platform` type; hap-core and the Authority Server verify it alike.
 *  - Windows Hello for the password check key (owner decision 2026-11-30, "Option 1"): on Windows, where unlock by Windows Hello is on,
 *    a fresh Windows Hello unwrap of the vault key, compared with the vault key in memory, may stand in for typing the unlock password
 *    ({@link platformPresence}). Asked only by a page request that says `withPlatform: true`; the key that signs is the same password
 *    check key, so nothing changes for hap-core or the Authority Server.
 */

import { type UnlockHelperClient, platformCheckKey, platformCheckProof, sha256Hash } from '@suveren/unlock-helper';
import { deviceKeys } from './device-keys-lazy';
import { randomBytes } from 'node:crypto';
import { PlatformUnlockError, type Vault, type PlatformGate } from './vault';
import type { UnlockLimiter } from './unlock-limiter';
import type { DeviceChainStore } from './device-chain-store';
import { canonicalJson } from './change-confirmation';
import { checkPolicyFor, type PlatformHelper } from './platform-helper';
import { checkReasonFor, CheckObjectRefusal } from './check-object-rules';
import {
  PASSWORD_CHECK_BACKEND, PASSWORD_CHECK_POLICY, PasswordCheckError, createPasswordCheckKey, requireUnlockPassword,
  signWithPasswordCheckKey, type PasswordCheckDeps, MAX_CHECK_PASSWORD_LENGTH,
} from './password-check';

/** How a check key is given: a touch (Touch ID) or the unlock password typed for that one action. */
export type CheckWith = 'touch' | 'password';

/**
 * What the person really used for ONE check, known from the signing path that ran: the Touch ID helper, Windows Hello standing in
 * for the password, or the unlock password typed. Never guessed from the operating system. (`phone` is the fourth way to give; it
 * is set where a phone's grant is accepted, not here.)
 */
export type CheckVia = 'touch-id' | 'windows-hello' | 'password';

/**
 * What a page request brings for ONE check: the unlock password the person typed for it, or `withPlatform` (Windows: confirm with
 * Windows Hello instead of typing it). Only page routes build this, from their own request body ({@link checkAuthFrom}); MCP and
 * /internal routes never do, so a password check key cannot sign there, with the password or with Windows Hello. A Touch ID key
 * ignores it.
 */
export interface CheckAuth { password?: string; withPlatform?: true }

/**
 * The `password` member of a page request's body, or `withPlatform: true` (exactly the boolean), or nothing. A typed password wins
 * when both are sent. Never logged; the value is checked by the signer.
 */
export function checkAuthFrom(body: unknown): CheckAuth | undefined {
  const b = body as { password?: unknown; withPlatform?: unknown } | null | undefined;
  const p = b?.password;
  if (typeof p === 'string' && p.length > 0 && p.length <= MAX_CHECK_PASSWORD_LENGTH) return { password: p };
  return b?.withPlatform === true ? { withPlatform: true } : undefined;
}

/**
 * Windows Hello in place of the typed unlock password, for the password check key (owner decision 2026-11-30, Option 1). The
 * presence of the person is proved by a FRESH unwrap of the vault key with Windows Hello (the unlock wrap, one prompt), compared with
 * the vault key in memory (lib/vault.ts verifyWithPlatform); then the password check key signs as it does after a typed password.
 * Only on Windows, and only where unlock by Windows Hello is on. Its own busy guard (one prompt at a time) and the platform unlock's
 * limiter (counted before the prompt, forgiven on success), so a program that spams prompts cannot lock the password out.
 */
export interface PresenceGate {
  /** Can Windows Hello stand in for the password right now (Windows, unlock by Windows Hello on)? Starts nothing. */
  available(): boolean;
  /** One Windows Hello prompt. Resolves only when the person was there; throws {@link CheckError} otherwise. */
  confirm(): Promise<void>;
}

/** A refusal of the presence gate as a CheckError: the helper's code where it came from the helper, else the vault's code. */
function presenceFailure(err: unknown): CheckError {
  if (err instanceof CheckError) return err;
  if (err instanceof PlatformUnlockError) {
    if (err.code === 'busy') return new CheckError('busy');
    if (err.code === 'helper_failed') return new CheckError('helper_failed', err.helperCode ?? 'internal');
    return new CheckError('helper_failed', err.code === 'wrap_mismatch' ? 'unwrap_failed' : err.code);
  }
  return new CheckError('helper_failed', 'internal');
}

export function platformPresence(o: {
  vault: Pick<Vault, 'verifyWithPlatform' | 'hasPlatformUnlock' | 'isPlatformBusy'>;
  /** The OS this gateway runs on (PlatformHelper.osPlatform), never what a helper says. */
  osPlatform: () => NodeJS.Platform;
  /** The platform unlock's limiter (routes/platform.ts). */
  limiter: UnlockLimiter;
}): PresenceGate {
  let busy = false;
  const available = (): boolean => o.osPlatform() === 'win32' && o.vault.hasPlatformUnlock();
  return {
    available,
    async confirm() {
      if (!available()) throw new CheckError('platform_presence_unavailable');
      // Busy before counting: a click while another Hello prompt is open shows no prompt, so it is no attempt.
      if (busy || o.vault.isPlatformBusy()) throw new CheckError('busy');
      const attempt = o.limiter.begin();
      if (!attempt.allowed) throw new CheckError('too_many_attempts', undefined, attempt.retryAfterSeconds);
      busy = true;
      try {
        await o.vault.verifyWithPlatform();
      } catch (err) {
        throw presenceFailure(err);
      } finally {
        busy = false;
      }
      o.limiter.succeed();
    },
  };
}

/** Is this stored key the password check key? */
export function isPasswordCheckKey(key: Pick<StoredCheckKey, 'backend'>): boolean {
  return key.backend === PASSWORD_CHECK_BACKEND;
}

/**
 * Does this computer have NO usable Touch ID, by stable facts only? Not macOS (DEC-99; on Windows Windows Hello only unlocks and stands in for the password, it is no check key), or a Mac that is not Apple silicon (the
 * helper is built for arm64 only; an Intel Mac, T2 included, has no usable Touch ID here — accepted by the owner). On an Apple
 * silicon Mac every helper answer (`no_biometry` with the lid closed or Touch ID locked, a missing or broken helper, ...) is a
 * refusal that can pass, never a reason to make the password key: that key would stay in the chain for good.
 */
function noTouchHere(platform: NodeJS.Platform, arch: string): boolean {
  return platform !== 'darwin' || arch !== 'arm64';
}

const SLOT = 'deviceCheckKey';

export interface StoredCheckKey {
  v: 1;
  backend: string;
  policy: string;
  /** Opaque; useless on another computer and without a touch. */
  keyBlob: string;
  /** Uncompressed P-256 point, base64url: the `pub` of the chain's `device.check`. */
  publicKey: string;
}

const B64U = /^[A-Za-z0-9_-]{1,8192}$/;
function valid(v: unknown): v is StoredCheckKey {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return o.v === 1 && typeof o.backend === 'string' && typeof o.policy === 'string'
    && typeof o.keyBlob === 'string' && B64U.test(o.keyBlob) && typeof o.publicKey === 'string' && B64U.test(o.publicKey);
}

export class CheckKeyStore {
  /**
   * `chain`: a check key counts only while this computer's device chain is stored. The key's slot is written
   * before the chain in the same step (lib/device-setup.ts); a crash between them, or a cancelled set-up, can
   * leave the slot without a chain. Such a slot is an orphan: it counts for nothing (no password lock-out for a
   * key no chain names) and is cleared the next time something writes. Where `chain` is not given the slot alone decides.
   */
  constructor(private readonly vault: Vault, private readonly chain?: DeviceChainStore) {}

  /** The stored key, or null. Throws while locked and when the slot cannot be read or is not what this code wrote. */
  read(): StoredCheckKey | null {
    const v = this.vault.getSecretSlot<unknown>(SLOT);
    if (v === null) return null;
    if (!valid(v)) throw new Error('The stored check key cannot be read');
    if (this.chain && !this.chain.exists()) return null;   // an orphan
    return v;
  }

  /**
   * Does this computer have a check key? Fails CLOSED: a slot that is there but cannot be opened or read
   * counts as "yes", so the password is not accepted as a confirmation on a read error (plan 7, DEC-47).
   */
  has(): boolean {
    try {
      if (!this.vault.hasSecretSlot(SLOT)) return false;
    } catch {
      return true;
    }
    try {
      return this.read() !== null;
    } catch {
      return true;
    }
  }

  /**
   * Does this computer have a TOUCH ID check key? What the connector-login confirmations ask (plan 7): where it is true the
   * password is no confirmation (DEC-47). A password check key is not one: its check IS the password, so the password route
   * confirms there. Fails CLOSED like {@link has}: a slot that cannot be read counts as a Touch ID key.
   */
  hasTouch(): boolean {
    if (!this.has()) return false;
    try {
      const k = this.read();
      return k === null ? true : !isPasswordCheckKey(k);
    } catch {
      return true;
    }
  }

  /** How this computer's check is given now, for the page; null = none (or it cannot be read). */
  kind(): CheckWith | null {
    try {
      const k = this.read();
      if (!k) return null;
      return isPasswordCheckKey(k) ? 'password' : 'touch';
    } catch {
      return null;
    }
  }

  write(key: StoredCheckKey | null): void {
    this.vault.setSecretSlot(SLOT, key);
  }
}

/** A refusal of a check, with a neutral code (and the helper's code when it came from there). */
export class CheckError extends Error {
  constructor(readonly code: string, readonly helperCode?: string, readonly retryAfterSeconds?: number) {
    super(code);
    this.name = 'CheckError';
  }
}

/** The refusal codes of the password check key, as every call site answers them. */
export const PASSWORD_CHECK_CODES: Readonly<Record<string, number>> = { check_password_required: 400, wrong_password: 401, too_many_attempts: 429 };

/**
 * A refusal of the password check key as a call site answers it: the code unchanged (`check_password_required`, `wrong_password`,
 * `too_many_attempts` with `retryAfterSeconds`), so the page can ask again. Null for every other error.
 */
export function passwordCheckRefusal(err: unknown): { status: number; code: string; extra: Record<string, unknown> } | null {
  if (!(err instanceof CheckError) || !(err.code in PASSWORD_CHECK_CODES)) return null;
  return {
    status: PASSWORD_CHECK_CODES[err.code],
    code: err.code,
    extra: err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {},
  };
}

function failure(err: unknown): CheckError {
  if (err instanceof CheckError) return err;
  if (err instanceof PasswordCheckError) return new CheckError(err.code, undefined, err.retryAfterSeconds);
  const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'internal';
  return new CheckError('helper_failed', /^[a-z_]{1,40}$/.test(code) ? code : 'internal');
}

export class PlatformChecks {
  /** The helper said `key_invalid` since the last clear: a fingerprint change, or a blob that no longer loads (routes/platform.ts check-key/reset). */
  invalidSeen = false;

  /**
   * `password`: where given, a computer without Touch ID gets the password check key (lib/password-check.ts). Without it
   * (tests of the Touch ID path only) such a computer has no check key, as before.
   */
  /**
   * `presence`: where given (the mount gives it), a page request with `withPlatform: true` may confirm a password check key with
   * Windows Hello instead of the typed password ({@link platformPresence}).
   */
  constructor(private readonly host: PlatformHelper, private readonly password?: PasswordCheckDeps, private readonly presence?: PresenceGate) {}

  /** Can a check by the password check key be given with Windows Hello right now (the page offers it first)? */
  presenceForPassword(): boolean {
    return this.presence?.available() === true;
  }

  /**
   * Windows Hello in place of the typed password where nothing is signed (a connector-login change confirmation on a computer whose
   * check is the password: the password route only checks the password). One prompt; throws {@link CheckError} otherwise.
   */
  async confirmPresence(): Promise<void> {
    if (!this.presence) throw new CheckError('platform_presence_unavailable');
    await this.presence.confirm();
  }

  /** Is a TOUCH ID check key possible here? Only macOS with Touch ID (`biometry-current-set`); never on Windows or Linux. */
  async possible(): Promise<{ ok: true } | { ok: false; code: string }> {
    // Never off macOS, whatever a helper says: the Windows helper holds the unlock wrap only (Windows Hello), never a check key.
    if (this.host.osPlatform !== 'darwin') return { ok: false, code: 'unsupported_platform' };
    const s = await this.host.status();
    if (!s.available) return { ok: false, code: s.reason ?? 'helper_failed' };
    if (!s.biometry) return { ok: false, code: 'no_biometry' };
    return { ok: true };
  }

  /**
   * What a check key made here now would be: `touch` where the helper can make a Touch ID key; `password` where this computer
   * HAS no Touch ID by stable facts (not macOS, or not Apple silicon); null on an Apple silicon Mac whose helper cannot make one
   * now, whatever the reason (a locked or closed sensor, a missing or swapped helper is never quietly replaced by the password).
   */
  async kindForNew(): Promise<CheckWith | null> {
    const p = await this.possible();
    if (p.ok) return 'touch';
    return this.password && noTouchHere(this.host.osPlatform, this.host.osArch) ? 'password' : null;
  }

  /**
   * An Apple silicon Mac whose helper says, right now, that it has no Touch ID (`no_biometry`: a Mac without the sensor, or one
   * whose sensor cannot be used now). The page then offers the password check key as an EXPLICIT choice (owner decision
   * 2026-11-30); it is never made without that choice, and never for any other helper answer.
   */
  async passwordChoice(): Promise<boolean> {
    if (!this.password || noTouchHere(this.host.osPlatform, this.host.osArch)) return false;
    const p = await this.possible();
    return !p.ok && p.code === 'no_biometry';
  }

  /**
   * Make the key: in the helper (no touch), or the password check key where this computer has no Touch ID. Nothing is signed.
   * `passwordChosen`: the person chose the password on the page (an Apple silicon Mac whose helper says `no_biometry`, see
   * {@link passwordChoice}). Checked again here, at this moment: on Apple silicon the choice is honoured only while the helper says
   * `no_biometry`; with Touch ID usable or any other helper answer it is refused (`password_check_not_offered`).
   */
  async createKey(opts: { passwordChosen?: boolean } = {}): Promise<StoredCheckKey> {
    const makePassword = (): StoredCheckKey => {
      const k = createPasswordCheckKey();
      return { v: 1, backend: PASSWORD_CHECK_BACKEND, policy: PASSWORD_CHECK_POLICY, keyBlob: k.keyBlob, publicKey: k.publicKey };
    };
    const p = await this.possible();
    // No Touch ID by OS and CPU (not macOS, not Apple silicon): the password key, chosen or not.
    if (!p.ok && this.password && noTouchHere(this.host.osPlatform, this.host.osArch)) return makePassword();
    if (opts.passwordChosen === true) {
      if (!p.ok && this.password && p.code === 'no_biometry') return makePassword();
      throw new CheckError('password_check_not_offered');
    }
    if (!p.ok) throw new CheckError(p.code);
    try {
      return await this.host.use(async (c, info) => {
        const k = await c.createCheckKey(checkPolicyFor());
        return { v: 1 as const, backend: info.backend, policy: k.policy, keyBlob: k.keyBlob, publicKey: k.publicKey };
      });
    } catch (err) {
      throw failure(err);
    }
  }

  /**
   * ONE touch over `object`. The signature is verified here, with hap-core, against the key's public
   * half and the hash of the object, before it is used: a helper that answers with anything else (a
   * wrong key, a signature over other bytes) is a refusal, not a check.
   */
  /**
   * `previous` is the signed bytes of the list before this one: for a member list that does not ADD someone (removal, replacement,
   * re-sign, hand-over) the helper checks sha256(previous) equals the list's `prev` and derives what the touch is for by comparing the two, so the person is
   * told the truth. Mixed or unknown differences are refused by the helper.
   */
  /**
   * `auth`: the unlock password typed for THIS action. Required by the password check key (checked against the vault under the
   * password limiter before anything is signed); ignored by a Touch ID key.
   */
  async sign(key: StoredCheckKey, object: Uint8Array, focus?: string, previous?: Uint8Array, auth?: CheckAuth): Promise<{ signature: string; reason: string; via: CheckVia }> {
    const digest = sha256Hash(object);
    if (isPasswordCheckKey(key)) {
      if (!this.password) throw new CheckError('no_check_key');
      let signature: string;
      let reason: string;
      let via: CheckVia = 'password';
      try {
        // The helper's own rules for what may be checked, run here because no helper stands in front of this key: a known kind of
        // object, and a member list that follows `previous` by hash and differs from it in one describable way (focus included).
        try { reason = checkReasonFor(object, focus, previous); } catch (e) {
          if (e instanceof CheckObjectRefusal) throw new CheckError('helper_failed', 'bad_request');
          throw e;
        }
        // Windows Hello stands in for the typed password only when the page asked for it and no password was typed.
        if (auth?.withPlatform === true && auth.password === undefined) {
          if (!this.presence) throw new CheckError('platform_presence_unavailable');
          await this.presence.confirm();
          via = 'windows-hello';
        } else {
          await requireUnlockPassword(this.password, auth?.password);
        }
        signature = signWithPasswordCheckKey(key.keyBlob, object);
      } catch (err) {
        throw failure(err);
      }
      const dk = await deviceKeys();
      if (!await dk.verifyCheck(platformCheckKey(key.publicKey), digest, platformCheckProof(signature))) throw new CheckError('check_invalid');
      return { signature, reason, via };
    }
    let signed;
    try {
      signed = await this.host.use((c: UnlockHelperClient) => c.signCheck({ keyBlob: key.keyBlob, digest, object, ...(focus !== undefined ? { focus } : {}), ...(previous !== undefined ? { previous } : {}) }));
    } catch (err) {
      const f = failure(err);
      if (f.helperCode === 'key_invalid') this.invalidSeen = true;
      throw f;
    }
    if (signed.publicKey !== key.publicKey) throw new CheckError('check_invalid');
    const dk = await deviceKeys();
    if (!await dk.verifyCheck(platformCheckKey(key.publicKey), digest, platformCheckProof(signed.signature))) throw new CheckError('check_invalid');
    return { signature: signed.signature, reason: signed.reason, via: 'touch-id' };
  }
}

/**
 * What turning Touch ID unlock on or off asks of the check key: one fresh check over an object that names the
 * action, so the helper's prompt says "turn on Touch ID unlock for Suveren" or "turn off …" (not a text anyone
 * supplies). The object carries a random nonce and the time; nothing verifies it later, it only makes each
 * prompt a new one. Returns the gate the vault asks (lib/vault.ts).
 */
export function platformGate(checks: PlatformChecks, store: CheckKeyStore, now: () => number = () => Date.now()): PlatformGate {
  return {
    // A password check key adds nothing here: turning Touch ID unlock on or off already takes the unlock password in the same call.
    hasCheckKey: () => store.hasTouch(),
    async check(action) {
      let key: StoredCheckKey | null;
      try { key = store.read(); } catch { throw new CheckError('check_invalid'); }   // unreadable: refuse, never skip
      if (!key) throw new CheckError('no_check_key');
      if (isPasswordCheckKey(key)) throw new CheckError('no_check_key');
      const object = { typ: 'suveren-platform-unlock', v: 1, action, nonce: randomBytes(16).toString('base64url'), issued_at: Math.floor(now() / 1000) };
      await checks.sign(key, new TextEncoder().encode(canonicalJson(object)));
    },
  };
}
