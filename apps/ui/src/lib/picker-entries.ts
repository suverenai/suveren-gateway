/**
 * What the "Give a mandate" picker offers: one entry per installed connector, plus
 * one per built-in tool group of the gateway (its own tools, e.g. the test-setup
 * tools under the delegation profile). Built-ins have no manifest, so without this
 * nobody could give a mandate for them from the UI.
 *
 * Each entry carries the NEWEST version of its profile that the Authority Server
 * serves and this gateway ships — several versions can be served at once (kept for
 * old grants). An area served only in versions this gateway does not ship stays in
 * the list and says that the gateway must be updated.
 */
import { compareProfileVersions, gatewayOutdatedText, profileShortName as shortOf } from '@hap/core/profile-choice';
import type { ProfileSummary, IntegrationManifest, McpIntegrationStatus, BuiltinStatus } from './sp-client';

export interface PickerEntry {
  key: string;
  /** The name the person recognises — "Deploy (GitHub)", "Test setup". */
  name: string;
  description: string;
  profile: ProfileSummary;
  kind: 'connector' | 'builtin';
  /** Can a mandate be used right now (connector running / built-in available)? */
  ready: boolean;
  /** For a connector that is not running: the manifest id to set it up. */
  setupId?: string;
  /** For a built-in that is not available: why. */
  unavailableReason?: string;
  /** No version of this area can be given here: why (the gateway must be updated first). `ready` is false then. */
  cannotGive?: string;
  /** Starter text for the intent, from the manifest or built-in (`intentHint`). */
  intentHint?: string;
}

/** Profile id without its host/path prefix or version — "delegation" from either
 *  a short caller-supplied id or the full `github.com/.../delegation@0.1`. */
export { shortOf };

/** Every area (profile short id) a connector's tools serve: its own profile
 *  first, then any a tool override names (gateway: an area per tool). */
function areasOfManifest(m: IntegrationManifest): string[] {
  const out: string[] = m.profile ? [shortOf(m.profile)] : [];
  for (const o of Object.values(m.toolGating?.overrides ?? {})) {
    const p = (o as { profile?: string } | null)?.profile;
    if (p && !out.includes(shortOf(p))) out.push(shortOf(p));
  }
  return out;
}

function latestByShort(profiles: ProfileSummary[], wanted: Set<string>): Map<string, ProfileSummary> {
  const latest = new Map<string, ProfileSummary>();
  for (const p of profiles) {
    const s = shortOf(p.id);
    if (!wanted.has(s)) continue;
    const existing = latest.get(s);
    // Numeric-aware compare so 0.10 > 0.9.
    if (!existing || compareProfileVersions(p.id, existing.id) > 0) {
      latest.set(s, p);
    }
  }
  return latest;
}

export function pickerEntries(
  profiles: ProfileSummary[],
  manifests: IntegrationManifest[],
  integrations: McpIntegrationStatus[],
  builtins: BuiltinStatus[],
  /** The versions the Authority Server lists and this gateway does not ship: never offered, only named as the reason. */
  notShipped: ProfileSummary[] = [],
): PickerEntry[] {
  const wanted = new Set<string>([
    ...manifests.flatMap(m => areasOfManifest(m)),
    ...builtins.map(b => shortOf(b.profile)),
  ]);
  const latest = latestByShort(profiles, wanted);
  const tooNew = latestByShort(notShipped, wanted);
  const outdated = (short: string) => (latest.has(short) ? {} : { ready: false, cannotGive: gatewayOutdatedText.noCommonVersion(tooNew.get(short)?.name ?? short) });
  const entries: PickerEntry[] = [];

  // One entry per INSTALLED INTEGRATION, not per profile: several connectors can
  // share one profile, and a profile-keyed list loses all but one of them.
  // A connector serving several areas (tool overrides naming their own
  // profile, e.g. an ERP for Sales and Invoicing) gets one entry per area —
  // otherwise no mandate could be given for its other areas.
  for (const manifest of manifests) {
    const areas = areasOfManifest(manifest);
    for (const [i, short] of areas.entries()) {
    const profile = latest.get(short) ?? tooNew.get(short);
    if (!profile) continue;
    entries.push({
      key: i === 0 ? `connector:${manifest.id}` : `connector:${manifest.id}:${short}`,
      name: areas.length > 1 ? `${manifest.name} — ${profile.name ?? short}` : manifest.name,
      description: manifest.description || profile.description,
      profile,
      kind: 'connector',
      ready: integrations.find(i => i.id === manifest.id)?.running === true,
      setupId: manifest.id,
      ...outdated(short),
      ...(manifest.intentHint && i === 0 ? { intentHint: manifest.intentHint } : {}),
    });
    }
  }
  for (const b of builtins) {
    const profile = latest.get(shortOf(b.profile)) ?? tooNew.get(shortOf(b.profile));
    if (!profile) continue; // the AS does not serve the profile (yet) — a mandate could not be signed
    entries.push({
      key: `builtin:${b.id}`,
      name: b.name,
      description: b.description || profile.description,
      profile,
      kind: 'builtin',
      ready: b.available,
      unavailableReason: b.available ? undefined : 'Available only while simulation mode is on.',
      ...outdated(shortOf(b.profile)),
      ...(b.intentHint ? { intentHint: b.intentHint } : {}),
    });
  }
  return entries;
}

/**
 * The entry a caller asked to preselect — e.g. the dashboard's first-run card
 * linking straight to Delegation instead of making the person find it in the
 * grid. Matched by short id so the caller doesn't need to track which profile
 * version is current. Returns undefined (never a dead redirect) when the
 * profile isn't in the list, isn't ready yet (e.g. Delegation needs
 * simulation mode on), or `canGive` refuses it (team approver rule) — all of
 * which mean "fall through to the normal grid".
 */
export function findPreselectedEntry<E extends { profile: ProfileSummary; ready: boolean }>(
  entries: readonly E[],
  preselectProfileId: string | null | undefined,
  canGive: (entry: E) => boolean,
): E | undefined {
  if (!preselectProfileId) return undefined;
  return entries.find(
    (e) => shortOf(e.profile.id) === shortOf(preselectProfileId) && e.ready && canGive(e),
  );
}
