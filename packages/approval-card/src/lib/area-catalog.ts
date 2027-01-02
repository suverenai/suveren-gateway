/**
 * The full profile catalog, fetched once per page load and shared by every
 * surface that resolves an area's name (UI spec §13.1 — "the newest version
 * of that profile the gateway knows"). Same per-load-cache shape as
 * lib/profile-cache.ts's `loadProfile`/`useProfile`, kept separate because
 * that module caches ONE profile per ref; this one caches the WHOLE catalog
 * (every version of every profile `/api/profiles` returns) so
 * `resolveAreaName` can compare versions within a family.
 */
import { useEffect, useState } from 'react';
import type { ProfileSummary } from '../types';
import { hostData } from '../host';
import { resolveAreaName, registerConnectorAreaIcons, noteCheckedCatalog, type AreaCatalogEntry } from './area';

let cache: Promise<ProfileSummary[]> | null = null;

/** Tests only. */
export function resetAreaCatalogForTests(): void { cache = null; failed = false; }
let failed = false;

/** The pause before the n-th new try (from 0): 2 s, 4 s, 8 s, … up to a minute. */
export const retryPause = (n: number): number => Math.min(2_000 * 2 ** n, 60_000);

/** Reads until it works, with a growing pause after each failure, and hands the value over once. Returns how to stop. */
export function readUntilOk<T>(read: () => Promise<T>, done: (value: T) => void): () => void {
  let live = true;
  let again: ReturnType<typeof setTimeout> | undefined;
  const go = (n: number): void => void read().then(
    v => { if (live) done(v); },
    () => { if (live) again = setTimeout(() => go(n + 1), retryPause(n)); },
  );
  go(0);
  return () => { live = false; if (again) clearTimeout(again); };
}

/** Fetches `/api/profiles` once per page load; failure resolves to an empty
 *  catalog, never rejects — callers fall back to `resolveAreaName`'s own
 *  no-catalog behaviour (today's capitalised-short-id display). A failure is
 *  not kept: the next call asks again (the page can be open before the
 *  gateway's MCP server answers). */
export function loadAreaCatalog(): Promise<ProfileSummary[]> {
  if (!cache) {
    // The connector manifests come with it: each area's icon is the one its
    // connector declares (lib/area.ts `registerConnectorAreaIcons`). They are
    // registered BEFORE the catalog resolves, so every surface that re-renders
    // on the catalog draws the connector's icon. A failed manifest fetch
    // leaves the fallback icons; it never fails the catalog.
    cache = Promise.all([
      hostData().listProfiles().then(p => { failed = false; return p; }, () => { failed = true; cache = null; return [] as ProfileSummary[]; }),
      hostData().getIntegrationManifests()
        .then(r => registerConnectorAreaIcons(r.manifests))
        .catch(() => undefined),
    ]).then(([profiles]) => { noteCheckedCatalog(profiles); return profiles; });
  }
  return cache;
}

/** The catalog, or `[]` while loading / on failure. */
export function useAreaCatalog(): AreaCatalogEntry[] {
  const [catalog, setCatalog] = useState<AreaCatalogEntry[]>([]);
  useEffect(() => {
    return readUntilOk(async () => {
      const c = await loadAreaCatalog();
      if (failed) throw new Error('the areas could not be read');
      return c;
    }, setCatalog);
  }, []);
  return catalog;
}

/** Convenience: the area name for a profile id, using the shared catalog. */
export function useAreaName(profileId: string): string {
  const catalog = useAreaCatalog();
  return resolveAreaName(profileId, catalog);
}
