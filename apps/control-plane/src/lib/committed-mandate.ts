/**
 * POST /internal/mandate (create or change) may only carry out what a person approved.
 *
 * The route is opened by the internal secret, which any process that can read it holds. Alone, that would be enough to
 * create a mandate with no approval. So a create or change is accepted only together with the approved proposal's id
 * and the ticket the Authority Server signed for it, and this checks, before anything is created:
 *
 *  1. the ticket's signature, against the Authority Server key this gateway pinned, and that it names this proposal;
 *  2. at the Authority Server (the person's own session): the proposal exists, was committed by the approvers or already
 *     executed under that ticket, and its content fingerprint is the fingerprint of the arguments sent here;
 *  3. the ticket was not used for a mandate here before (kept on disk, so a restart does not forget it).
 *
 * The request that is carried out is rebuilt from those arguments by the caller, never taken from the body.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { checkDataFormat, isDataFileFormatError } from '../../../../bundle/lib/data-format.mjs';
import { dirname, join } from 'node:path';
import { verifyTicketSignature, encodeDidKey, TICKET_FRESHNESS_SECONDS } from '@hap/core';
import { computeProposalContentHash } from './content-crypto';
import type { AsCall } from './mandate-ceremony';

export class CommittedRefused extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'CommittedRefused'; }
}

export interface CommittedClaim { proposalId: string; tool: string; ticket: Record<string, unknown>; args: Record<string, unknown> }

export interface CommittedDeps {
  as: AsCall;
  /** The Authority Server's public key this gateway pinned (hex); null when none is pinned. */
  pinnedKeyHex: () => string | null;
  dataDir: string;
  /** What the gateway's own gating declares for a tool: its action type, and whether it creates a mandate (null: no such tool). */
  toolFacts: (tool: string) => Promise<{ actionType: string; createsMandate?: 'create' | 'change' } | null>;
  /** Seconds since the epoch. */
  now?: () => number;
}

const USED_FILE = 'committed-mandate-tickets.json';
/** Tickets being used right now: two calls with one ticket cannot both pass. */
const inFlight = new Set<string>();

function readUsed(dataDir: string): string[] {
  // An array (format 1, never stamped: 0.58.0 reads only an array). A stamped object is a newer format: refused, so the
  // used tickets are never forgotten and overwritten.
  try {
    const v: unknown = JSON.parse(readFileSync(join(dataDir, USED_FILE), 'utf8'));
    checkDataFormat(join(dataDir, USED_FILE), v);
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch (err) {
    if (isDataFileFormatError(err)) throw err;
    return [];
  }
}
function writeUsed(dataDir: string, ids: string[]): void {
  const path = join(dataDir, USED_FILE);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(ids.slice(-5000)), { mode: 0o600 });
  renameSync(tmp, path);
}
const digestOf = (ticketId: string): string => createHash('sha256').update(ticketId).digest('hex');

/**
 * Throws {@link CommittedRefused} unless the claim is an approved, signed, unused request for exactly these arguments.
 * Returns a handle: call `done()` once the mandate was created (the ticket is then spent), or `release()` when it was not
 * (the ticket stays usable, so a failed create can be retried).
 *
 * The proposal is `committed` while approved and becomes `executed` the moment the Authority Server issues the ticket
 * (suveren-as proposal-store.ts: the compare-and-set that the ticket request performs). The gateway runs the tool only after that
 * ticket exists, so by the time this is asked the proposal is `executed`; `committed` is accepted too. What binds the call is the
 * signed ticket: signature, proposal, tool, action type, fresh, and the arguments' fingerprint.
 */
export async function verifyCommitted(claim: unknown, d: CommittedDeps, isChange: boolean): Promise<{ ticketId: string; done: () => void; release: () => void }> {
  const c = (claim ?? {}) as Partial<CommittedClaim>;
  if (typeof c.proposalId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(c.proposalId) || !c.ticket || typeof c.ticket !== 'object' || !c.args || typeof c.args !== 'object') {
    throw new CommittedRefused('committed_required', 'A mandate is created only from an approved request and its ticket.');
  }
  const ticket = c.ticket;
  const ticketId = typeof ticket.id === 'string' ? ticket.id : '';
  if (!ticketId || ticket.proposalId !== c.proposalId) throw new CommittedRefused('ticket_mismatch', 'The ticket is not for this request.');
  const key = d.pinnedKeyHex();
  if (!key || !/^[0-9a-f]{64}$/i.test(key)) throw new CommittedRefused('no_pinned_key', 'This gateway has no pinned Authority Server key to check the ticket against.');
  try {
    await verifyTicketSignature(ticket as never, { trustedIssuers: [encodeDidKey(Buffer.from(key, 'hex'))] });
  } catch {
    throw new CommittedRefused('ticket_signature', 'The ticket\'s signature does not check out.');
  }
  // The ticket is for THE mandate tool and its declared action type, not for some other approved action.
  // The MCP server names the tool with the approval; what makes it "the mandate tool" is what ITS gating declares, not a name here.
  const tool = typeof c.tool === 'string' ? c.tool : '';
  const facts = tool ? await d.toolFacts(tool) : null;
  if (!facts || facts.createsMandate !== (isChange ? 'change' : 'create')) {
    throw new CommittedRefused('wrong_action', 'The approved call is not a tool that creates this kind of mandate.');
  }
  if (ticket.action !== tool || ticket.actionType !== facts.actionType) {
    throw new CommittedRefused('wrong_action', 'The ticket is for another action than creating a mandate.');
  }
  const now = (d.now ?? (() => Date.now() / 1000))();
  if (typeof ticket.timestamp !== 'number' || Math.abs(now - ticket.timestamp) > TICKET_FRESHNESS_SECONDS) {
    throw new CommittedRefused('ticket_stale', 'The ticket is too old to create a mandate from.');
  }
  const hash = computeProposalContentHash(c.args);
  if (typeof ticket.proposalContentHash === 'string' && ticket.proposalContentHash !== hash) {
    throw new CommittedRefused('content_mismatch', 'These arguments are not what was approved.');
  }
  const got = await d.as('GET', `/api/proposals/${encodeURIComponent(c.proposalId)}`);
  const p = (got.body?.proposal ?? got.body) as { status?: unknown; contentHash?: unknown; tool?: unknown } | undefined;
  if (got.status !== 200 || !p) throw new CommittedRefused('proposal_unreadable', 'The approved request could not be read at the Authority Server.');
  if (p.status !== 'committed' && p.status !== 'executed') throw new CommittedRefused('not_approved', 'That request was not approved.');
  if (p.tool !== tool) throw new CommittedRefused('wrong_action', 'The approved request is for another action than creating a mandate.');
  if (typeof p.contentHash !== 'string' || p.contentHash !== hash) throw new CommittedRefused('content_mismatch', 'These arguments are not what was approved.');
  const digest = digestOf(ticketId);
  if (inFlight.has(digest) || readUsed(d.dataDir).includes(digest)) throw new CommittedRefused('ticket_used', 'This ticket already created a mandate.');
  inFlight.add(digest);
  return {
    ticketId,
    // Spent only now that the mandate exists.
    done: () => { try { writeUsed(d.dataDir, [...readUsed(d.dataDir), digest]); } finally { inFlight.delete(digest); } },
    release: () => { inFlight.delete(digest); },
  };
}
