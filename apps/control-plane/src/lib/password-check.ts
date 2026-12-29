/**
 * The password check key (owner decision 2026-11-30, reverses DEC-48 for these computers): on a computer WITHOUT Touch ID
 * (Windows, Linux, a Mac without the sensor) this computer's `device.check` is a software P-256 key. hap-core's check type
 * `platform` is a plain P-256 public key whose proof is an ES256 signature over the object hash (hap-core verifyCheck), so the
 * Authority Server and every device verify it exactly as a Touch ID check; nothing outside this gateway can tell them apart.
 *
 * Rules, all enforced HERE (the one place that signs with this key):
 *  - The private key lives only in a sealed vault slot (lib/platform-checks.ts CheckKeyStore, `keyBlob`): PKCS#8 DER, base64url.
 *  - A signature is made only inside a call that brings the unlock password, checked against the vault (scrypt, the same
 *    `verifyPassword` the unlock uses) under the check's own password limiter (lib/unlock-limiter.ts; not the unlock's, A2-2):
 *    counted before the check, forgiven on success. No password, a wrong one, or a limiter that refuses: no signature.
 *  - The page session alone never signs, and nothing reaches this through MCP or an /internal route: only the page routes that
 *    read `password` from their own request body pass one on (lib/platform-checks.ts checkAuthFrom).
 *  - The decoded key bytes are zeroed after each use. (Node's KeyObject and the base64url string read from the slot cannot be
 *    zeroed from JavaScript; they are dropped with the call.)
 *
 * What it protects against, honestly (docs/security.md): an AI that works through tools (MCP) never has the password, so it can
 * never give a mandate. An AI or program that controls the computer (screen, keyboard, terminal) can read the vault while it is
 * open or watch the password being typed; that is IT's responsibility, not this key's.
 */

import { createPrivateKey, generateKeyPairSync, sign as cryptoSign, createHash } from 'node:crypto';
import type { UnlockLimiter } from './unlock-limiter';

/** `StoredCheckKey.backend` of the password check key. A Touch ID key names the helper's backend instead. */
export const PASSWORD_CHECK_BACKEND = 'password';
/** `StoredCheckKey.policy` of the password check key: released by the unlock password. */
export const PASSWORD_CHECK_POLICY = 'unlock-password';
export const MAX_CHECK_PASSWORD_LENGTH = 256;

/** The refusal codes of a password check; every call site answers them under these names (see lib/platform-checks.ts passwordCheckRefusal). */
export type PasswordCheckCode = 'check_password_required' | 'wrong_password' | 'too_many_attempts';

export class PasswordCheckError extends Error {
  constructor(readonly code: PasswordCheckCode, readonly retryAfterSeconds?: number) {
    super(code);
    this.name = 'PasswordCheckError';
  }
}

export interface PasswordCheckDeps {
  /** The vault's own check (scrypt over the stored wrap). Never changes the lock state. */
  verifyPassword: (password: string) => Promise<boolean>;
  /** The check's own password limiter (device-keys-mount.ts; separate from the unlock's, A2-2). */
  limiter: UnlockLimiter;
}

const B64U = (b: Uint8Array): string => Buffer.from(b).toString('base64url');

/** A new key pair. `keyBlob` is the private key (PKCS#8 DER, base64url) for the sealed slot; `publicKey` the uncompressed point. */
export function createPasswordCheckKey(): { keyBlob: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const der = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer;
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  try {
    // An uncompressed P-256 point is the last 65 bytes of its SPKI encoding (0x04 || x || y).
    const point = spki.subarray(spki.length - 65);
    if (point.length !== 65 || point[0] !== 0x04) throw new Error('unexpected P-256 public key encoding');
    return { keyBlob: B64U(der), publicKey: B64U(point) };
  } finally {
    der.fill(0);
  }
}

/** The password is the one this vault opens with, under the limiter. Throws {@link PasswordCheckError}; returns on success only. */
export async function requireUnlockPassword(d: PasswordCheckDeps, password: unknown): Promise<void> {
  if (typeof password !== 'string' || password.length === 0 || password.length > MAX_CHECK_PASSWORD_LENGTH) {
    throw new PasswordCheckError('check_password_required');
  }
  const attempt = d.limiter.begin();
  if (!attempt.allowed) throw new PasswordCheckError('too_many_attempts', attempt.retryAfterSeconds);
  let ok = false;
  try { ok = await d.verifyPassword(password); } catch { ok = false; }
  if (!ok) throw new PasswordCheckError('wrong_password');
  d.limiter.succeed();
}

/**
 * ES256 over the 32 digest bytes of sha256(object): exactly what hap-core verifyCheck checks for a `platform` key
 * ("ECDSA P-256 / SHA-256 over the 32 digest bytes of hash"), DER-encoded as the Touch ID helper answers.
 * Call only after {@link requireUnlockPassword} succeeded in the same call.
 */
export function signWithPasswordCheckKey(keyBlob: string, object: Uint8Array): string {
  const der = Buffer.from(keyBlob, 'base64url');
  try {
    const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    const digest = createHash('sha256').update(object).digest();
    return B64U(cryptoSign('sha256', digest, { key, dsaEncoding: 'der' }));
  } finally {
    der.fill(0);
  }
}
