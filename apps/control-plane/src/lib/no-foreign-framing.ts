import type { Request, Response, NextFunction } from 'express';

/**
 * The gateway page must never be embeddable by another site. A page the user
 * visits could otherwise frame http://localhost:<port> invisibly and trick a
 * click onto "Approve" (clickjacking). Found 2026-10-19 while planning the
 * Rehearsal demo: no framing header was set at all.
 *
 * 'self' (not 'none'): the gateway frames its own content — the PDF preview
 * of an approval card is a same-origin blob document, which inherits this
 * policy and must stay displayable.
 */
/**
 * The page draws images only from itself, from `data:` and from `blob:`
 * (a sealed local preview, an attachment shown from its bytes). Never from a
 * web address: an argument the AI wrote must not make the browser fetch
 * anything when the card opens (security plan A4). The phone app's policy is set by
 * its own deploy (the approve-site repo's vercel.json, a separate repo), not here.
 */
export const GATEWAY_CSP = "frame-ancestors 'self'; img-src 'self' data: blob:";

export function noForeignFraming(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Content-Security-Policy', GATEWAY_CSP);
  next();
}
