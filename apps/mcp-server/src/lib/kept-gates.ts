/**
 * "Remove from this computer" (C4, owner 2026-12-30): the person removes a mandate this gateway keeps but does not use, the
 * re-sync's own hold of a stored gate the Authority Server no longer serves or says is ended without proof (gate-resync.ts,
 * recheck R4 F2). The server cannot end such a mandate for the person ("End" asks the server, which does not know it), and a
 * gate stored before signed end dates were kept would otherwise stay for ever and be asked about every five minutes.
 *
 * Reached only from the control plane over the signed internal channel (`POST /internal/kept-mandate/remove`, bin/http.ts), which the
 * control plane calls only from a page-session route (routes/mandate.ts). No MCP tool reaches it. Anything that is not such a hold
 * (an active mandate, another verdict, nothing at all) is refused and nothing is removed.
 */
import type { Request, Response } from 'express';
import { GIVEN_ON_REMOVED_DEVICE } from '@hap/core/mandate-grant';
import type { AttestationCache } from './attestation-cache';

export interface KeptGateDeps {
  cache: Pick<AttestationCache, 'isNotServedHold' | 'forgetKept' | 'getAuthorization'>;
  gates: { deleteAuthorization(id: string): void };
  /** After a removal (the AI's tool list is built again). */
  onRemoved?: (authorizationId: string) => void;
}

export type KeptRemoval =
  | { status: 200; body: { ok: true; removed: string } }
  | { status: 400; body: { error: string; code: 'bad_request' } }
  | { status: 409; body: { error: string; code: 'not_kept' } };

export function removeKeptGate(d: KeptGateDeps, authorizationId: unknown): KeptRemoval {
  if (typeof authorizationId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(authorizationId)) {
    return { status: 400, body: { error: 'authorizationId is required', code: 'bad_request' } };
  }
  // Only the re-sync's hold: an active mandate (or any other verdict) is never removed here.
  if (!d.cache.isNotServedHold(authorizationId) || d.cache.getAuthorization(authorizationId)) {
    return { status: 409, body: { error: 'This mandate is not one this gateway keeps unused; nothing was removed.', code: 'not_kept' } };
  }
  d.gates.deleteAuthorization(authorizationId);
  d.cache.forgetKept(authorizationId);
  d.onRemoved?.(authorizationId);
  return { status: 200, body: { ok: true, removed: authorizationId } };
}

/** A check that could not be made (the Authority Server or control plane unreachable) is not a verdict and is not listed. */
const TRANSIENT_VERDICTS = new Set(['grants_unavailable', 'chain_unavailable', 'device_state_unavailable', 'body_unavailable']);

/**
 * The page's held-back list (`GET /internal/held-back`): every verdict this gateway holds, and `removable` for a mandate it keeps but
 * does not use, which the person may remove from this computer ({@link removeKeptGate} accepts exactly these).
 */
export function heldBackList(cache: Pick<AttestationCache, 'withheldList' | 'isNotServedHold'>): Array<ReturnType<AttestationCache['withheldList']>[number] & { removable: boolean }> {
  return cache.withheldList().filter(h => !TRANSIENT_VERDICTS.has(h.code)).map(h => ({ ...h, removable: cache.isNotServedHold(h.authorizationId) }));
}

/** The profile ids of the mandates held back because the device they were given on is no longer in the account. Test doubles may lack the list. */
export function givenOnRemovedDevice(cache: { withheldList?: AttestationCache['withheldList'] } | undefined): string[] {
  return (cache?.withheldList?.() ?? []).filter(h => h.code === GIVEN_ON_REMOVED_DEVICE && !!h.profileId).map(h => h.profileId!);
}

/** The route's handler, as bin/http.ts mounts it behind `internalOnly`. */
export function keptGateRemoveHandler(d: KeptGateDeps): (req: Request, res: Response) => void {
  return (req, res) => {
    const r = removeKeptGate(d, (req.body as { authorizationId?: unknown } | undefined)?.authorizationId);
    res.status(r.status).json(r.body);
  };
}
