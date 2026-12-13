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

/** The name of the page's `<meta>` tag that carries the Authority Server address at run time (self-hosted: one build, any server). */
export const AS_URL_META = 'suveren-as-url';

/**
 * Order: the page's meta tag (non-empty), else the build's VITE_AS_URL; neither: throws (there is no default server). An
 * empty tag (app.suveren.ai) is "not set". A non-empty tag that is not a valid address THROWS: it is never replaced by the build's address, because the
 * phone would then quietly talk to a server the company did not name. main.tsx shows the error on the page.
 */
export function resolveAsUrl(meta: string | null | undefined, build: string | undefined): string {
  const m = (meta ?? '').trim();
  if (m !== '') {
    try {
      return asUrlOf(m);
    } catch {
      throw new Error(`The page names an Authority Server address this app cannot use (<meta name="${AS_URL_META}">): it must be an https:// address (http:// only for localhost).`);
    }
  }
  return asUrlOf(build);
}

/** Read synchronously at module load, before anything uses the address. No document (node tests): no tag. */
function metaAsUrl(): string | null {
  if (typeof document === 'undefined') return null;
  return document.querySelector(`meta[name="${AS_URL_META}"]`)?.getAttribute('content') ?? null;
}

export const AS_URL: string = resolveAsUrl(metaAsUrl(), import.meta.env.VITE_AS_URL);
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
