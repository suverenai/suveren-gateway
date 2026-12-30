/**
 * B1 (gateway 1.0, gate G5 "fails closed when unsure"): no new authority while the Authority Server's protocol versions are not
 * confirmed.
 *
 * The control plane runs its own check of `GET /api/as/compat` (`@hap/core/as-versions`, the same state machine the MCP server
 * runs for gated tool calls): `checking` at start, `compatible` / `incompatible` once the server answered, `unreachable` (retried)
 * while it does not. Until it is `compatible`, every request that would hand out authority at the Authority Server is refused here,
 * before its route or the `/api` proxy runs:
 *
 *   - giving, changing or renewing a mandate, and confirming another person's identity (whose mandates this gateway then honours);
 *   - approving (the device check for an approval included);
 *   - every team list change (join, add, remove, replace, resign, handover, leave);
 *   - pairing a phone, approving a dashboard passkey;
 *   - every other change through the generic `/api` proxy;
 *   - and, below every route, the request of a mandate itself (`mandateRequestRefused`, in the ceremony's one Authority Server call),
 *     so a give finished in the background (from the phone) cannot reach the server either.
 *
 * Not gated, deliberately (owner question in the B1 report): setting up this computer's device keys, recovery and root rotation
 * (`/auth/device/setup/*`, `/auth/device/recover/*`, `/auth/device/rotate-root/*`, `/auth/device/check-key/*`). They are the
 * person's identity itself, needed to get back in, and grant no mandate.
 *
 * Allowed in every state: reads, sign-in and unlock, the gateway's own local settings, and what only takes authority away — ending a
 * mandate, rejecting, withdrawing. A person must be able to stop their AI while the server is in doubt; none of these creates a
 * mandate or a ticket.
 *
 * A refused request answers 503 with `as_versions_unconfirmed` (checking / unreachable) or `as_incompatible`.
 */
import type { NextFunction, Request, Response } from 'express';
import type { AsVersionsCheck, AsVersionsState } from '@hap/core/as-versions';

/** The page's words for the two refusals and the banner. */
export const AS_VERSIONS_TEXTS = {
  // approved 2026-12-29 (text round item 17.1 B)
  unconfirmed: 'Checking that this gateway and its Authority Server fit together. Until then, nothing can be given, approved or changed. This usually takes a minute.',
  // approved 2026-12-29 (text round item 17.2 A)
  incompatible: 'This gateway and its Authority Server do not fit together: they speak different protocol versions. Nothing can be given, approved or changed until one of them is updated. The gateway checks again every 10 minutes.',
} as const;

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The path as one parser reads it: the query dropped, decoded, repeated and trailing slashes collapsed, lower case. */
function normalised(url: string): string {
  const q = url.search(/[?#]/);
  let p = q >= 0 ? url.slice(0, q) : url;
  try { p = decodeURIComponent(p); } catch { /* an undecodable path is judged as written */ }
  p = p.replace(/\/{2,}/g, '/').toLowerCase();
  return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

/** Routes of this control plane that hand out authority. Judged for every method but GET/HEAD/OPTIONS. */
const GRANTING: RegExp[] = [
  // a mandate: give, change, renew, the phone offers of those, the old routes; and another person's identity confirmed
  /^\/api\/mandate\/(prepare|sign|change|change-on-phone|give-on-phone|renew|renew-on-phone|confirm-identity)$/,
  // the AI-started ceremony (the MCP server's gated tool is refused there too)
  /^\/internal\/mandate(\/offer)?$/,
  // an approval, and the device check that only an approval needs; `resolve` may carry a commit
  /^\/device-decision\/[^/]+\/(check|approve|resolve)$/,
  // the team list
  /^\/api\/team-(join|changes|leave)(\/|$)/,
  // a device that can approve, a passkey for the page
  /^\/auth\/device\/pairing\/(admit|join)\//,
  /^\/auth\/device\/dashboard-passkeys\/[^/]+\/approve$/,
];

/** Through the generic `/api` proxy, the changes that only take authority away. Every other change there is refused. */
const PROXY_TAKE_AWAY: RegExp[] = [
  /^\/api\/attestations\/[^/]+\/revoke$/,
  /^\/api\/authorizations\/[^/]+\/(revoke|delete)$/,
  /^\/api\/proposals\/[^/]+\/(reject|withdraw)$/,
];

/** Does this request to one of the control plane's own routes hand out authority? */
export function grantsAuthority(method: string, url: string): boolean {
  if (READ_METHODS.has(method.toUpperCase())) return false;
  const p = normalised(url);
  return GRANTING.some((r) => r.test(p));
}

/** Is this request through the `/api` proxy a change that does not only take authority away? */
export function proxyChangeRefusable(method: string, url: string): boolean {
  const m = method.toUpperCase();
  if (READ_METHODS.has(m)) return false;
  // The take-away routes are POST routes; any other method on those paths is refused like every other change.
  return !(m === 'POST' && PROXY_TAKE_AWAY.some((r) => r.test(normalised(url))));
}

/** The ceremony's request of a mandate at the Authority Server (`POST /api/as/mandate`): refused unless the versions are confirmed. */
export function mandateRequestRefused(method: string, path: string, state: AsVersionsState): boolean {
  return state !== 'compatible' && method.toUpperCase() !== 'GET' && normalised(path) === '/api/as/mandate';
}

export interface AsVersionsGateDeps {
  check: Pick<AsVersionsCheck, 'state' | 'ensure'>;
  /** How long a request waits for an answer that is being fetched (a request right after the start). */
  waitMs?: number;
}

/** The answer for a refused request, or null when the state lets changes through. */
export function refusalFor(state: AsVersionsState): { status: number; body: { error: string; code: string; message: string } } | null {
  if (state === 'compatible') return null;
  const code = state === 'incompatible' ? 'as_incompatible' : 'as_versions_unconfirmed';
  return { status: 503, body: { error: code, code, message: state === 'incompatible' ? AS_VERSIONS_TEXTS.incompatible : AS_VERSIONS_TEXTS.unconfirmed } };
}

async function judge(d: AsVersionsGateDeps, res: Response, next: NextFunction): Promise<void> {
  if (d.check.state !== 'compatible') await d.check.ensure(d.waitMs ?? 5_000);
  const refusal = refusalFor(d.check.state);
  if (!refusal) { next(); return; }
  res.setHeader('Cache-Control', 'no-store');
  res.status(refusal.status).json(refusal.body);
}

/** Before every route: refuses a request to a granting route of this control plane while the versions are not confirmed. */
export function refuseGrantsUntilAsVersionsConfirmed(d: AsVersionsGateDeps) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!grantsAuthority(req.method, req.originalUrl ?? req.url)) { next(); return; }
    void judge(d, res, next);
  };
}

/** In front of the `/api` proxy (after the session check): refuses a change that does not only take authority away. */
export function judgeProxyChange(d: AsVersionsGateDeps, req: Request, res: Response, next: NextFunction): void {
  // Both spellings of the path (the proxy and Express read it differently); refused when either one is refusable.
  if (!proxyChangeRefusable(req.method, req.originalUrl ?? req.url) && !proxyChangeRefusable(req.method, req.path)) { next(); return; }
  void judge(d, res, next);
}
