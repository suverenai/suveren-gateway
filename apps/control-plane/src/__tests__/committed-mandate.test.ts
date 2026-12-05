/**
 * /internal/mandate carries out only an approved, signed, unused request. A test key stands in for the Authority Server:
 * tickets are really signed (hap-core signTicket) and really verified against the "pinned" key.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { signTicket, encodeDidKey, computeProposalContentHash } from '@hap/core';
import { verifyCommitted, CommittedRefused } from '../lib/committed-mandate';

const kp = generateKeyPairSync('ed25519');
const jwk = kp.privateKey.export({ format: 'jwk' }) as { d: string; x: string };
const priv = new Uint8Array(Buffer.from(jwk.d, 'base64url'));
const pub = Buffer.from(jwk.x, 'base64url');
const KEY_HEX = pub.toString('hex');
const ISSUER = encodeDidKey(pub);

const ARGS = { profile: 'zorblax', limits: { cap: 3 }, mode: 'review' };
// A made-up tool: the control plane knows no tool name, only what the gateway's gating declares for the one it is sent.
const TOOL = 'quux__make_thing';
const NOW = 1_800_000_000;

async function ticket(over: Record<string, unknown> = {}) {
  return signTicket({
    id: 'ticket-1', mandateId: 'm1', groupId: null, boundsHash: 'bh', profileId: 'quuxprofile', action: TOOL, actionType: 'quux-type',
    executionContext: {}, limits: {}, version: '0.8', issuer: ISSUER, timestamp: NOW, proposalId: 'prop-12345', proposalContentHash: computeProposalContentHash(ARGS), ...over,
  } as never, priv);
}
const asReturning = (p: Record<string, unknown> | null) => (async () => (p ? { status: 200, body: { proposal: p } } : { status: 404, body: {} })) as never;
const good = { status: 'executed', tool: TOOL, contentHash: computeProposalContentHash(ARGS) };
const deps = (over: Record<string, unknown> = {}) => ({
  as: asReturning(good), pinnedKeyHex: () => KEY_HEX, dataDir: mkdtempSync(join(tmpdir(), 'suveren-committed-')),
  toolFacts: async (t: string) => (t === TOOL ? { actionType: 'quux-type', createsMandate: 'create' as const } : null), now: () => NOW, ...over,
});
const claim = async (over: { ticket?: unknown; args?: unknown; tool?: string } = {}) => ({ proposalId: 'prop-12345', tool: over.tool ?? TOOL, ticket: over.ticket ?? await ticket(), args: over.args ?? ARGS });
const outcome = async (c: unknown, d: ReturnType<typeof deps>) => { try { const h = await verifyCommitted(c, d as never, false); h.release(); return 'accepted'; } catch (e) { return e instanceof CommittedRefused ? e.code : String(e); } };

describe('a mandate is created only from an approved request', () => {
  it('success: a validly signed ticket for this proposal, tool, action type and content passes; the ticket is spent only by done()', async () => {
    const d = deps();
    const c = await claim();
    const h = await verifyCommitted(c, d as never, false);
    expect(h.ticketId).toBe('ticket-1');
    h.done();
    await expect(verifyCommitted(c, d as never, false)).rejects.toMatchObject({ code: 'ticket_used' }); // replay
  });
  it('a create that failed leaves the ticket usable (release), and two calls at once cannot both pass', async () => {
    const d = deps();
    const c = await claim();
    const first = await verifyCommitted(c, d as never, false);
    await expect(verifyCommitted(c, d as never, false)).rejects.toMatchObject({ code: 'ticket_used' });
    first.release();
    expect(await outcome(c, d)).toBe('accepted');
  });
  it('replay after a restart: the spent ticket is on disk', async () => {
    const d = deps();
    const c = await claim();
    (await verifyCommitted(c, d as never, false)).done();
    expect(await outcome(c, d)).toBe('ticket_used');
  });
  it('refuses a call with no proposal or ticket', async () => {
    expect(await outcome(undefined, deps())).toBe('committed_required');
  });
  it('refuses wrong content: other arguments than were approved', async () => {
    expect(await outcome(await claim({ args: { ...ARGS, limits: { cap: 99 } } }), deps())).toBe('content_mismatch');
  });
  it('refuses wrong content at the Authority Server too (its fingerprint differs)', async () => {
    expect(await outcome(await claim(), deps({ as: asReturning({ ...good, contentHash: 'other' }) }))).toBe('content_mismatch');
  });
  it('refuses a request that was not approved (pending, rejected) or is unknown', async () => {
    expect(await outcome(await claim(), deps({ as: asReturning({ ...good, status: 'pending' }) }))).toBe('not_approved');
    expect(await outcome(await claim(), deps({ as: asReturning({ ...good, status: 'rejected' }) }))).toBe('not_approved');
    expect(await outcome(await claim(), deps({ as: asReturning(null) }))).toBe('proposal_unreadable');
  });
  it('refuses a ticket for another proposal, signed by another key, for another action, of another action type, or stale', async () => {
    expect(await outcome(await claim({ ticket: await ticket({ proposalId: 'prop-other1' }) }), deps())).toBe('ticket_mismatch');
    const other = generateKeyPairSync('ed25519');
    const ojwk = other.privateKey.export({ format: 'jwk' }) as { d: string };
    const forged = await signTicket({ ...(await ticket()), signature: undefined } as never, new Uint8Array(Buffer.from(ojwk.d, 'base64url')));
    expect(await outcome(await claim({ ticket: forged }), deps())).toBe('ticket_signature');
    expect(await outcome(await claim({ ticket: await ticket({ action: 'zorblax__send' }) }), deps())).toBe('wrong_action');
    expect(await outcome(await claim({ ticket: await ticket({ actionType: 'send' }) }), deps())).toBe('wrong_action');
    expect(await outcome(await claim({ ticket: await ticket({ timestamp: NOW - 3600 }) }), deps())).toBe('ticket_stale');
  });
  it('refuses a tool the gateway does not declare as creating a mandate, or a kind that does not match the request', async () => {
    expect(await outcome(await claim({ tool: 'quux__other' }), deps())).toBe('wrong_action');
    expect(await outcome(await claim(), deps({ toolFacts: async () => ({ actionType: 'quux-type' }) }))).toBe('wrong_action');
    expect(await outcome(await claim(), deps({ toolFacts: async () => ({ actionType: 'quux-type', createsMandate: 'change' }) }))).toBe('wrong_action');
  });
  it('refuses when no Authority Server key is pinned', async () => {
    expect(await outcome(await claim(), deps({ pinnedKeyHex: () => null }))).toBe('no_pinned_key');
  });
});
