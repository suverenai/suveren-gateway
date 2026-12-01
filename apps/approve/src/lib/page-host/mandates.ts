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
import { limitsMatchSigned } from '../mandate-limits';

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
  list: async (): Promise<ProfileSummary[]> => {
    const r = await api().profiles();
    if (!r.ok) throw new Error('The areas could not be loaded.');
    return (Array.isArray(r.data.profiles) ? r.data.profiles : []) as ProfileSummary[];
  },
  get: async (id: string): Promise<unknown> => {
    const r = await api().profile(id);
    if (!r.ok) throw new Error('The area could not be loaded.');
    return r.data;
  },
};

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
  return Array.isArray(r.data.cumulative_usage) ? (r.data.cumulative_usage as CumulativeUsageEntry[]) : null;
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

export const phoneMandates: MandatesHost = {
  // Only mandates this phone verified (signed mandate under the pinned key, owned by this person, newest grant on this phone's chain)
  // are listed; the Authority Server's list alone is not evidence. A limit is shown only when it hashes to the signed bounds_hash.
  listMine: async () => {
    const b = pageBound();
    const a = api();
    if (!b.session || !b.accounts) throw new Error('The app is not signed in.');
    const own = await readOwnMandates({ keys: b.keys, api: a, accounts: b.accounts, session: b.session, now: () => Math.floor(Date.now() / 1000) });
    if (!own.ok) throw new Error('Your mandates could not be loaded.');
    const verified = new Map(own.items.map((m) => [m.authorizationId, m]));
    const r = await a.mine(bearer());
    if (!r.ok) throw new Error('Your mandates could not be loaded.');
    const profiles = new Map<string, Promise<unknown>>();
    const profileOf = (id: string) => {
      let p = profiles.get(id);
      if (!p) { p = a.profile(id).then((x) => (x.ok ? x.data : null)).catch(() => null); profiles.set(id, p); }
      return p;
    };
    const rows: MandateRow[] = [];
    for (const raw of Array.isArray(r.data.mandates) ? r.data.mandates : []) {
      const row = raw as Record<string, unknown>;
      const m = typeof row.authorization_id === 'string' ? verified.get(row.authorization_id) : undefined;
      if (!m) continue;
      const mapped = mandateRowFromMine(row);
      const ok = m.profileId === mapped.profile_id && limitsMatchSigned(mapped.frame, await profileOf(mapped.profile_id), { profileHash: m.profileHash, boundsHash: m.boundsHash });
      rows.push(ok ? mapped : { ...mapped, frame: {}, limits_unverified: true });
    }
    return rows;
  },
  useActions: usePhoneActions,
};
