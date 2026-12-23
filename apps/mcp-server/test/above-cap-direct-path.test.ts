/**
 * An above-cap call never runs on a ticket alone (device keys on). The Authority Server is made LAX here: it would issue a ticket for
 * anything. Server first (owner's decision 2026-12-23): the Authority Server is asked first and its answer (eligible approvers, or its
 * refusal) is what the person and the AI see; the gateway's reading of the owner's signed caps (directCallAboveCap) is the last guard:
 * a ticket that comes anyway is not used, and the call goes to approval.
 * Wiring test of the direct (automatic) path in tool-proxy.ts: the rule itself (exceedsSignedCaps, the grant gate) is tested in
 * device-decisions.test.ts and mandate-grants.test.ts; the committed path in device-decisions.test.ts (above-cap proposals).
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerProfile } from '@hap/core';

const above = vi.hoisted(() => ({ value: { ok: true as const, aboveCap: true, approvers: ['did:key:zColleague'] } as Record<string, unknown> }));
vi.mock('../src/lib/device-decisions', async (orig) => ({
  ...(await orig<typeof import('../src/lib/device-decisions')>()),
  directCallAboveCap: vi.fn(async () => above.value),
}));

import { createGatedToolHandler } from '../src/lib/tool-proxy';
import { SPReceiptError } from '../src/lib/sp-client';
import { readSignedCaps } from '../src/lib/device-decisions';
import type { SharedState, EnrichedAuthorization } from '../src/lib/shared-state';
import type { CachedAuthorization } from '../src/lib/attestation-cache';
import type { IntegrationManager, DiscoveredTool } from '../src/lib/integration-manager';
import { testReceiptKeypair, makeSignedReceipt, echoTicketRequest } from './helpers/real-receipt';

const profilesDir = process.env.SUVEREN_PROFILES_DIR ?? join(import.meta.dirname, '..', '..', '..', '..', 'hap-profiles');
const SALES = JSON.parse(readFileSync(join(profilesDir, 'sales', '0.2.profile.json'), 'utf8'));
beforeAll(() => { registerProfile(SALES.id, SALES); });

const TOOL: DiscoveredTool = {
  originalName: 'load_simulation', namespacedName: 'erp__load_simulation', integrationId: 'erp', description: '',
  inputSchema: { type: 'object', properties: {} },
  gating: { profile: 'sales', executionMapping: {}, staticExecution: { action_type: 'setup' } } as unknown as DiscoveredTool['gating'],
};
const BOUNDS = { read_access: 'unlimited', value_max: 1000, discount_max: 0, order_value_daily_max: 1000, quote_daily_max: 0, send_daily_max: 0, order_daily_max: 0, setup_daily_max: 5 };
const AUTH = {
  authorizationId: 'authz_a0000000-0000-4000-8000-00000000a001', profileId: SALES.id, path: 'sales-routine', frame: BOUNDS, bounds: BOUNDS,
  context: { currency: 'EUR' }, attestations: [], requiredDomains: [], attestedDomains: [], deferredCommitmentDomains: [], complete: true,
  signedCommitmentMode: 'review_above_cap', gateContent: null,
} as unknown as EnrichedAuthorization & CachedAuthorization;

function world() {
  const kp = testReceiptKeypair();
  const postReceipt = vi.fn().mockImplementation(async (req: Record<string, unknown> & { idempotencyKey?: string; contentHash?: string; contentBinding?: never }) => ({
    receipt: makeSignedReceipt(kp, { action: req.action as string, ...echoTicketRequest(req as never), executionContext: (req.executionContext as Record<string, unknown>) ?? {}, authorizationId: req.authorizationId as string, profileId: SALES.id, idempotencyKey: req.idempotencyKey, contentHash: req.contentHash, contentBinding: req.contentBinding }),
  }));
  const submitProposal = vi.fn().mockResolvedValue({ proposal: { id: 'prop-above-cap' }, unreadableFor: [], unreadableReaders: [] });
  const state = {
    getEnrichedAuthorizations: () => [AUTH],
    spClient: { postReceipt, submitProposal, isUnlocked: () => true, getAuthorizationSummary: async () => ({ created_by: 'u-owner', approvers_frozen: ['u-colleague'] }) },
    cache: { invalidate: vi.fn(), markNeedsReapproval: vi.fn(), getPublicKey: async () => kp.publicKeyHex, getTrustedIssuer: async () => kp.issuer, isTeamGroup: () => true },
    gatekeeper: { verifyExecution: vi.fn().mockResolvedValue({ result: { approved: true, errors: [] } }) },
    proposalSubmissions: { record: vi.fn(), get: () => undefined },
    executionLog: { record: vi.fn() },
    executionJournal: { begin: () => ({ ok: true }), complete: () => {} },
    archiveReceipt: vi.fn().mockResolvedValue(undefined),
  } as unknown as SharedState;
  const callTool = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
  return { state, postReceipt, submitProposal, callTool, im: { getAllTools: () => [TOOL], callTool, isBuiltin: () => false } as unknown as IntegrationManager };
}

describe('the direct path: above the signed cap, an Authority Server that would issue a ticket anyway', () => {
  it('the Authority Server is asked first; a ticket it issues anyway is not used: the call goes to approval, the tool does not run', async () => {
    above.value = { ok: true, aboveCap: true, approvers: ['did:key:zColleague'] };
    const w = world();
    const r = await createGatedToolHandler(TOOL, w.im, w.state)({});
    expect(w.postReceipt).toHaveBeenCalledOnce();
    expect(w.callTool).not.toHaveBeenCalled();
    expect(w.submitProposal).toHaveBeenCalledOnce();
    // the proposal names exactly the signed approvers (DIDs), and no DID is passed off as an account id
    const sent = w.submitProposal.mock.calls[0][0] as { pendingApprovers: string[]; recipientUserIds: string[] };
    expect(sent.pendingApprovers).toEqual(['did:key:zColleague']);
    expect(sent.recipientUserIds.some(x => x.startsWith('did:'))).toBe(false);
    expect((r.content[0] as { text: string }).text).toMatch(/Approval required|Proposal ID: prop-above-cap/);
  });

  it('above the cap by a reading the Authority Server cannot share (cumulative cap, unreadable cap, no profile): NO ticket is asked for, so nothing is counted twice', async () => {
    above.value = { ok: true, aboveCap: true, approvers: ['did:key:zColleague'], asCanSee: false };
    const w = world();
    const r = await createGatedToolHandler(TOOL, w.im, w.state)({});
    expect(w.postReceipt).not.toHaveBeenCalled();
    expect(w.callTool).not.toHaveBeenCalled();
    expect(w.submitProposal).toHaveBeenCalledOnce();
    expect((r.content[0] as { text: string }).text).toMatch(/Proposal ID: prop-above-cap/);
  });

  it('server first: the Authority Server refuses (its eligible approvers changed): ITS sentence reaches the AI, nothing is filed, nothing runs', async () => {
    above.value = { ok: true, aboveCap: true, approvers: ['did:key:zGone'] };
    const w = world();
    const msg = 'Nobody who is still in the team can approve this. The team admin adds an approver in the team\'s settings.';
    w.postReceipt.mockRejectedValueOnce(new SPReceiptError(msg, 403, { errors: [{ code: 'APPROVAL_IMPOSSIBLE', message: msg }] }));
    const r = await createGatedToolHandler(TOOL, w.im, w.state)({});
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toContain(msg);
    expect(w.submitProposal).not.toHaveBeenCalled();
    expect(w.callTool).not.toHaveBeenCalled();
  });

  it('server first: the Authority Server answers APPROVAL_REQUIRED with its eligible approvers: they are what the proposal names, not the gateway\'s reading', async () => {
    above.value = { ok: true, aboveCap: true, approvers: ['did:key:zFromMandate'] };
    const w = world();
    w.postReceipt.mockRejectedValueOnce(new SPReceiptError('above', 409, { errors: [{ code: 'APPROVAL_REQUIRED', message: 'above', approvers: ['did:key:zFromAs1', 'did:key:zFromAs2'] }] }));
    const r = await createGatedToolHandler(TOOL, w.im, w.state)({});
    const sent = w.submitProposal.mock.calls[0][0] as { pendingApprovers: string[] };
    expect(sent.pendingApprovers).toEqual(['did:key:zFromAs1', 'did:key:zFromAs2']);
    expect((r.content[0] as { text: string }).text).toContain('Approval required from 2 reviewer(s)');
    expect(w.callTool).not.toHaveBeenCalled();
  });

  it('the owner is not counted as a reviewer when the signed list names them by DID (a team); the filed set stays the signed one', async () => {
    above.value = { ok: true, aboveCap: true, approvers: ['did:key:zOwner', 'did:key:zColleague'] };
    const w = world();
    // the mandate is the owner's: its signed owner DID is the one in the list
    const blob = Buffer.from(JSON.stringify({ payload: { mandate_id: 'm1', version: '0.8', mandate_owners: [{ did: 'did:key:zOwner' }], above_cap_approvers: ['did:key:zOwner', 'did:key:zColleague'] }, signature: 's' })).toString('base64url');
    const authWith = { ...AUTH, mandateId: 'm1', attestations: [{ blob }] } as unknown as EnrichedAuthorization & CachedAuthorization;
    (w.state as unknown as { getEnrichedAuthorizations: () => unknown[] }).getEnrichedAuthorizations = () => [authWith];
    const r = await createGatedToolHandler(TOOL, w.im, w.state)({});
    const sent = w.submitProposal.mock.calls[0][0] as { pendingApprovers: string[] };
    expect(sent.pendingApprovers).toEqual(['did:key:zOwner', 'did:key:zColleague']);
    expect((r.content[0] as { text: string }).text).toContain('Approval required from 1 reviewer(s)');
  });

  it('nobody left to count: never "0 reviewer(s)", the person is told', async () => {
    above.value = { ok: true, aboveCap: true, approvers: ['did:key:zOwner'] };
    const w = world();
    const blob = Buffer.from(JSON.stringify({ payload: { mandate_id: 'm1', version: '0.8', mandate_owners: [{ did: 'did:key:zOwner' }], above_cap_approvers: ['did:key:zOwner'] }, signature: 's' })).toString('base64url');
    const authWith = { ...AUTH, mandateId: 'm1', attestations: [{ blob }] } as unknown as EnrichedAuthorization & CachedAuthorization;
    (w.state as unknown as { getEnrichedAuthorizations: () => unknown[] }).getEnrichedAuthorizations = () => [authWith];
    const r = await createGatedToolHandler(TOOL, w.im, w.state)({});
    const text = (r.content[0] as { text: string }).text;
    expect(text).not.toMatch(/0 reviewer/);
    expect(text).toContain("This action needs a colleague's approval, but nobody who may approve it is on the team's member list any more. Proposal ID: prop-above-cap. Tell the person; they decide who approves it now.");
    expect(r.isError).toBe(true);
  });

  it('a refusal of the check (the mandate cannot be found, a lasting grant refusal) stops the call: no ticket, no tool', async () => {
    above.value = { ok: false, code: 'mandate_unavailable', text: 'x' };
    const w = world();
    const r = await createGatedToolHandler(TOOL, w.im, w.state)({});
    expect(r.isError).toBe(true);
    expect(w.postReceipt).not.toHaveBeenCalled();
    expect(w.callTool).not.toHaveBeenCalled();
  });

  it('one grant gate for all direct calls of a process', async () => {
    above.value = { ok: true, aboveCap: false };
    const { directCallAboveCap } = await import('../src/lib/device-decisions');
    const mock = vi.mocked(directCallAboveCap);
    mock.mockClear();
    const w = world();
    await createGatedToolHandler(TOOL, w.im, w.state)({});
    await createGatedToolHandler(TOOL, w.im, w.state)({});
    expect(mock.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mock.mock.calls[0][0].grantGate).toBe(mock.mock.calls[1][0].grantGate);
  });

  it('within the cap it runs on its ticket as before', async () => {
    above.value = { ok: true, aboveCap: false } as never;
    const w = world();
    const r = await createGatedToolHandler(TOOL, w.im, w.state)({});
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    expect(w.postReceipt).toHaveBeenCalledOnce();
    expect(w.callTool).toHaveBeenCalledOnce();
    expect(w.submitProposal).not.toHaveBeenCalled();
  });
});

describe('readSignedCaps: which readings the Authority Server shares', () => {
  const profile = { boundsSchema: { fields: { amount_max: { boundType: { kind: 'per_transaction', of: 'amount' } }, send_daily_max: { boundType: { kind: 'cumulative_count' } } } } } as never;
  const facts = (caps: Record<string, number>) => ({ aboveCapCaps: caps, deciders: ['did:key:zB'] });
  const as = { bounds: { amount_max: 100 }, actionType: 'charge' };
  it('a per-transaction cap, readable: shared only where the Authority Server reads it the same way', () => {
    expect(readSignedCaps(facts({ amount_max: 10 }), { amount: 20 }, profile, as)).toEqual({ above: true, asCanSee: true });
  });
  it('M3: readings the Authority Server may make differently are NOT shared (so no ticket is asked for and none is counted)', () => {
    // no value on the call: hap-core says above the cap for any version, the Authority Server only for v0.8
    expect(readSignedCaps(facts({ amount_max: 10 }), {}, profile, as)).toEqual({ above: true, asCanSee: false });
    // a value that is not a number
    expect(readSignedCaps(facts({ amount_max: 10 }), { amount: '20' }, profile, as)).toEqual({ above: true, asCanSee: false });
    // the mandate sets no bound of that name: the Authority Server skips the cap
    expect(readSignedCaps(facts({ amount_max: 10 }), { amount: 20 }, profile, { bounds: { other: 1 }, actionType: 'charge' })).toEqual({ above: true, asCanSee: false });
    // the mandate's bound of that name is null or not a number: the Authority Server skips the cap
    expect(readSignedCaps(facts({ amount_max: 10 }), { amount: 20 }, profile, { bounds: { amount_max: null }, actionType: 'charge' })).toEqual({ above: true, asCanSee: false });
    expect(readSignedCaps(facts({ amount_max: 10 }), { amount: 20 }, profile, { bounds: { amount_max: '100' }, actionType: 'charge' })).toEqual({ above: true, asCanSee: false });
    // a bound that does not govern this action type
    const scoped = { boundsSchema: { fields: { amount_max: { appliesTo: ['refund'], boundType: { kind: 'per_transaction', of: 'amount' } } } } } as never;
    expect(readSignedCaps(facts({ amount_max: 10 }), { amount: 20 }, scoped, as)).toEqual({ above: true, asCanSee: false });
    // nothing known about the Authority Server's reading
    expect(readSignedCaps(facts({ amount_max: 10 }), { amount: 20 }, profile)).toEqual({ above: true, asCanSee: false });
  });
  it('a cumulative cap, an unknown cap or no profile: above the cap by this gateway\'s stricter reading, not shared', () => {
    expect(readSignedCaps(facts({ send_daily_max: 5 }), { amount: 1 }, profile)).toEqual({ above: true, asCanSee: false });
    expect(readSignedCaps(facts({ nope: 5 }), { amount: 1 }, profile)).toEqual({ above: true, asCanSee: false });
    expect(readSignedCaps(facts({ amount_max: 10 }), { amount: 1 }, undefined, as)).toEqual({ above: true, asCanSee: false });
  });
  it('no signed caps: not above, nothing to share', () => {
    expect(readSignedCaps({ aboveCapCaps: undefined, deciders: [] }, {}, profile)).toEqual({ above: false, asCanSee: true });
  });
});
