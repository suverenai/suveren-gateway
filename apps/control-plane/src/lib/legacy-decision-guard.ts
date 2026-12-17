/**
 * The legacy approval routes on a gateway with a device chain (B3). With a chain stored, an approval is made on `/device-decision`
 * (a device check, then a signed decision). The plain `/api/proposals/:id/approve` and `/resolve` go through the proxy with this
 * computer's device session and no check: the gateway refuses them HERE, in front of the proxy, whatever the Authority Server does
 * with them. A chain that cannot be read counts as stored (fail closed). Reject, change-needed and withdraw are not touched.
 */
const LEGACY_DECISION = /^\/api\/proposals\/[^/]+\/(approve|resolve)\/?$/i;

/** The path as the proxy's own parser may read it: decoded, repeated slashes collapsed, the query dropped. */
function normalised(url: string): string {
  const q = url.search(/[?#]/);
  let p = q >= 0 ? url.slice(0, q) : url;
  try { p = decodeURIComponent(p); } catch { /* an undecodable path is checked as written */ }
  return p.replace(/\/{2,}/g, '/');
}

export function isLegacyDecisionPath(urlOrPath: string): boolean {
  return LEGACY_DECISION.test(normalised(urlOrPath));
}

/** True when this request must be refused: a legacy approval or resolve while a device chain is (or may be) stored. */
export function legacyDecisionRefused(method: string, urlOrPath: string, chain: 'none' | 'present' | 'unreadable'): boolean {
  return method.toUpperCase() === 'POST' && chain !== 'none' && isLegacyDecisionPath(urlOrPath);
}
