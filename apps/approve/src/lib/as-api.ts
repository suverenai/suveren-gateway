/**
 * The phone's calls to the Authority Server, typed, over the one {@link Transport}. Every answer is a {@link Result}: the
 * screens never read a raw body, and the server's `message` is never shown (the words are in texts.ts, chosen by `code`).
 *
 * Routes that exist today (suveren-as stage C): chain, challenge, session, proposals. Routes the phone needs that the Authority
 * Server does NOT have yet are marked PROPOSED: the enrolment-code `genesis` with a passkey registration, phone sign-in with a
 * check, the pairing mailbox, the phone's passkey registration with an `add`. See the hand-over report.
 */
import type { Transport, Reply } from './transport';
import { asErrorCode, UnreachableError } from './transport';

export type Result<T> =
  | { ok: true; data: T; status: number }
  | { ok: false; code: string; status: number };

const CODE_SHAPE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** A refusal's code: the envelope `{ approved:false, errors:[{ code }] }`, the plain `{ code }` of the older routes, else a code from the status. */
export function refusalCode(reply: Reply): string {
  const fromEnvelope = asErrorCode(reply.body);
  if (fromEnvelope) return fromEnvelope;
  const plain = (reply.body as { code?: unknown } | null)?.code;
  if (typeof plain === 'string' && CODE_SHAPE.test(plain)) return plain;
  if (reply.status === 401) return 'UNAUTHENTICATED';
  if (reply.status === 429) return 'RATE_LIMITED';
  return reply.status >= 500 ? 'AS_ERROR' : 'REFUSED';
}

export interface ChainAnswer {
  root_did: string;
  entries: unknown[];
  head: { seq: number; hash: string };
  pending_identity_reset?: { id: string; effective_at: number };
}

export interface SessionAnswer {
  token: string;
  expires_at: number;
  user: { id: string; name?: string; email?: string; did: string };
  head: { seq: number; hash: string };
}

// The mailbox's shapes are the shared package's (the gateway's control plane speaks the same ones).
import type { MailboxMessage, MailboxAnswer } from '@suveren/pairing';
export type { MailboxMessage, MailboxAnswer };

/**
 * The refusals that mean "this session is over" when a call carried the session's bearer: the phone's idle hour or 12 hours
 * (`SESSION_EXPIRED`, on reads too since owner decision B3), a session the server no longer has (a device route's
 * `DEVICE_SESSION_REQUIRED`, any other route's plain 401). Never a refused check or signature (`BAD_CHECK`, ...).
 */
const SESSION_OVER = new Set(['SESSION_EXPIRED', 'DEVICE_SESSION_REQUIRED', 'UNAUTHENTICATED']);

export class AsApi {
  private sessionRefused: ((bearer: string) => void) | null = null;

  constructor(private readonly t: Transport) {}

  /** Told of every call whose bearer the server refused as an ended session, whatever read or write made it (lib/session.ts). */
  onSessionRefused(fn: (bearer: string) => void): void { this.sessionRefused = fn; }

  private async go<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, opts: { body?: unknown; bearer?: string } = {}): Promise<Result<T>> {
    let reply: Reply;
    try {
      reply = await this.t.call(method, path, opts);
    } catch (e) {
      if (e instanceof UnreachableError) return { ok: false, code: 'as_unreachable', status: 0 };
      throw e;
    }
    if (reply.status >= 200 && reply.status < 300) return { ok: true, data: (reply.body ?? {}) as T, status: reply.status };
    const code = refusalCode(reply);
    if (opts.bearer && reply.status === 401 && SESSION_OVER.has(code)) this.sessionRefused?.(opts.bearer);
    return { ok: false, code, status: reply.status };
  }

  // ─── chain and session (exist) ───────────────────────────────────────────────

  challenge(keyId: string) {
    return this.go<{ nonce: string; expires_at: number; aud: string }>('POST', '/api/devices/challenge', { body: { key_id: keyId } });
  }

  /** `check` is the phone's passkey assertion over the sign-in's object hash. PROPOSED: the Authority Server refuses a phone sign-in today (`PHONE_SIGNIN_NOT_AVAILABLE`). */
  openSession(signin: unknown, sig: string, check: unknown) {
    return this.go<SessionAnswer>('POST', '/api/devices/session', { body: { signin, sig, check } });
  }

  endSession(bearer: string) {
    return this.go<{ ended: boolean }>('DELETE', '/api/devices/session', { bearer });
  }

  chain(rootDid: string, bearer: string, since?: number) {
    const q = `did=${encodeURIComponent(rootDid)}${since !== undefined ? `&since=${since}` : ''}`;
    return this.go<ChainAnswer>('GET', `/api/devices/chain?${q}`, { bearer });
  }

  /** `genesis` from a phone: the entry, the one-time enrolment code and the passkey registration (plan 3.2 rule 2a). The passkey member is PROPOSED. */
  genesis(entry: unknown, enrolmentCode: string, passkey: unknown) {
    return this.go<{ head: { seq: number; hash: string } }>('POST', '/api/devices/chain', { body: { entry, enrolment_code: enrolmentCode, passkey } });
  }

  /** `add` by a granting device (the phone admitting a computer). */
  appendEntry(entry: unknown, bearer: string, extra: Record<string, unknown> = {}) {
    return this.go<{ head: { seq: number; hash: string } }>('POST', '/api/devices/chain', { body: { entry, ...extra }, bearer });
  }

  /**
   * Stage a `rotate-root` for the email confirmation (the recovery hand-off, `return: "app"`: no port, no state, no PKCE; the
   * phone reads the chain itself afterwards). No session: the entry carries its own proof.
   */
  stageRecovery(entry: unknown) {
    return this.go<{ handoff_id?: unknown; expires_at?: unknown }>('POST', '/api/devices/recovery/handoffs', { body: { entry, return: 'app' } });
  }

  // ─── pairing mailbox (PROPOSED: not built in the Authority Server) ─────────────

  createMailbox(pairingId: string, expiresAt: number, bearer: string) {
    return this.go<Record<string, never>>('POST', '/api/devices/pairings', { body: { pairing_id: pairingId, expires_at: expiresAt }, bearer });
  }

  readMailbox(pairingId: string) {
    return this.go<MailboxAnswer>('GET', `/api/devices/pairings/${encodeURIComponent(pairingId)}`);
  }

  postMessage(pairingId: string, message: MailboxMessage) {
    return this.go<Record<string, never>>('POST', `/api/devices/pairings/${encodeURIComponent(pairingId)}/messages`, { body: message });
  }

  /**
   * The new phone's passkey registration, for the computer that admits it (the plan has no place for it in `open`; see
   * the hand-over, open question). PROPOSED: the Authority Server holds it under the pairing id until the admitter's `add` arrives.
   */
  postPairingPasskey(pairingId: string, passkey: unknown) {
    return this.go<Record<string, never>>('POST', `/api/devices/pairings/${encodeURIComponent(pairingId)}/passkey`, { body: passkey });
  }

  // ─── proposals (exist; a phone session may read and decide them) ───────────────

  listPending(domain: string, bearer: string) {
    return this.go<{ proposals: unknown[] }>('GET', `/api/proposals?domain=${encodeURIComponent(domain)}`, { bearer });
  }

  listForApprover(bearer: string) {
    return this.go<{ proposals: unknown[] }>('GET', '/api/proposals?approver=me', { bearer });
  }

  proposal(id: string, bearer: string) {
    return this.go<{ proposal: unknown }>('GET', `/api/proposals/${encodeURIComponent(id)}`, { bearer });
  }

  // ─── what the card needs besides the proposal (stage D2) ───────────────────────────────

  /**
   * The signed mandates of one authorization (`GET /api/mandates?authorization_id=`). PROPOSED for a phone session: `approveAppMayCall`
   * refuses it today. The phone reads `mandates[].blob` and `revoked` only; everything else in the answer is ignored.
   */
  mandates(authorizationId: string, bearer: string) {
    return this.go<{ mandates?: unknown[]; revoked?: unknown }>('GET', `/api/mandates?authorization_id=${encodeURIComponent(authorizationId)}`, { bearer });
  }

  /** The grants stored for a mandate (`GET /api/mandates/:id/grants`: a device session of `approve-app` is allowed today). The phone verifies each. */
  grants(mandateId: string, bearer: string) {
    return this.go<{ grants?: unknown[] }>('GET', `/api/mandates/${encodeURIComponent(mandateId)}/grants`, { bearer });
  }

  /** Gives prepared for this person's devices that hold no grant yet (`GET /api/mandates/prepared`), each with this phone's own wrap. */
  /** Dashboard passkeys waiting for one of this person's devices (`GET /api/passkeys/register/pending`, AS step 17). */
  pendingPasskeys(bearer: string) {
    return this.go<{ pending?: unknown[] }>('GET', '/api/passkeys/register/pending', { bearer });
  }

  /** Approve one: `{ register, sig, check }` (`POST /api/passkeys/register`). */
  approvePasskey(body: unknown, bearer: string) {
    return this.go<{ registered?: unknown; cred_id?: unknown }>('POST', '/api/passkeys/register', { body, bearer });
  }

  prepared(bearer: string) {
    return this.go<{ prepared?: unknown[] }>('GET', '/api/mandates/prepared', { bearer });
  }

  /** This person's own authorizations (`GET /api/mandates/mine`; a phone session may since D3, device keys on): the gateway's list. */
  mine(bearer: string) {
    return this.go<{ mandates?: unknown[] }>('GET', '/api/mandates/mine', { bearer });
  }

  /** The sealed bodies of a mandate's versions (`GET /api/mandates/:id/body`), each with this phone's own wrap. */
  mandateBodies(mandateId: string, bearer: string) {
    return this.go<{ bodies?: unknown[] }>('GET', `/api/mandates/${encodeURIComponent(mandateId)}/body`, { bearer });
  }

  /** Store this phone's grant (`POST /api/mandates/:id/grants`, plan 4.4): `{ grant, sig, check }`. The AS verifies it against the chain. */
  postGrant(mandateId: string, body: unknown, bearer: string) {
    return this.go<{ grant_hash?: unknown; mandate_version?: unknown }>('POST', `/api/mandates/${encodeURIComponent(mandateId)}/grants`, { body, bearer });
  }

  /** The gateways' signed receipts of a mandate's grants (`GET /api/mandates/:id/receipts`, DEC-23). The phone verifies each. */
  receipts(mandateId: string, bearer: string) {
    return this.go<{ receipts?: unknown[] }>('GET', `/api/mandates/${encodeURIComponent(mandateId)}/receipts`, { bearer });
  }

  /** A profile by id (`GET /api/profiles/:id`): public, no session needed, so none is sent. The phone checks its hash against the signed mandate. */
  profile(profileId: string) {
    return this.go<unknown>('GET', `/api/profiles/${encodeURIComponent(profileId)}`);
  }

  // ─── a colleague's request (team approval, slice S3): the team's signed member list, as the Authority Server carries it ──────

  /**
   * One window of the team's signed lists from version `from`, and the leaves of that window (`GET /api/teams/:id/trust`; a phone session of an
   * active member may read it). The Authority Server only carries: the phone verifies every list, anchor and leave itself.
   */
  teamTrust(teamId: string, q: { from?: number; leavesAfter?: number; leavesLimit?: number }, bearer: string) {
    const p = new URLSearchParams();
    if (q.from !== undefined) p.set('from', String(q.from));
    if (q.leavesAfter !== undefined) p.set('leaves_after', String(q.leavesAfter));
    if (q.leavesLimit !== undefined) p.set('leaves_limit', String(q.leavesLimit));
    const qs = p.toString();
    return this.go<Record<string, unknown>>('GET', `/api/teams/${encodeURIComponent(teamId)}/trust${qs ? `?${qs}` : ''}`, { bearer });
  }

  /** The teams this person is in (and their Personal workspace). */
  groups(bearer: string) {
    return this.go<{ groups?: unknown }>('GET', '/api/groups', { bearer });
  }

  /** This person's own latest anchor for the team (`GET /api/teams/:id/anchor`): `{ anchor: { anchor, sig, check, ... } | null }`. */
  teamAnchor(teamId: string, bearer: string) {
    return this.go<{ anchor?: unknown }>('GET', `/api/teams/${encodeURIComponent(teamId)}/anchor`, { bearer });
  }

  // ─── a computer's change to a connector login, confirmed here (plan 7 phone path, stage D3) ────────────────────────────

  /** The open change requests this phone holds a wrap for, its own wrap only. */
  confirmations(bearer: string) {
    return this.go<{ requests?: unknown[] }>('GET', '/api/devices/confirmations', { bearer });
  }

  /** The phone's signed answer `{ confirmation, sig, check? }`. The first answer wins (409 after). */
  answerConfirmation(requestId: string, body: { confirmation: unknown; sig: string; check?: unknown }, bearer: string) {
    return this.go<{ status?: string }>('POST', `/api/devices/confirmations/${encodeURIComponent(requestId)}/answer`, { body, bearer });
  }

  /** A signed decision (`POST /api/proposals/:id/(approve|reject|resolve|withdraw)`); a phone session is allowed to. */
  decide(proposalId: string, route: 'approve' | 'reject' | 'resolve' | 'withdraw', body: unknown, bearer: string) {
    return this.go<Record<string, unknown>>('POST', `/api/proposals/${encodeURIComponent(proposalId)}/${route}`, { body, bearer });
  }

  /** The Authority Server's VAPID public key (`GET /api/push/key`, stage D4): public, no session. 503 PUSH_NOT_CONFIGURED when it sends none. */
  pushKey() {
    return this.go<{ key: string }>('GET', '/api/push/key');
  }

  /** Store this phone's Web Push subscription (`PUT /api/devices/me/push`): the browser's PushSubscription JSON. */
  putPush(subscription: { endpoint: string; keys: { p256dh: string; auth: string } }, bearer: string) {
    return this.go<Record<string, never>>('PUT', '/api/devices/me/push', { body: subscription, bearer });
  }

  /** Remove this phone's subscription (`DELETE /api/devices/me/push`). */
  deletePush(bearer: string) {
    return this.go<Record<string, never>>('DELETE', '/api/devices/me/push', { bearer });
  }

  // ─── the shared Tickets page (stream: Tickets) ─────────────────────────────────────────────────────────────────

  /**
   * This person's own tickets, newest first (`GET /api/tickets/mine`), with the cursor for "Load older".
   * GAP: the Authority Server's `approveAppMayCall` does not list this route for a phone session today (it answers
   * 403 DEVICE_KIND_NOT_ALLOWED); the page then shows that the tickets could not be loaded.
   */
  ticketsMine(opts: { before?: string; limit?: number }, bearer: string) {
    const q = new URLSearchParams();
    if (opts.before) q.set('before', opts.before);
    if (opts.limit) q.set('limit', String(opts.limit));
    const qs = q.toString();
    return this.go<{ tickets?: unknown[]; nextBefore?: string | null }>('GET', `/api/tickets/mine${qs ? `?${qs}` : ''}`, { bearer });
  }

  /** Every proposal of one domain, whatever its status (`GET /api/proposals?domain=&status=all`): the refused ones carry their `refusal`. */
  proposalsAll(domain: string, bearer: string) {
    return this.go<{ proposals: unknown[] }>('GET', `/api/proposals?domain=${encodeURIComponent(domain)}&status=all`, { bearer });
  }

  // ─── the shared pages (Mandates stream) ──────────────────────────────────────────────────────────────────────────────────

  /** Every profile version the Authority Server serves, as summaries (`GET /api/profiles`: public, no session). Mandates stream. */
  profiles() {
    return this.go<{ profiles?: unknown[] }>('GET', '/api/profiles');
  }

  // ─── Approvals page (stream "approvals"): the shared page's extra reads ───────────────────────────

  /** The caller's own still-pending proposals (`GET /api/proposals?creator=me`); 400 on a server older than suveren-as#89. */
  listCreatedByMe(bearer: string) {
    return this.go<{ proposals: unknown[] }>('GET', '/api/proposals?creator=me', { bearer });
  }

  /** A domain's proposals of every status (`GET /api/proposals?domain=&status=all`): the Approvals page's "All" view. */
  listAll(domain: string, bearer: string) {
    return this.go<{ proposals: unknown[] }>('GET', `/api/proposals?domain=${encodeURIComponent(domain)}&status=all`, { bearer });
  }

  /** The tickets of this account, newest first, one window (`GET /api/tickets/mine`). Mandates stream. */
  tickets(o: { before?: string; profile?: string; limit?: number }, bearer: string) {
    const q = new URLSearchParams();
    if (o.before) q.set('before', o.before);
    if (o.profile) q.set('profile', o.profile);
    if (o.limit) q.set('limit', String(o.limit));
    const qs = q.toString();
    return this.go<{ tickets?: unknown[]; nextBefore?: string | null }>('GET', `/api/tickets/mine${qs ? `?${qs}` : ''}`, { bearer });
  }

  /** The summary of one authorization, with the team-wide `cumulative_usage` when the caller is an active member (`GET /api/authorizations/:id`). Mandates stream. */
  authorization(authorizationId: string, bearer: string) {
    return this.go<{ cumulative_usage?: unknown }>('GET', `/api/authorizations/${encodeURIComponent(authorizationId)}`, { bearer });
  }
}
