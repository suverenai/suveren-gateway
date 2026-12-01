/**
 * The list of a person's mandates as the Authority Server serves it (`GET /api/mandates/mine`), turned into the rows the Mandates
 * page shows. One mapping for the gateway page and the phone app: both read the same answer.
 */
import type { MandateRow } from '../pages/mandates/host';

/**
 * Earliest expiry across the per-domain entries of a mandate. The Authority Server's `mine` row names them `mandates` (v0.7),
 * older answers `attestations`. Reading only the old name left every mandate without an expiry: no "Valid" row, no "expiring
 * soon", expired ones counted active.
 */
export function expiryOf(entries: unknown): { earliest_expiry: string | null; remaining_seconds: number | null } {
  const list = Array.isArray(entries) ? (entries as Array<{ expiresAt?: unknown }>).map(e => e?.expiresAt).filter((x): x is number => typeof x === 'number') : [];
  if (list.length === 0) return { earliest_expiry: null, remaining_seconds: null };
  const min = Math.min(...list);
  return { earliest_expiry: new Date(min * 1000).toISOString(), remaining_seconds: Math.max(0, min - Math.floor(Date.now() / 1000)) };
}

/** One row of `GET /api/mandates/mine`, as the Mandates page reads it. */
export function mandateRowFromMine(a: Record<string, unknown>): MandateRow {
  return {
    authorization_id: a.authorization_id as string,
    profile_id: a.profileId as string,
    path: a.path as string,
    title: (a.title as string | null | undefined) ?? null,
    sp_status: (a.status as string) ?? null,
    frame: (a.bounds ?? a.frame ?? {}) as Record<string, string | number>,
    required_domains: (a.requiredDomains as string[]) ?? [],
    attested_domains: (a.attestedDomains as string[]) ?? [],
    missing_domains: ((a.requiredDomains as string[]) ?? []).filter(
      (d: string) => !((a.attestedDomains as string[]) ?? []).includes(d),
    ),
    deferred_commitment_domains: (a.deferredCommitmentDomains as string[]) ?? [],
    approvers_frozen: (a.approversFrozen as string[]) ?? [],
    above_cap: (a.aboveCap as boolean) ?? false,
    created_at: a.createdAt ? new Date((a.createdAt as number) * 1000).toISOString() : '',
    ...expiryOf(a.mandates ?? a.attestations),
  };
}
