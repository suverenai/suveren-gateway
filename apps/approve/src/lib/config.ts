/**
 * What this build is told at build time. Nothing here is a secret (DEC-1): the address of the Authority Server the
 * app talks to, and the commit it was built from. The CSP's `connect-src` names the same origin.
 */

import { setAsHost } from '@suveren/approval-card/lib/as-host';

/** https only; http only for a local Authority Server on the dev and test lanes (same rule as hap-core's pairing QR). */
const AS_URL_SHAPE = /^(https:\/\/[^\s/?#]+|http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?)$/;

/**
 * The configured Authority Server origin without a trailing slash, or throws: a build with a wrong address, or with none,
 * must not start. There is no default server: a build that is served must be made with VITE_AS_URL.
 */
export function asUrlOf(raw: string | undefined): string {
  if (!raw || raw.trim() === '') throw new Error('VITE_AS_URL is not set: this build names no Authority Server.');
  const url = raw.trim().replace(/\/+$/, '');
  if (!AS_URL_SHAPE.test(url)) throw new Error('VITE_AS_URL must be an https:// address (http:// only for localhost)');
  return url;
}

export const AS_URL: string = asUrlOf(import.meta.env.VITE_AS_URL);
/** The server's name in every sentence the person reads (suveren.ai in production; a company's own server names itself). */
setAsHost(AS_URL);
export const BUILD_COMMIT: string = import.meta.env.VITE_BUILD_COMMIT ?? 'dev';

/** Epoch seconds. Injected into the flows so tests can move the clock. */
export const NOW = (): number => Math.floor(Date.now() / 1000);

/**
 * DEC-83: phone-first setup off. The phone only offers "Add this phone to my account" (pairing by scanning a QR). The genesis
 * from a phone (register-driver.ts, screens/Register.tsx) stays in the code, tested, but no screen reaches it while this is false.
 */
export const PHONE_FIRST_SETUP = false;
