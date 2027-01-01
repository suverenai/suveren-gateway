/**
 * Reading proposals from the Authority Server with the phone's session (plan 8, "Showing a proposal"; stage D1 is read-only).
 *
 * A phone session may read proposals and, in D2, decide them; nothing else (suveren-as `approveAppMayCall`). Three lists make
 * what waits for this person: the proposals pending for their own domain in a team (there the domain is the account id), the
 * Personal ones (the Authority Server files them under the domain 'owner', as the gateway page reads them), and the ones
 * awaiting their approval (`approver=me`). A list that the person asked for counts as use of the session
 * (plan 6.2: only requests made on a person's action do); a refresh by timer never does.
 *
 * Nothing read here is stored: the list lives in memory, and decrypted content is opened on demand (content.ts).
 */
import type { Proposal } from '@suveren/approval-card/types';
import type { AsApi } from './as-api';

/** The domain the Authority Server files a Personal account's proposals under (the gateway page's PERSONAL_DOMAIN). */
const PERSONAL_DOMAIN = 'owner';
import type { DeviceSession } from './session';

export type ReadResult<T> = { ok: true; data: T } | { ok: false; code: 'session_ended' | 'as_unreachable' | 'as_error' | 'refused' };

/**
 * What the server sends as a request, without plain `toolArgs`: this app shows arguments only from sealed content it opened itself
 * (content.ts), in the rows as on the card.
 */
function sealedOnly(p: unknown): Proposal | null {
  if (!p || typeof (p as Proposal).id !== 'string') return null;
  return { ...(p as Proposal), toolArgs: undefined };
}
function sealedOnlyList(ps: unknown[]): Proposal[] {
  return ps.map(sealedOnly).filter((p): p is Proposal => p !== null);
}

export class ProposalReader {
  constructor(
    private readonly api: AsApi,
    private readonly session: DeviceSession,
    /** The account id: the Personal domain. */
    private readonly userId: () => string,
  ) {}

  private bearer(byPerson: boolean): string | null {
    const b = this.session.bearer();
    if (b && byPerson) this.session.noteUse();
    return b;
  }

  /** The proposals waiting for this person, newest first. */
  async list(byPerson: boolean): Promise<ReadResult<Proposal[]>> {
    const bearer = this.bearer(byPerson);
    if (!bearer) return { ok: false, code: 'session_ended' };
    const [own, personal, approver] = await Promise.all([
      this.api.listPending(this.userId(), bearer), this.api.listPending(PERSONAL_DOMAIN, bearer), this.api.listForApprover(bearer),
    ]);
    for (const r of [own, personal, approver]) {
      if (!r.ok) {
        if (r.status === 401 || r.code === 'SESSION_EXPIRED') { this.session.lost(bearer); return { ok: false, code: 'session_ended' }; }
        // An approver list refused for reconfirmation is not "nothing waiting": say so.
        return { ok: false, code: r.status === 0 ? 'as_unreachable' : r.status >= 500 ? 'as_error' : 'refused' };
      }
    }
    const seen = new Map<string, Proposal>();
    for (const r of [own, personal, approver]) {
      if (!r.ok) continue;
      for (const prop of sealedOnlyList(r.data.proposals)) if (!seen.has(prop.id)) seen.set(prop.id, prop);
    }
    return { ok: true, data: [...seen.values()].sort((a, b) => b.createdAt - a.createdAt) };
  }

  /** One proposal, fresh (the card reads it again before it shows). */
  async get(id: string, byPerson = true): Promise<ReadResult<Proposal>> {
    const bearer = this.bearer(byPerson);
    if (!bearer) return { ok: false, code: 'session_ended' };
    const r = await this.api.proposal(id, bearer);
    if (!r.ok) {
      if (r.status === 401 || r.code === 'SESSION_EXPIRED') { this.session.lost(bearer); return { ok: false, code: 'session_ended' }; }
      return { ok: false, code: r.status === 0 ? 'as_unreachable' : r.status >= 500 ? 'as_error' : 'refused' };
    }
    const p = sealedOnly((r.data as { proposal?: Proposal }).proposal);
    if (!p) return { ok: false, code: 'as_error' };
    return { ok: true, data: p };
  }
  // ─── The Approvals page's reads (the shared page; same session, same limits as `list`) ──────────────

  private async readLists(calls: Array<(bearer: string) => ReturnType<AsApi['listPending']>>, byPerson: boolean): Promise<ReadResult<Proposal[][]>> {
    const bearer = this.bearer(byPerson);
    if (!bearer) return { ok: false, code: 'session_ended' };
    const rs = await Promise.all(calls.map((c) => c(bearer)));
    const lists: Proposal[][] = [];
    for (const r of rs) {
      if (!r.ok) {
        if (r.status === 401 || r.code === 'SESSION_EXPIRED') { this.session.lost(bearer); return { ok: false, code: 'session_ended' }; }
        return { ok: false, code: r.status === 0 ? 'as_unreachable' : r.status >= 500 ? 'as_error' : 'refused' };
      }
      lists.push(sealedOnlyList(r.data.proposals));
    }
    return { ok: true, data: lists };
  }

  /**
   * "Others": what waits on other people. The proposals this person approved that still need more approvals (from the person's
   * own pending lists), plus their own still-pending ones (`creator=me`; an older server answers 400: then only the first kind,
   * never a guess). One entry per id, newest first.
   */
  async waitingOnOthers(): Promise<ReadResult<Proposal[]>> {
    const me = this.userId();
    const bearer = this.session.bearer();
    if (!bearer) return { ok: false, code: 'session_ended' };
    const created = await this.api.listCreatedByMe(bearer);
    if (!created.ok && created.status === 401) { this.session.lost(bearer); return { ok: false, code: 'session_ended' }; }
    // Only an older server's 400 is tolerated (then only the first kind); any other failed read is a failure, not a shorter list.
    if (!created.ok && created.status !== 400) return { ok: false, code: created.status === 0 ? 'as_unreachable' : created.status >= 500 ? 'as_error' : 'refused' };
    const own = await this.readLists([(b) => this.api.listPending(me, b), (b) => this.api.listPending(PERSONAL_DOMAIN, b)], false);
    if (!own.ok) return own;
    const approvedByMe = own.data.flat().filter((p) => p.status === 'pending' && !!p.pendingApprovers && p.pendingApprovers.includes(me) && !!p.approvedBy && me in p.approvedBy);
    const createdByMe = created.ok ? sealedOnlyList(created.data.proposals) : [];
    const seen = new Map<string, Proposal>();
    for (const p of [...approvedByMe, ...createdByMe]) if (!seen.has(p.id)) seen.set(p.id, p);
    return { ok: true, data: [...seen.values()].sort((a, b) => b.createdAt - a.createdAt) };
  }

  /** "All": this person's proposals of every status (or only the pending ones), the personal and the team domain, one entry per id. */
  async thread(status: 'pending' | 'all'): Promise<ReadResult<Proposal[]>> {
    const me = this.userId();
    const read = (d: string) => (b: string) => (status === 'all' ? this.api.listAll(d, b) : this.api.listPending(d, b));
    const r = await this.readLists([read(me), read(PERSONAL_DOMAIN)], false);
    if (!r.ok) return r;
    const seen = new Map<string, Proposal>();
    for (const p of r.data.flat()) if (!seen.has(p.id)) seen.set(p.id, p);
    return { ok: true, data: [...seen.values()].sort((a, b) => b.createdAt - a.createdAt) };
  }

  /** The titles of this person's mandates by authorization id (`GET /api/mandates/mine`): the request row's mandate line. */
  async mandateTitles(): Promise<ReadResult<Record<string, string>>> {
    const bearer = this.session.bearer();
    if (!bearer) return { ok: false, code: 'session_ended' };
    const r = await this.api.mine(bearer);
    if (!r.ok) {
      if (r.status === 401 || r.code === 'SESSION_EXPIRED') { this.session.lost(bearer); return { ok: false, code: 'session_ended' }; }
      return { ok: false, code: r.status === 0 ? 'as_unreachable' : r.status >= 500 ? 'as_error' : 'refused' };
    }
    const titles: Record<string, string> = {};
    for (const row of Array.isArray(r.data.mandates) ? r.data.mandates : []) {
      const m = row as { authorization_id?: unknown; title?: unknown };
      if (typeof m.authorization_id === 'string' && typeof m.title === 'string' && m.title.trim()) titles[m.authorization_id] = m.title.trim();
    }
    return { ok: true, data: titles };
  }
}
