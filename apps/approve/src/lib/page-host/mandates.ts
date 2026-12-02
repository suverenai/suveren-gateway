/**
 * The phone's side of the shared Mandates page (packages/approval-card/src/pages/mandates/host.ts).
 * Reads the Authority Server only, through the session's client (pageBound().api). A part the phone cannot serve is left out:
 * no "+ New mandate", no Edit / Extend / Copy (they open the computer's mandate screen), no Archive (the computer's own flag).
 *
 * End is the phone's own signed end (lib/mandate-end.ts): the shared card's End button hands the mandate to the app, which
 * runs the End screen. The app gives the page what it verified through {@link PhoneMandatesContext}.
 */
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { MandatesHost, MandateActions, MandateRow } from '@suveren/approval-card/pages-host/mandates/host';
import { mandateRowFromMine } from '@suveren/approval-card/lib/mandate-rows';
import type { CumulativeUsageEntry, ProfileSummary, ReceiptPage } from '@suveren/approval-card/types';
import { pageBound } from './bound';
import { readOwnMandates, type OwnMandate } from '../mandate-end';
import { verifiedScope } from '../mandate-scope';
import { profileMatchingHash, signedLimits } from '../mandate-limits';

/** The signed-in session's bearer; throws when there is none (fail visibly). */
function bearer(): string {
  const pb = pageBound();
  const b = pb.bearer ? pb.bearer() : pb.session?.bearer();
  if (!b) throw new Error('The app is not signed in.');
  return b;
}
function api() {
  const a = pageBound().api;
  if (!a) throw new Error('The app is not signed in.');
  return a;
}

/** What the card host's profile reads are on the phone: the Authority Server's public profile routes. */
export const phoneProfiles = {
  // The area catalog is built from the checked copies only: id, name and version of the areas this person's verified mandates are signed
  // under. No name, version or free text (`whatsNew`) of the Authority Server's catalog reaches the screen, and no newer version is announced.
  list: async (): Promise<ProfileSummary[]> => {
    await readVerified();
    if (verified.for !== pageBound()) return [];
    return [...verified.profiles].map(([id, p]) => {
      const v = p as { name?: unknown; version?: unknown };
      return { id, ...(typeof v.name === 'string' ? { name: v.name } : {}), version: typeof v.version === 'string' ? v.version : (id.split('@')[1] ?? ''), description: '', paths: [] } as ProfileSummary;
    });
  },
  // Only an area definition the phone hash-checked against a signed mandate (listMine): the labels and units on the screen are never from
  // another download. An area no verified mandate of this person names has no copy here, and the read fails visibly.
  get: async (id: string): Promise<unknown> => {
    const have = () => (verified.for === pageBound() ? verified.profiles.get(id) : undefined);
    const hit = have();
    if (hit) return hit;
    await readVerified();
    const after = have();
    if (!after) throw new Error('The area could not be loaded.');
    return after;
  },
};

/** The checked area definitions of this session, by area id (filled by `readVerified`); reset when the session changes. */
const verified: { for: unknown; profiles: Map<string, unknown> } = { for: null, profiles: new Map() };

/** The account's newest tickets (`/api/tickets/mine`): the page reads "used today" and "Tickets under this mandate" from them. */
export async function phoneReceiptsPage(options?: { before?: string; profile?: string; limit?: number }): Promise<ReceiptPage> {
  const r = await api().tickets(options ?? {}, bearer());
  if (!r.ok) throw new Error('The tickets could not be loaded.');
  return { receipts: (Array.isArray(r.data.tickets) ? r.data.tickets : []) as ReceiptPage['receipts'], nextBefore: r.data.nextBefore ?? null };
}

/** The Authority Server's running count of a mandate's cumulative limits; null when it sends none. */
export async function phoneAuthorizationUsage(authorizationId: string): Promise<CumulativeUsageEntry[] | null> {
  // A phone session may not read this route today (the Authority Server answers 403): no figure, never a guess.
  let r;
  try { r = await api().authorization(authorizationId, bearer()); } catch { return null; }
  if (!r.ok) return null;
  // Only the count: the Authority Server alone knows `used`. The limit shown is the one the person signed (the page falls back to the
  // mandate's own, hash-checked limit when `limit` is null); the server's figure is never printed as the mandate's limit.
  return Array.isArray(r.data.cumulative_usage) ? (r.data.cumulative_usage as CumulativeUsageEntry[]).map((e) => ({ ...e, limit: null })) : null;
}

/** What the app hands the page: the mandates its own check let it end, and the notes and cards that belong under "Your mandates". */
export interface PhoneMandatesBridge {
  /** The person's own mandates this phone verified (lib/mandate-end.ts `readOwnMandates`): only these can be ended here. */
  own: OwnMandate[];
  /** Opens the app's End screen for one of them. */
  onEnd(m: OwnMandate): void;
  /** Authorization ids the phone's own check holds back (shown by `nodes`, not in the list). */
  heldIds?: ReadonlySet<string>;
  /** Notes and held-back cards the app shows with the list. */
  afterHeader?: ReactNode;
  nodes?: ReactNode;
}

export const PhoneMandatesContext = createContext<PhoneMandatesBridge>({ own: [], onEnd: () => undefined });

function usePhoneActions(): MandateActions {
  const b = useContext(PhoneMandatesContext);
  return useMemo<MandateActions>(() => ({
    heldIds: b.heldIds,
    endWord: true,
    canRevoke: (row) => b.own.some((m) => m.authorizationId === row.authorization_id),
    onRevoke: (id) => { const m = b.own.find((x) => x.authorizationId === id); if (m) b.onEnd(m); },
    afterHeader: b.afterHeader,
    nodes: b.nodes,
  }), [b]);
}

/** The expiry and the commitment of a row come from the signed mandate, never from the Authority Server's list. */
function signedFacts(expiresAt: number, mode: string | null): Pick<MandateRow, 'earliest_expiry' | 'remaining_seconds' | 'deferred_commitment_domains'> {
  return {
    earliest_expiry: new Date(expiresAt * 1000).toISOString(),
    remaining_seconds: Math.max(0, expiresAt - Math.floor(Date.now() / 1000)),
    // The page reads only whether any domain defers: the signed mode decides ('automatic' defers none; a missing mode is read as asking first).
    deferred_commitment_domains: mode === 'automatic' ? [] : ['owner'],
  };
}

let inflight: Promise<MandateRow[]> | null = null;

/** One read of the list, shared by the page and by the area reads that wait for it. */
function readVerified(): Promise<MandateRow[]> {
  if (!inflight) inflight = readMine().finally(() => { inflight = null; });
  return inflight;
}

async function readMine(): Promise<MandateRow[]> {
  const b = pageBound();
  const a = api();
  if (!b.session || !b.accounts) throw new Error('The app is not signed in.');
  const own = await readOwnMandates({ keys: b.keys, api: a, accounts: b.accounts, session: b.session, now: () => Math.floor(Date.now() / 1000) });
  if (!own.ok) throw new Error('Your mandates could not be loaded.');
  const active = new Map(own.items.map((m) => [m.authorizationId, m]));
  const ended = new Map(own.ended.map((m) => [m.authorizationId, m]));
  const expired = new Map(own.expired.map((m) => [m.authorizationId, m]));
  if (verified.for !== b) { verified.for = b; verified.profiles = new Map(); }
  // The list the verification already read (not asked twice); each distinct area is downloaded once, all at the same time.
  const listed = (own.list as Array<Record<string, unknown>>).filter((row) => {
    const id = typeof row?.authorization_id === 'string' ? row.authorization_id : '';
    return (active.get(id) ?? ended.get(id) ?? expired.get(id))?.profileId;
  });
  const profiles = new Map<string, Promise<unknown>>();
  const profileOf = (id: string) => {
    let p = profiles.get(id);
    if (!p) { p = a.profile(id).then((x) => (x.ok ? x.data : null)).catch(() => null); profiles.set(id, p); }
    return p;
  };
  const downloads = new Map<string, unknown>();
  await Promise.all([...new Set(listed.map((row) => (active.get(row.authorization_id as string) ?? ended.get(row.authorization_id as string) ?? expired.get(row.authorization_id as string))!.profileId!))]
    .map(async (id) => { downloads.set(id, await profileOf(id)); }));
  const rows: MandateRow[] = [];
  for (const row of listed) {
    const id = row.authorization_id as string;
    const m = active.get(id) ?? ended.get(id) ?? expired.get(id)!;
    const mapped = mandateRowFromMine(row);
    // The area is the signed mandate's; the list's `profileId` is not read. Its definition counts only when it hashes to the signed hash.
    const profile = profileMatchingHash(downloads.get(m.profileId!), m.profileHash);
    if (profile) verified.profiles.set(m.profileId!, profile);
    const shown = profile ? signedLimits(mapped.frame, profile, { profileHash: m.profileHash, boundsHash: m.boundsHash }) : null;
    // The scope comes from the sealed body and is shown only when it hashes to the signed `scope_hash` under the checked area; an area
    // or a mandate without scope fields shows no Scope line at all, an unverifiable one shows nothing of it (never the server's value).
    const sealedScope = 'sealedScope' in m ? verifiedScope(m.sealedScope, profile, m.scopeHash) : null;
    const scopeShown = sealedScope ? Object.fromEntries(Object.entries(sealedScope).filter(([, v]) => v !== '')) : null;
    const endedRow = ended.get(id);
    const expiredRow = expired.get(id);
    // What the row shows comes from the signed mandate: area, end date, commitment, signing date, the limits that hash to the signed
    // bounds. A listed mandate has a verified grant, so it is "active"; the list's own state, domain badges and creation time are not shown.
    // An ended one is "revoked": checked when a revoke verified on this phone's chain, else only as the Authority Server reports it.
    // An expired one is "expired" by the signed end date.
    rows.push({
      ...mapped, profile_id: m.profileId!, ...signedFacts(m.expiresAt, m.mode),
      // The title the computer sealed into the body when there is one (mandate-end.ts), else the list's, as before.
      ...(active.get(id)?.sealedTitle ? { title: active.get(id)!.sealedTitle } : {}),
      sp_status: endedRow ? 'revoked' : expiredRow ? 'expired' : 'active',
      ...(endedRow && !endedRow.end ? { end_reported_only: true } : {}),
      required_domains: [], attested_domains: [], missing_domains: [],
      created_at: typeof m.issuedAt === 'number' ? new Date(m.issuedAt * 1000).toISOString() : '',
      ...(shown ? { frame: shown } : { frame: {}, limits_unverified: true }),
      ...(scopeShown && Object.keys(scopeShown).length > 0 ? { scope_shown: scopeShown } : {}),
      // Where it applies: the signed mandate names other approvers (a team's), else nothing signed says. The page never prints "Personal".
      applies_to: m.team ? 'team' : 'unknown',
    });
  }
  return rows;
}

export const phoneMandates: MandatesHost = {
  // Only mandates this phone verified (signed mandate under the pinned key, owned by this person, newest grant on this phone's chain;
  // an ended one by a revoke on the chain or the person's own grant) are listed; the Authority Server's list alone is not evidence.
  listMine: () => readVerified(),
  useActions: usePhoneActions,
};
