/**
 * The key that lets THIS browser ask for a touch (control plane lib/touch-browsers.ts; security review 2026-12, finding 1b).
 *
 * A password sign-in hands the page a key (`touchBrowserKey`) together with an HttpOnly cookie. Only a caller that
 * presents both may ask for Touch ID / Windows Hello to open the page, so another program on this computer cannot.
 * The key lives in this origin's local storage (per port: a page on another port of localhost cannot read it) and is
 * sent as a header on the two touch calls only. Storage can be missing or refuse (a private window, cleared site
 * data): then the password is the way in, as it is in a browser that never signed in here.
 */

export const TOUCH_BROWSER_HEADER = 'X-Suveren-Touch-Browser';
const STORAGE_KEY = 'suveren.touchBrowserKey';
const SHAPE = /^[A-Za-z0-9_-]{16,128}$/;

export function readTouchBrowserKey(): string | null {
  try {
    const v = globalThis.localStorage?.getItem(STORAGE_KEY) ?? null;
    return v && SHAPE.test(v) ? v : null;
  } catch {
    return null;
  }
}

/** Keep the key an answer carried (any answer may; only a well-formed one is kept). */
export function keepTouchBrowserKey(body: unknown): void {
  const v = (body as { touchBrowserKey?: unknown } | null)?.touchBrowserKey;
  if (typeof v !== 'string' || !SHAPE.test(v)) return;
  try { globalThis.localStorage?.setItem(STORAGE_KEY, v); } catch { /* the password stays the way in here */ }
}

/** The header for a touch call, or none. */
export function touchBrowserHeaders(): Record<string, string> {
  const k = readTouchBrowserKey();
  return k ? { [TOUCH_BROWSER_HEADER]: k } : {};
}
