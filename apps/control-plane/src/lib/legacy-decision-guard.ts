/**
 * The legacy approval routes on a gateway with a device chain (B3). With a chain stored, an approval is made on `/device-decision`
 * (a device check, then a signed decision). The plain `/api/proposals/:id/approve` and `/resolve` go through the proxy with this
 * computer's device session and no check: the gateway refuses an APPROVAL there, in front of the proxy, whatever the Authority Server
 * does with it. `approve` is always refused; `resolve` is refused unless its body says `action: "reject"` (a resolve that does not say so
 * is read as a commit). A chain that cannot be read counts as stored (fail closed). The caller runs this AFTER the session check, so an
 * unauthenticated request is answered 401 and learns nothing about the chain. Withdraw, reject and reads are not touched.
 */
const LEGACY_DECISION = /^\/api\/proposals\/[^/]+\/(approve|resolve)\/?$/i;

/** The path as the proxy's own parser may read it: decoded, repeated slashes collapsed, the query dropped. */
function normalised(url: string): string {
  const q = url.search(/[?#]/);
  let p = q >= 0 ? url.slice(0, q) : url;
  try { p = decodeURIComponent(p); } catch { /* an undecodable path is checked as written */ }
  return p.replace(/\/{2,}/g, '/');
}

export function legacyDecisionKind(urlOrPath: string): 'approve' | 'resolve' | null {
  const m = LEGACY_DECISION.exec(normalised(urlOrPath));
  return m ? (m[1].toLowerCase() as 'approve' | 'resolve') : null;
}

export function isLegacyDecisionPath(urlOrPath: string): boolean {
  return legacyDecisionKind(urlOrPath) !== null;
}

/** Does this request need its body read before it can be judged (a resolve while a chain is stored)? */
export function legacyDecisionNeedsBody(method: string, urlOrPath: string, chain: 'none' | 'present' | 'unreadable'): boolean {
  return method.toUpperCase() === 'POST' && chain !== 'none' && legacyDecisionKind(urlOrPath) === 'resolve';
}

/**
 * True when this request must be refused: a legacy approve, or a resolve that is not an explicit reject, while a device chain is (or may
 * be) stored. `body` is the parsed body of a resolve; without it a resolve is refused.
 */
export function legacyDecisionRefused(method: string, urlOrPath: string, chain: 'none' | 'present' | 'unreadable', body?: unknown): boolean {
  if (method.toUpperCase() !== 'POST' || chain === 'none') return false;
  const kind = legacyDecisionKind(urlOrPath);
  if (kind === 'approve') return true;
  if (kind === 'resolve') return (body as { action?: unknown } | null | undefined)?.action !== 'reject';
  return false;
}
