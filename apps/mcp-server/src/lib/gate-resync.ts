/**
 * The re-sync of the stored gates (`POST /internal/resync-gates`): each mandate this gateway holds an intent for is asked of the
 * Authority Server again. Kept apart from bin/http.ts so the rule about WHEN a stored gate may be deleted is tested on its own.
 *
 * The stored gate is the person's signed intent; the server's word alone never deletes it (recheck R4 F2). A server that says
 * "I do not know this mandate" or "it is revoked" (both unsigned) may be lying, or restored from an old backup. Then the mandate
 * is not honoured, the gate is kept and listed as held back, and it gates again once the server serves it and every check holds.
 * The gate is deleted only on a verified ending: a revoke the owner's device signed, the person's own replacement on this gateway,
 * or the end date signed into the mandate having passed.
 */
import type { AttestationCache } from './attestation-cache';
import type { GateEntry } from './gate-store';
import { resyncVerdict } from './mandate-grants';

const TRANSIENT = new Set(['grants_unavailable', 'chain_unavailable', 'device_state_unavailable', 'body_unavailable']);

export interface GateResyncDeps {
  cache: Pick<AttestationCache, 'syncAuthorization' | 'withheldReason' | 'invalidate' | 'endingOf' | 'holdNotServed'>;
  gates: { getAll(): GateEntry[]; hasAuthorization(id: string): boolean; deleteAuthorization(id: string): void };
  /** Store the gate again with what this sync verified (its signed end date among it). */
  setGateContent(entry: GateEntry, auth: NonNullable<Awaited<ReturnType<AttestationCache['syncAuthorization']>>>): void;
  log(line: string): void;
  now?: () => number;
}

/**
 * What a re-sync stores again for a gate it verified (bin/http.ts): the signed end date (only ever later), and whose mandate it is
 * from the mandate just verified, so a gate stored before that record existed gets it, and a restart still knows it (C4).
 */
export function resyncGateRecord(gate: GateEntry, auth: { signedExpiresAt?: number; mandateId?: string; proposalReaders?: { ownerDid?: string } }): { expiresAt?: number; ownerDid?: string; mandateId?: string } {
  return {
    expiresAt: auth.signedExpiresAt ?? gate.expiresAt,
    ownerDid: auth.proposalReaders?.ownerDid ?? gate.ownerDid,
    mandateId: auth.mandateId ?? gate.mandateId,
  };
}

export async function resyncStoredGates(d: GateResyncDeps): Promise<{ synced: number; orphaned: number; kept: number }> {
  let synced = 0;
  let orphaned = 0;
  let kept = 0;
  const nowSec = Math.floor((d.now?.() ?? Date.now()) / 1000);
  for (const gate of d.gates.getAll()) {
    try {
      const authzId = gate.authorizationId;
      const auth = await d.cache.syncAuthorization(authzId);
      const verdict = resyncVerdict(d.cache, authzId, !!auth);
      const ending = d.cache.endingOf(authzId);
      // A check that could not be made (server or control plane unreachable) proves nothing: a renewal may be waiting there.
      const transient = TRANSIENT.has(d.cache.withheldReason(authzId)?.code ?? '');
      const signedEndPassed = !transient && typeof gate.expiresAt === 'number' && gate.expiresAt <= nowSec;
      if (!d.gates.hasAuthorization(authzId)) {
        // Removed from this computer while the server was asked ("Remove from this computer", kept-gates.ts): never written back or held.
        d.log(`Mandate removed from this computer during the re-sync: ${gate.path}`);
      } else if (auth) {
        // The signed end date only ever moves later (a renewal); an answer cannot shorten what was stored before.
        d.setGateContent(gate, auth.signedExpiresAt !== undefined && typeof gate.expiresAt === 'number' && gate.expiresAt > auth.signedExpiresAt
          ? { ...auth, signedExpiresAt: gate.expiresAt } : auth);
        synced++;
        d.log(`Re-synced gate: ${gate.path}`);
      } else if (signedEndPassed || ending === 'revoked_verified' || ending === 'expired_signed' || ending === 'replaced' || d.cache.withheldReason(authzId)?.code === 'mandate_revoked') {
        // A verified ending: the owner's device signed the revoke, the person replaced it here, or its signed end date passed.
        d.cache.invalidate(authzId);
        d.gates.deleteAuthorization(authzId);
        orphaned++;
        d.log(`Ended mandate's gate removed (${signedEndPassed ? 'signed end date passed' : ending ?? 'revoked with a device signature'}): ${gate.path}`);
      } else if (verdict === 'withheld' && ending === undefined) {
        // A check refused it (the grant, the body, the limits...): its own verdict stands, the gate stays.
        d.log(`Mandate not honoured (${d.cache.withheldReason(authzId)!.code}): ${gate.path}`);
      } else {
        // The server's word alone: not honoured, kept (see the file comment).
        d.cache.holdNotServed(authzId, gate.profileId, { ownerDid: gate.ownerDid, mandateId: gate.mandateId });
        kept++;
        d.log(`Mandate not honoured, gate kept (${d.cache.withheldReason(authzId)!.code}): ${gate.path}`);
      }
    } catch (err) {
      d.log(`Failed to re-sync gate ${gate.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { synced, orphaned, kept };
}
