/**
 * An above-cap call never runs on a ticket alone (device keys on). The Authority Server is made LAX here: it would issue a ticket for
 * anything. The gateway decides from the owner's signed caps (directCallAboveCap) before it asks for one, and sends the call to approval.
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
  it('goes to approval: no ticket is asked for, the tool does not run', async () => {
    above.value = { ok: true, aboveCap: true, approvers: ['did:key:zColleague'] };
    const w = world();
    const r = await createGatedToolHandler(TOOL, w.im, w.state)({});
    expect(w.postReceipt).not.toHaveBeenCalled();
    expect(w.callTool).not.toHaveBeenCalled();
    expect(w.submitProposal).toHaveBeenCalledOnce();
    // the proposal names exactly the signed approvers (DIDs), and no DID is passed off as an account id
    const sent = w.submitProposal.mock.calls[0][0] as { pendingApprovers: string[]; recipientUserIds: string[] };
    expect(sent.pendingApprovers).toEqual(['did:key:zColleague']);
    expect(sent.recipientUserIds.some(x => x.startsWith('did:'))).toBe(false);
    expect((r.content[0] as { text: string }).text).toMatch(/Approval required|Proposal ID: prop-above-cap/);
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
