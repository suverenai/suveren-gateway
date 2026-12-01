/**
 * What the person gives for ONE check on a computer whose check is the unlock password: the password typed again, or (Windows, where
 * unlock by Windows Hello is on) Windows Hello instead (owner decision 2026-11-30). The gateway reads `password` or `withPlatform: true`
 * from the request body (control plane lib/platform-checks.ts checkAuthFrom); a typed password wins.
 *
 * Pure: no React, no network.
 */

/** "Confirm with Windows Hello" for this one request. */
export const WITH_HELLO: { readonly withPlatform: true } = Object.freeze({ withPlatform: true as const });

export type CheckSecret = string | typeof WITH_HELLO;

/** The request-body members for a check: `{ password }`, `{ withPlatform: true }`, or nothing. Never logged. */
export function checkBody(secret: CheckSecret | undefined): { password?: string; withPlatform?: true } {
  if (secret === WITH_HELLO) return { withPlatform: true };
  return typeof secret === 'string' && secret ? { password: secret } : {};
}
