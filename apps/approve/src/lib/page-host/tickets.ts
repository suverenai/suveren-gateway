/**
 * The phone's side of the shared Tickets page (packages/approval-card/src/pages/tickets/host.ts).
 * Reads the Authority Server only, through the session's client (liveBound().api). A part the phone cannot serve is left out:
 * the computer's archive (what was sent, the result, what was shown, the evidence file, "new since your last visit") is not
 * a member here, so the page shows one line instead.
 */
import type { TicketsHost } from '@suveren/approval-card/pages-host/tickets/host';
import type { ExecutionReceipt, Proposal } from '@suveren/approval-card/types';
import { AS_URL } from '../config';
import type { Result } from '../as-api';
import { pageBound, liveBoundOrNull } from './bound';

/** The domain the Authority Server files a Personal account's proposals under. */
const PERSONAL_DOMAIN = 'owner';

function session() {
  const b = pageBound();
  const bearer = b.bearer?.() ?? null;
  if (!b.api || !bearer) throw new Error('The session has ended.');
  return { api: b.api, bearer, userId: b.userId };
}

/** A refused read is a failure, never an empty list. */
function need<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(`The Authority Server answered ${r.code}.`);
  return r.data;
}

function useViewer() {
  return { isAdmin: false, groupId: null, domain: liveBoundOrNull()?.userId ?? '' };
}

export const phoneTickets: TicketsHost = {
  useViewer,
  getTicketsPage: async (o) => {
    const { api, bearer } = session();
    const d = need(await api.ticketsMine(o, bearer));
    return { receipts: (d.tickets ?? []) as ExecutionReceipt[], nextBefore: d.nextBefore ?? null };
  },
  getProposalsForRefusals: async () => {
    const { api, bearer, userId } = session();
    const lists = await Promise.all([userId, PERSONAL_DOMAIN].map(d => api.proposalsAll(d, bearer)));
    const byId = new Map<string, Proposal>();
    for (const l of lists) for (const p of need(l).proposals as Proposal[]) if (p && typeof p.id === 'string') byId.set(p.id, p);
    return [...byId.values()];
  },
  getMandateTitles: async () => {
    const { api, bearer } = session();
    const titles: Record<string, string> = {};
    for (const m of need(await api.mine(bearer)).mandates ?? []) {
      const a = m as { authorization_id?: unknown; title?: unknown };
      if (typeof a.authorization_id === 'string' && typeof a.title === 'string' && a.title) titles[a.authorization_id] = a.title;
    }
    return titles;
  },
  getAuthorityServerUrl: async () => AS_URL,
};
