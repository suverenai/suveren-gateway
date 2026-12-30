/**
 * `POST /internal/gate-content` (bin/http.ts): the control plane delivers the intent of a mandate the person gave (or renewed) on this
 * computer; it is checked against the mandate the Authority Server signed and stored as this gateway's gate. Kept apart from
 * bin/http.ts (which starts its server on import) so the route itself runs in tests.
 */
import type { Request, Response } from 'express';
import { AsKeyMismatchError, type AttestationCache } from './attestation-cache';
import { verifyGateContentHashes } from './gate-content';
import type { GateContent } from './gate-store';
import type { SharedState } from './shared-state';

export interface GateContentDeps {
  cache: Pick<AttestationCache, 'syncAuthorization' | 'withheldReason' | 'invalidate' | 'clearRemoved'>;
  setGateContent: SharedState['setGateContent'];
  /** After a gate was stored (the AI's tool lists are built again). */
  onStored: () => void;
}

export function gateContentHandler(d: GateContentDeps): (req: Request, res: Response) => Promise<void> {
  return async (req: Request, res: Response) => {
    try {
      const { authorizationId, boundsHash, contextHash, context, contextLabels, path: rawPath, gateContent } = req.body as {
        authorizationId?: string;
        boundsHash?: string;
        contextHash?: string;
        context?: Record<string, string | number>;
        contextLabels?: Record<string, Record<string, string>>;
        path?: string;
        gateContent: GateContent;
      };

      // v0.4: intent field. v0.3 compat: problem/objective/tradeoffs (not on the
      // current GateContent type — read via a legacy cast).
      const hasIntent = !!gateContent?.intent;
      const legacy = gateContent as { problem?: string; objective?: string; tradeoffs?: string } | undefined;
      const hasLegacy = !!legacy?.problem && !!legacy?.objective && !!legacy?.tradeoffs;
      if (!authorizationId || (!hasIntent && !hasLegacy)) {
        res.status(400).json({ error: 'Missing required fields: authorizationId, gateContent.{intent} or gateContent.{problem,objective,tradeoffs}' });
        return;
      }

      // The person gives this mandate on this computer (a give or a renewal keeps the same id): a removal from this computer of the
      // same id earlier (C4, kept-gates.ts) no longer holds. Only the control plane reaches this route, with the person's give.
      d.cache.clearRemoved(authorizationId);

      // Sync the authorization from the SP so we can verify hashes
      let auth: Awaited<ReturnType<typeof d.cache.syncAuthorization>>;
      try {
        auth = await d.cache.syncAuthorization(authorizationId);
      } catch (err) {
        // The Authority Server at the pinned address signs with another key: refused, and the gateway locks (cp-notify).
        if (err instanceof AsKeyMismatchError) { res.status(409).json({ error: err.message, code: 'as_key_mismatch' }); return; }
        throw err;
      }
      if (!auth) {
        // Device keys: a mandate the gateway does not honour (no grant of its owner's device) says why, and gates nothing.
        const why = d.cache.withheldReason(authorizationId);
        if (why) { res.status(409).json({ error: `Not honoured: ${why.text}`, code: why.code }); return; }
        res.status(404).json({ error: `No authorization found for ${authorizationId}` });
        return;
      }

      // Verify gate content hashes match attestation
      const verification = verifyGateContentHashes(gateContent, auth);
      if (!verification.valid) {
        res.status(400).json({ error: 'Gate content hash mismatch', details: verification.errors });
        return;
      }

      // The limits the person set (the control plane computes their hash itself) must be the ones the server signed: this is the
      // moment the pin is made, so a server that signed other limits is refused here, not only at the next re-check (review of #412).
      if (boundsHash !== undefined && boundsHash !== auth.boundsHash) {
        d.cache.invalidate(authorizationId);
        res.status(409).json({ error: 'Not honoured: the limits the Authority Server signed are not the ones set for this mandate.', code: 'bounds_mismatch' });
        return;
      }

      // Gate content is keyed by the per-ceremony id — twins can never collide.
      const path = rawPath || authorizationId;

      // Store gate content (encrypted if vault key is set), passing v0.4 fields through. The pinned bounds hash is the SIGNED one.
      d.setGateContent(path, authorizationId, auth.profileId, gateContent, {
        boundsHash: auth.boundsHash, contextHash, context, contextLabels, expiresAt: auth.signedExpiresAt,
        // whose mandate it is, from the mandate verified just now: the kept gate's only owner record after a restart (C4)
        ownerDid: auth.proposalReaders?.ownerDid, mandateId: auth.mandateId,
      });
      console.error(`[Suveren MCP] Gate content accepted for ${path}`);

      // Refresh tools on all active MCP sessions
      d.onStored();

      res.json({ ok: true, path });
    } catch (err) {
      console.error('[Suveren MCP] Error handling /internal/gate-content:', err);
      res.status(500).json({ error: 'Internal error' });
    }
  };
}
