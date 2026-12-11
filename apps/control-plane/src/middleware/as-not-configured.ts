/**
 * A gateway with no Authority Server set (there is no default; see lib/as-config.ts) starts "unconfigured". It then
 * answers only what the page needs to say so: `/health` (which reports `asConfigured: false`) and the page itself
 * (its HTML and its files). Every other request — sign-in, Connect, the /api proxy, every route that talks to an
 * Authority Server or needs a signed-in gateway — is refused with `as_not_configured`, before any route sees it.
 *
 * Mounted only when no Authority Server is set (index.ts); a configured gateway never runs this.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Request, Response, NextFunction, RequestHandler } from 'express';

export const AS_NOT_CONFIGURED = 'as_not_configured';

/** What the refusal says, to the page and to anyone calling the API (approved wording, 2026-12-11). */
export const AS_NOT_CONFIGURED_MESSAGE =
  'No Authority Server is set for this gateway, so it cannot sign in or connect. ' +
  'Set one on this computer with: suveren-gateway config set as-url <address>, then restart the gateway. ' +
  'Your IT can also set it for you.';

/** Files of the page at its top level (favicon, web manifest, fonts, ...), or under /assets/ (Vite's hashed files). */
const PAGE_FILE = /^\/(?:assets\/[^/]+|[^/]+\.(?:svg|png|ico|webmanifest|js|css|woff2?|txt))$/;

/**
 * The guard. `uiDist`: the built page. A page file (PAGE_FILE) goes on to the static files; a page visit (`/`, or a
 * browser asking for text/html) gets the page's index.html HERE, so no route behind it ever runs — not even a way back from an
 * Authority Server. Everything else but GET /health is refused.
 */
export function refuseWithoutAuthorityServer(uiDist: string): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const read = req.method === 'GET' || req.method === 'HEAD';
    if (read && req.path === '/health') { next(); return; }
    if (read && PAGE_FILE.test(req.path)) { next(); return; }
    const index = join(uiDist, 'index.html');
    const pageVisit = req.path === '/' || String(req.headers.accept ?? '').includes('text/html');
    if (read && pageVisit && existsSync(index)) {
      res.setHeader('Cache-Control', 'no-store, must-revalidate');
      res.sendFile(index);
      return;
    }
    res.status(503).json({ error: AS_NOT_CONFIGURED, code: AS_NOT_CONFIGURED, message: AS_NOT_CONFIGURED_MESSAGE });
  };
}
