import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerProfile, clearProfiles } from '@hap/core';
import { listAuthorizationsHandler } from '../src/tools/authorizations';
import { AGENT_RULES, NO_IMPERSONATION_RULE } from '../src/lib/agent-rules';
import { checkPendingHandler } from '../src/tools/pending';
import { createGatedToolHandler, buildProxiedToolDescription } from '../src/lib/tool-proxy';
import { SPReceiptError } from '../src/lib/sp-client';
import type { AttestationCache, CachedAuthorization } from '../src/lib/attestation-cache';
import type { SharedState, EnrichedAuthorization } from '../src/lib/shared-state';
import type { IntegrationManager, DiscoveredTool } from '../src/lib/integration-manager';
import { testReceiptKeypair, makeSignedReceipt, echoTicketRequest } from './helpers/real-receipt';

// ─── Mock factories ──────────────────────────────────────────────────────────

function mockExecutionLog() {
  return {
    record: vi.fn(),
    sumByWindow: vi.fn().mockReturnValue(0),
    getAll: () => [],
    size: 0,
  };
}

function mockState(authorizations: CachedAuthorization[] = []): SharedState {
  const enriched: EnrichedAuthorization[] = authorizations.map(a => ({
    ...a,
    gateContent: null,
  }));

  return {
    getEnrichedAuthorizations: () => enriched,
    // Signed in. Without this the handlers short-circuit to the locked notice,
    // which is correct behaviour but not what these cases are exercising —
    // see locked-notice.test.ts for that path.
    spClient: { isUnlocked: () => true },
    executionLog: mockExecutionLog(),
    cache: {
      getAllAuthorizations: () => authorizations,
      getAuthorization: (path: string) => authorizations.find(a => a.path === path) ?? null,
      getPublicKey: async () => 'mock-pubkey',
      getPendingAttestations: async () => [],
      syncAuthorization: async () => null,
      cacheAuthorization: () => {},
    },
  } as unknown as SharedState;
}

function mockCache(authorizations: CachedAuthorization[] = []): AttestationCache {
  return {
    getAllAuthorizations: () => authorizations,
    getAuthorization: (path: string) => authorizations.find(a => a.path === path) ?? null,
    getPublicKey: async () => 'mock-pubkey',
    getPendingAttestations: async () => [],
    syncAuthorization: async () => null,
    cacheAuthorization: () => {},
  } as unknown as AttestationCache;
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('list-authorizations', () => {
  it('returns empty message when no authorizations', async () => {
    const handler = listAuthorizationsHandler(mockState());
    const result = await handler();
    expect(result.content[0].text).toContain('No active authorizations');
  });

  it('lists active authorizations with bounds and TTL', async () => {
    const now = Math.floor(Date.now() / 1000);
    const handler = listAuthorizationsHandler(mockState([
      {
        authorizationId: 'authz_00000000-0000-4000-8000-0000000000ab',
        profileId: 'charge@0.3',
        path: 'charge-routine',
        frame: {
          profile: 'charge@0.3',
          path: 'charge-routine',
          amount_max: 80,
          currency: 'EUR',
          action_type: 'charge',
        },
        attestations: [{ domain: 'finance', blob: 'blob', expiresAt: now + 2700 }],
        requiredDomains: ['finance'],
        attestedDomains: ['finance'],
        complete: true,
      },
    ]));

    const result = await handler();
    const text = result.content[0].text;
    expect(text).toContain('Active authorizations');
    expect(text).toContain('charge-routine');
    expect(text).toContain('amount_max: 80');
    expect(text).toContain('currency: EUR');
    // The rules lead the short answer, golden rule first (a chat's start message may be cut or old).
    expect(text.startsWith(`=== RULES ===\n- ${NO_IMPERSONATION_RULE}\n`)).toBe(true);
    // Only the short answer: an area's answer stays about that area.
    expect((await handler({ domain: 'charge' })).content[0].text).not.toContain('=== RULES ===');
  });

  it('leads with the rules also when no mandate exists yet', async () => {
    const text = (await listAuthorizationsHandler(mockState())()).content[0].text;
    expect(text.startsWith(`=== RULES ===\n- ${NO_IMPERSONATION_RULE}\n`)).toBe(true);
    for (const r of AGENT_RULES) expect(text).toContain(r);
  });

  it('lists pending authorizations with missing domains', async () => {
    const now = Math.floor(Date.now() / 1000);
    const handler = listAuthorizationsHandler(mockState([
      {
        authorizationId: 'authz_00000000-0000-4000-8000-0000000000ab',
        profileId: 'charge@0.3',
        path: 'charge-reviewed',
        frame: {
          profile: 'charge@0.3',
          path: 'charge-reviewed',
          amount_max: 5000,
          currency: 'EUR',
          action_type: 'charge',
        },
        attestations: [{ domain: 'finance', blob: 'blob', expiresAt: now + 3600 }],
        requiredDomains: ['finance', 'compliance'],
        attestedDomains: ['finance'],
        complete: false,
      },
    ]));

    const result = await handler();
    const text = result.content[0].text;
    expect(text).toContain('Pending');
    expect(text).toContain('compliance');
  });

  it('returns domain-scoped detail when domain param is provided', async () => {
    const now = Math.floor(Date.now() / 1000);
    const handler = listAuthorizationsHandler(mockState([
      {
        authorizationId: 'authz_00000000-0000-4000-8000-0000000000ab',
        profileId: 'charge@0.3',
        path: 'charge-routine',
        frame: {
          profile: 'charge@0.3',
          path: 'charge-routine',
          amount_max: 100,
          currency: 'USD',
          action_type: 'charge',
          amount_daily_max: 500,
          amount_monthly_max: 5000,
          transaction_count_daily_max: 20,
        },
        attestations: [{ domain: 'finance', blob: 'blob', expiresAt: now + 2700 }],
        requiredDomains: ['finance'],
        attestedDomains: ['finance'],
        complete: true,
      },
    ]));

    const result = await handler({ domain: 'charge' });
    const text = result.content[0].text;
    expect(text).toContain('[charge-routine]');
    expect(text).toContain('charge@0.3');
    expect(text).toContain('Bounds:');
    expect(text).toContain('amount_max: 100');
  });

  it('returns error for unknown domain', async () => {
    const now = Math.floor(Date.now() / 1000);
    const handler = listAuthorizationsHandler(mockState([
      {
        authorizationId: 'authz_00000000-0000-4000-8000-0000000000ab',
        profileId: 'charge@0.3',
        path: 'charge-routine',
        frame: { profile: 'charge@0.3', path: 'charge-routine', amount_max: 100, currency: 'USD', action_type: 'charge' },
        attestations: [{ domain: 'finance', blob: 'blob', expiresAt: now + 3600 }],
        requiredDomains: ['finance'],
        attestedDomains: ['finance'],
        complete: true,
      },
    ]));

    const result = await handler({ domain: 'ship' });
    const text = result.content[0].text;
    expect(text).toContain('No authorizations found for domain "ship"');
    expect(text).toContain('charge');
  });

  it('compact overview includes call-to-action for domain details', async () => {
    const now = Math.floor(Date.now() / 1000);
    const handler = listAuthorizationsHandler(mockState([
      {
        authorizationId: 'authz_00000000-0000-4000-8000-0000000000ab',
        profileId: 'charge@0.3',
        path: 'charge-routine',
        frame: { profile: 'charge@0.3', path: 'charge-routine', amount_max: 100, currency: 'USD', action_type: 'charge' },
        attestations: [{ domain: 'finance', blob: 'blob', expiresAt: now + 3600 }],
        requiredDomains: ['finance'],
        attestedDomains: ['finance'],
        complete: true,
      },
    ]));

    const result = await handler();
    const text = result.content[0].text;
    expect(text).toContain('list-authorizations(domain: "charge")');
  });
});

describe('check-pending-mandates', () => {
  it('returns empty message when no pending', async () => {
    const handler = checkPendingHandler(mockCache());
    const result = await handler({ domain: 'compliance' });
    expect(result.content[0].text).toContain('No pending mandates');
  });
});

// ─── Tool proxy receipt integration tests ─────────────────────────────────

function mockGatedState(opts: {
  postReceipt?: () => Promise<unknown>;
  verifyResult?: { approved: boolean; errors?: Array<{ code: string; message: string; field?: string }> };
} = {}): SharedState {
  const now = Math.floor(Date.now() / 1000);
  const auth: CachedAuthorization = {
    authorizationId: 'authz_00000000-0000-4000-8000-0000000000ab',
    profileId: 'github.com/humanagencyprotocol/hap-profiles/charge@0.3',
    path: 'charge-routine',
    frame: { profile: 'github.com/humanagencyprotocol/hap-profiles/charge@0.3', path: 'charge-routine', amount_max: 100, currency: 'EUR', action_type: 'charge' },
    attestations: [{ domain: 'finance', blob: 'blob', expiresAt: now + 3600 }],
    requiredDomains: ['finance'],
    attestedDomains: ['finance'],
    complete: true,
  };

  const enriched: EnrichedAuthorization[] = [{ ...auth, gateContent: null }];

  // A REAL Ed25519 keypair — ticket-verify.ts now checks every receipt's
  // signature against the pinned key (state.cache.getPublicKey()) before
  // trusting it for anything, so a mock receipt needs a real signature to
  // exercise the same path a real gateway run does.
  const kp = testReceiptKeypair();
  // Echoes back whatever `action`/`executionContext` the caller sent, signed
  // — a well-behaved AS does the same (the receipt is bound to the request).
  // This exercises the real verification logic without hardcoding the exact
  // executionContext shape tool-proxy.ts's execution-mapping produces.
  const defaultPostReceipt = vi.fn().mockImplementation(async (req: {
    action: string;
    executionContext?: Record<string, unknown>;
    authorizationId?: string;
    profileId?: string;
    idempotencyKey?: string;
  }) => ({
    receipt: makeSignedReceipt(kp, {
      id: 'r1',
      action: req.action,
      ...echoTicketRequest(req),
      executionContext: req.executionContext ?? {},
      authorizationId: req.authorizationId,
      profileId: req.profileId,
      // G4: a well-behaved (upgraded) AS echoes the idempotency key back
      // into the signed receipt whenever the request carried one.
      idempotencyKey: req.idempotencyKey,
    }),
  }));

  return {
    getEnrichedAuthorizations: () => enriched,
    spClient: {
      postReceipt: opts.postReceipt ?? defaultPostReceipt,
      isUnlocked: () => true,
    },
    cache: { getPublicKey: async () => kp.publicKeyHex, getTrustedIssuer: async () => kp.issuer },
    proposalSubmissions: { record: vi.fn(), get: () => undefined },
    gatekeeper: {
      verifyExecution: vi.fn().mockResolvedValue({
        result: opts.verifyResult ?? { approved: true, errors: [] },
        authorization: auth,
      }),
    },
    executionLog: {
      record: vi.fn(),
    },
    archiveReceipt: vi.fn().mockResolvedValue(undefined),
    executionJournal: { begin: () => ({ ok: true }), complete: () => {} },
  } as unknown as SharedState;
}

function mockTool(profile: string): DiscoveredTool {
  return {
    originalName: 'stripe_charge',
    namespacedName: 'stripe__stripe_charge',
    integrationId: 'stripe',
    description: 'Charge a card',
    inputSchema: {},
    gating: {
      profile,
      executionMapping: { amount: 'amount', currency: 'currency' },
      staticExecution: { action_type: 'charge' },
    },
  };
}

/**
 * @param readAgeDays local per-integration read window. Defaults to null — "no
 *   local setting" — so these tests keep exercising the signed grant bound
 *   fallback, which is what they were written to cover.
 */
function mockIntegrationManager(readAgeDays: number | null = null): IntegrationManager {
  return {
    callTool: vi.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'Payment processed' }],
    }),
    getReadAgeDays: vi.fn().mockReturnValue(readAgeDays),
    // DL1: computeSubmissionPreviewHash (tool-proxy.ts's proposal-submission
    // paths) now asks isBuiltin before reading a manifest — none of these
    // mock tools is one.
    isBuiltin: () => false,
  } as unknown as IntegrationManager;
}

describe('createGatedToolHandler — SP receipt integration', () => {
  it('proxies tool call when SP returns receipt', async () => {
    const kp = testReceiptKeypair();
    const postReceipt = vi.fn().mockImplementation(async (req: {
      action: string;
      executionContext?: Record<string, unknown>;
      authorizationId?: string;
      profileId?: string;
      idempotencyKey?: string;
    }) => ({
      receipt: makeSignedReceipt(kp, {
        id: 'r1',
        action: req.action,
        ...echoTicketRequest(req),
        executionContext: req.executionContext ?? {},
        authorizationId: req.authorizationId,
        profileId: req.profileId,
        idempotencyKey: req.idempotencyKey,
      }),
    }));
    const state = { ...mockGatedState({ postReceipt }), cache: { getPublicKey: async () => kp.publicKeyHex, getTrustedIssuer: async () => kp.issuer } } as unknown as SharedState;
    const im = mockIntegrationManager();
    const handler = createGatedToolHandler(mockTool('charge'), im, state);

    const result = await handler({ amount: 50, currency: 'EUR' });

    expect(postReceipt).toHaveBeenCalledOnce();
    expect(postReceipt).toHaveBeenCalledWith(expect.objectContaining({
      // The receipt references the grant by its per-ceremony id; boundsHash
      // rides along as an optional cross-check.
      authorizationId: 'authz_00000000-0000-4000-8000-0000000000ab',
      profileId: 'github.com/humanagencyprotocol/hap-profiles/charge@0.3',
      // `action` is the namespaced tool name (the SP uses it for the review-mode
      // PROPOSAL_MISMATCH equality check), not the short profile name.
      action: 'stripe__stripe_charge',
    }));
    // M3: every gated tool call must carry a stable idempotency key so the SP
    // can dedup a retried receipt instead of double-counting. This is the
    // production wiring at tool-proxy.ts — assert it actually happens.
    const receiptArg = postReceipt.mock.calls[0][0] as { idempotencyKey?: unknown };
    expect(typeof receiptArg.idempotencyKey).toBe('string');
    expect((receiptArg.idempotencyKey as string).length).toBeGreaterThan(0);
    expect((im.callTool as ReturnType<typeof vi.fn>)).toHaveBeenCalledOnce();
    expect(result.content[0].text).toBe('Payment processed');
  });

  // V8: the local evidence archive is write-ahead and fail-closed — a
  // ticket already issued by the AS but that this gateway could not record
  // locally MUST NOT be acted on (receipt-archive.ts's ArchiveWriteError;
  // shared-state.ts#archiveReceipt; tool-proxy.ts's catch block).
  it('blocks tool call when the local receipt archive write fails', async () => {
    const kp = testReceiptKeypair();
    const postReceipt = vi.fn().mockImplementation(async (req: {
      action: string;
      executionContext?: Record<string, unknown>;
      authorizationId?: string;
      profileId?: string;
      idempotencyKey?: string;
    }) => ({
      receipt: makeSignedReceipt(kp, {
        id: 'r1',
        action: req.action,
        ...echoTicketRequest(req),
        executionContext: req.executionContext ?? {},
        authorizationId: req.authorizationId,
        profileId: req.profileId,
        idempotencyKey: req.idempotencyKey,
      }),
    }));
    const { ArchiveWriteError } = await import('../src/lib/receipt-archive');
    const state = {
      ...mockGatedState({ postReceipt }),
      cache: { getPublicKey: async () => kp.publicKeyHex, getTrustedIssuer: async () => kp.issuer },
      archiveReceipt: vi.fn().mockRejectedValue(new ArchiveWriteError('disk full (simulated)')),
    } as unknown as SharedState;
    const im = mockIntegrationManager();
    const handler = createGatedToolHandler(mockTool('charge'), im, state);

    const result = await handler({ amount: 50, currency: 'EUR' });

    // The AS already issued a ticket (postReceipt succeeded) — but since it
    // could not be archived locally, the downstream tool MUST NOT run.
    expect(postReceipt).toHaveBeenCalledOnce();
    expect((im.callTool as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('could not be archived locally');
    expect(result.content[0].text).toContain('disk full (simulated)');
    // The ticket was issued, so it stays counted; the AI is told a new try counts again.
    expect(result.content[0].text).toContain("The action was not executed. The ticket was issued and stays counted against the mandate's limits. Trying again is a new action and counts again.");
  });

  it('blocks tool call when SP rejects with 403', async () => {
    const postReceipt = vi.fn().mockRejectedValue(
      new SPReceiptError('Daily limit exceeded', 403, { error: 'Daily limit exceeded' }),
    );
    const state = mockGatedState({ postReceipt });
    const im = mockIntegrationManager();
    const handler = createGatedToolHandler(mockTool('charge'), im, state);

    const result = await handler({ amount: 50, currency: 'EUR' });

    expect(postReceipt).toHaveBeenCalledOnce();
    expect((im.callTool as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Blocked by SP');
    expect(result.content[0].text).toContain('Daily limit exceeded');
  });

  it('blocks tool call when SP is unreachable (fail closed)', async () => {
    const postReceipt = vi.fn().mockRejectedValue(new Error('fetch failed'));
    const state = mockGatedState({ postReceipt });
    const im = mockIntegrationManager();
    const handler = createGatedToolHandler(mockTool('charge'), im, state);

    const result = await handler({ amount: 50, currency: 'EUR' });

    expect(postReceipt).toHaveBeenCalledOnce();
    expect((im.callTool as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('The Authority Server cannot be reached — tool call blocked.');
    expect(result.content[0].text).toContain('fetch failed');
    // A lost response may still have been counted (the AS never gives a count back): the AI is told so.
    expect(result.content[0].text).toContain("Nothing ran. The Authority Server may still have counted this request against the mandate's limits. A new try counts again.");
  });

  it('A1: blocks a write whose manifest declares no action_type (fail closed, no receipt request)', async () => {
    const postReceipt = vi.fn();
    const state = mockGatedState({ postReceipt });
    const im = mockIntegrationManager();
    const tool = mockTool('charge');
    tool.gating!.staticExecution = {}; // manifest bug: write tool without action_type
    const handler = createGatedToolHandler(tool, im, state);

    const result = await handler({ amount: 50, currency: 'EUR' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('no action_type');
    expect(postReceipt).not.toHaveBeenCalled();
    expect((im.callTool as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it('A1: blocks a write whose action_type is not in the profile actionTypes registry', async () => {
    // Profile declares a registry that does NOT contain the manifest's
    // action_type ('charge') — the Gatekeeper must refuse locally before
    // any receipt round-trip (an unregistered actionType would land in a
    // cumulative bucket no bound governs).
    registerProfile('charge-registry-test', {
      id: 'charge-registry-test',
      boundsSchema: { actionTypes: ['refund'], fields: {}, keyOrder: [] },
    } as unknown as Parameters<typeof registerProfile>[1]);
    try {
      const postReceipt = vi.fn();
      const state = mockGatedState({ postReceipt });
      const im = mockIntegrationManager();
      const handler = createGatedToolHandler(mockTool('charge-registry-test'), im, state);

      const result = await handler({ amount: 50, currency: 'EUR' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('actionTypes registry');
      expect(postReceipt).not.toHaveBeenCalled();
      expect((im.callTool as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    } finally {
      clearProfiles();
    }
  });

  it('P8.2: submits proposal with creator+approvers when SP returns 409 approval_required', async () => {
    const approvers = ['bob', 'carol'];
    const postReceipt = vi.fn().mockRejectedValue(
      // The REAL Authority Server envelope (error-envelope.ts):
      // { approved: false, errors: [{ code, …, approvers }] }.
      new SPReceiptError('Approval required', 409, {
        approved: false,
        errors: [{
          code: 'APPROVAL_REQUIRED',
          approvers,
          authorizationId: 'authz_00000000-0000-4000-8000-0000000000ab',
          field: 'amount_daily_max',
          cap: 1000,
        }],
      }),
    );
    const submitProposal = vi.fn().mockResolvedValue({
      proposal: { id: 'prop-123', status: 'pending' },
    });
    const getAuthorizationSummary = vi.fn().mockResolvedValue({
      authorization_id: 'authz_00000000-0000-4000-8000-0000000000ab',
      profile_id: 'github.com/humanagencyprotocol/hap-profiles/charge@0.3',
      above_cap: true,
      approvers_frozen: ['bob', 'carol'],
      created_by: 'alice',
    });

    const state = {
      ...mockGatedState({ postReceipt }),
      spClient: {
        postReceipt,
        submitProposal,
        getAuthorizationSummary,
        // Overriding spClient wholesale drops mockGatedState's isUnlocked, so
        // the handler would short-circuit to the locked notice.
        isUnlocked: () => true,
      },
    } as unknown as import('../src/lib/shared-state').SharedState;

    const im = mockIntegrationManager();
    const handler = createGatedToolHandler(mockTool('charge'), im, state);

    const result = await handler({ amount: 50, currency: 'EUR' });

    expect(postReceipt).toHaveBeenCalledOnce();
    expect(submitProposal).toHaveBeenCalledOnce();
    // pendingApprovers must include creator (alice) + approvers from 409 body
    const submitCall = (submitProposal as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(submitCall.pendingApprovers).toContain('alice');
    expect(submitCall.pendingApprovers).toContain('bob');
    expect(submitCall.pendingApprovers).toContain('carol');
    // Tool must NOT have been called
    expect((im.callTool as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    // Response should mention approval required
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('Approval required');
    expect(result.content[0].text).toContain('prop-123');
  });

  it('TR5 (real-gateway e2e, 2026-10-15): in a CONFIRMED team workspace, the creator is excluded ' +
    'from pendingApprovers even when the team\'s own roster includes them, but stays a content ' +
    'recipient and is recorded as the proposal\'s createdBy', async () => {
    const approvers = ['tom', 'lisa', 'maria']; // the team's own roster — includes the proposer
    const postReceipt = vi.fn().mockRejectedValue(
      new SPReceiptError('Approval required', 409, {
        error: 'approval_required',
        approvers,
        authorizationId: 'authz_00000000-0000-4000-8000-0000000000ab',
        field: 'send_daily_max',
        cap: 50,
      }),
    );
    const submitProposal = vi.fn().mockResolvedValue({
      proposal: { id: 'prop-team-1', status: 'pending' },
    });
    const getAuthorizationSummary = vi.fn().mockResolvedValue({
      authorization_id: 'authz_00000000-0000-4000-8000-0000000000ab',
      profile_id: 'github.com/humanagencyprotocol/hap-profiles/charge@0.3',
      above_cap: true,
      group_id: 'team-x',
      created_by: 'tom',
    });

    const base = mockGatedState({ postReceipt });
    const state = {
      ...base,
      // The authorization itself belongs to the team group.
      getEnrichedAuthorizations: () => base.getEnrichedAuthorizations().map(a => ({ ...a, groupId: 'team-x' })),
      // CONFIRMED team workspace — the only condition under which the
      // exclusion applies (an unknown/undefined status must keep Decision
      // #4's long-standing "creator included" behaviour unchanged).
      cache: { ...base.cache, isTeamGroup: () => true },
      spClient: { postReceipt, submitProposal, getAuthorizationSummary, isUnlocked: () => true },
    } as unknown as import('../src/lib/shared-state').SharedState;

    await createGatedToolHandler(mockTool('charge'), mockIntegrationManager(), state)({ amount: 50, currency: 'EUR' });

    const submitCall = (submitProposal as ReturnType<typeof vi.fn>).mock.calls[0][0];
    // Never an approver, even though the team's own roster lists him.
    expect(submitCall.pendingApprovers).not.toContain('tom');
    expect(submitCall.pendingApprovers).toEqual(expect.arrayContaining(['lisa', 'maria']));
    // Still a content recipient (PE1 decision 3 — the mandate owner always
    // sees what their own authority is being asked to cover).
    expect(submitCall.recipientUserIds).toContain('tom');
    // Recorded on the proposal so the card's "you can't approve your own
    // action" check (proposal.createdBy === currentUserId) has real data.
    expect(submitCall.createdBy).toBe('tom');
  });

  it('TR5: an UNKNOWN team status (no isTeamGroup on state.cache at all) keeps Decision #4\'s ' +
    'behaviour — the creator is still included, never silently dropped on an uncertain read', async () => {
    const postReceipt = vi.fn().mockRejectedValue(
      new SPReceiptError('Approval required', 409, {
        error: 'approval_required',
        approvers: ['lisa'],
        authorizationId: 'authz_00000000-0000-4000-8000-0000000000ab',
        field: 'send_daily_max',
        cap: 50,
      }),
    );
    const submitProposal = vi.fn().mockResolvedValue({ proposal: { id: 'prop-unknown-1', status: 'pending' } });
    const getAuthorizationSummary = vi.fn().mockResolvedValue({
      authorization_id: 'authz_00000000-0000-4000-8000-0000000000ab',
      profile_id: 'github.com/humanagencyprotocol/hap-profiles/charge@0.3',
      above_cap: true,
      created_by: 'alice',
    });
    const state = {
      ...mockGatedState({ postReceipt }),
      // No `isTeamGroup` at all on this bare `cache` double — matches a
      // pre-TR7 test shape, or a cache instance that hasn't resolved the
      // account's Personal group id yet.
      spClient: { postReceipt, submitProposal, getAuthorizationSummary, isUnlocked: () => true },
    } as unknown as import('../src/lib/shared-state').SharedState;

    await createGatedToolHandler(mockTool('charge'), mockIntegrationManager(), state)({ amount: 50, currency: 'EUR' });

    const submitCall = (submitProposal as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(submitCall.pendingApprovers).toContain('alice');
  });

  it('PE1 G4: submits proposal content for the full approver set, and names who cannot read it', async () => {
    const approvers = ['bob', 'carol'];
    const postReceipt = vi.fn().mockRejectedValue(
      new SPReceiptError('Approval required', 409, {
        error: 'approval_required',
        approvers,
        authorizationId: 'authz_00000000-0000-4000-8000-0000000000ab',
        field: 'amount_daily_max',
        cap: 1000,
      }),
    );
    const submitProposal = vi.fn().mockResolvedValue({
      proposal: { id: 'prop-124', status: 'pending' },
      unreadableFor: ['carol'],
    });
    const getAuthorizationSummary = vi.fn().mockResolvedValue({
      authorization_id: 'authz_00000000-0000-4000-8000-0000000000ab',
      profile_id: 'github.com/humanagencyprotocol/hap-profiles/charge@0.3',
      above_cap: true,
      approvers_frozen: ['bob', 'carol'],
      created_by: 'alice',
    });

    const state = {
      ...mockGatedState({ postReceipt }),
      spClient: {
        postReceipt,
        submitProposal,
        getAuthorizationSummary,
        isUnlocked: () => true,
      },
    } as unknown as import('../src/lib/shared-state').SharedState;

    const im = mockIntegrationManager();
    const handler = createGatedToolHandler(mockTool('charge'), im, state);
    const result = await handler({ amount: 50, currency: 'EUR' });

    const submitCall = (submitProposal as ReturnType<typeof vi.fn>).mock.calls[0][0];
    // The recipient set is EXACTLY the approver set (creator included) — PE1
    // decision 3's "submitter + owner + pending approvers"; the submitter
    // itself is added by the control plane, not listed here.
    expect(submitCall.recipientUserIds).toEqual(submitCall.pendingApprovers);
    expect(submitCall.recipientUserIds).toContain('alice');
    expect(submitCall.recipientUserIds).toContain('bob');
    expect(submitCall.recipientUserIds).toContain('carol');

    // G4 — the submission is never blocked on a missing key; the reply names
    // who cannot read it instead of silently dropping them.
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toMatch(/cannot read this proposal's content yet/);
  });

  it('PE1 G4: the deferred-domain (review) path sends the owner + pending domains as recipients', async () => {
    const submitProposal = vi.fn().mockResolvedValue({
      proposal: { id: 'prop-review-1', status: 'pending' },
      unreadableFor: [],
    });
    const getAuthorizationSummary = vi.fn().mockResolvedValue({
      authorization_id: 'authz_00000000-0000-4000-8000-0000000000ab',
      profile_id: 'github.com/humanagencyprotocol/hap-profiles/charge@0.3',
      created_by: 'owner-alice',
    });
    const state = {
      ...mockGatedState(),
      spClient: {
        submitProposal,
        getAuthorizationSummary,
        isUnlocked: () => true,
      },
    } as unknown as import('../src/lib/shared-state').SharedState;

    const im = mockIntegrationManager();
    const tool = mockTool('charge');
    const authWithDeferred = {
      ...(state.getEnrichedAuthorizations()[0]),
      deferredCommitmentDomains: ['finance-domain-owner'],
      signedCommitmentMode: 'review',
    };
    state.getEnrichedAuthorizations = () => [authWithDeferred as never];

    const handler = createGatedToolHandler(tool, im, state);
    await handler({ amount: 50, currency: 'EUR' });

    const submitCall = (submitProposal as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(submitCall.recipientUserIds).toEqual(expect.arrayContaining(['owner-alice', 'finance-domain-owner']));
  });

  it('PE1 G4: a personal review proposal does not list the "owner" placeholder as a recipient', async () => {
    // Found live on the demo gateway (0.27.0): 'owner' is a domain, not a user
    // id — it has no key, so the AI was told "the person cannot read this".
    const submitProposal = vi.fn().mockResolvedValue({
      proposal: { id: 'prop-review-2', status: 'pending' },
      unreadableFor: [],
    });
    const getAuthorizationSummary = vi.fn().mockResolvedValue({
      authorization_id: 'authz_00000000-0000-4000-8000-0000000000ac',
      profile_id: 'github.com/humanagencyprotocol/hap-profiles/charge@0.3',
      created_by: 'owner-alice',
    });
    const state = {
      ...mockGatedState(),
      spClient: { submitProposal, getAuthorizationSummary, isUnlocked: () => true },
    } as unknown as import('../src/lib/shared-state').SharedState;
    const authPersonal = {
      ...(state.getEnrichedAuthorizations()[0]),
      deferredCommitmentDomains: ['owner'],
      signedCommitmentMode: 'review',
    };
    state.getEnrichedAuthorizations = () => [authPersonal as never];

    await createGatedToolHandler(mockTool('charge'), mockIntegrationManager(), state)({ amount: 50, currency: 'EUR' });

    const submitCall = (submitProposal as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(submitCall.recipientUserIds).not.toContain('owner');
    expect(submitCall.recipientUserIds).toContain('owner-alice');
    expect(submitCall.pendingDomains).toEqual(['owner']); // the domain itself is unchanged
  });

  it('P8.2: returns hard error when SP returns 422 (no approver path)', async () => {
    const postReceipt = vi.fn().mockRejectedValue(
      new SPReceiptError('cap_exceeded', 422, { error: 'cap_exceeded', field: 'amount_max', cap: 500 }),
    );
    const state = mockGatedState({ postReceipt });
    const im = mockIntegrationManager();
    const handler = createGatedToolHandler(mockTool('charge'), im, state);

    const result = await handler({ amount: 50, currency: 'EUR' });

    expect(postReceipt).toHaveBeenCalledOnce();
    expect((im.callTool as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('hard team ceiling');
  });
});

// ─── buildProxiedToolDescription — gating tags ──────────────────────────────

// ─── Execution mapping transforms ─────────────────────────────────────────

describe('createGatedToolHandler — mapping transforms', () => {
  function mockEmailTool(): DiscoveredTool {
    return {
      originalName: 'send_message',
      namespacedName: 'gmail__send_message',
      integrationId: 'gmail',
      description: 'Send an email',
      inputSchema: {},
      gating: {
        profile: 'email',
        executionMapping: {
          to: [
            { field: 'recipient_count', transform: 'length' },
            { field: 'allowed_recipients', transform: 'join' },
            { field: 'allowed_domains', transform: 'join_domains' },
          ],
        },
        // action_type is required on writes since A1 (fail-closed); these
        // cases exercise the mapping transforms, not the actionType policy.
        staticExecution: { action_type: 'send' },
      },
    };
  }

  it('length transform counts array items', async () => {
    const state = mockGatedState();
    const im = mockIntegrationManager();
    // Override the tool to use email mapping
    const tool = mockEmailTool();
    // Patch profile to match
    (state.getEnrichedAuthorizations()[0] as Record<string, unknown>).profileId = 'github.com/humanagencyprotocol/hap-profiles/email@0.4';
    const handler = createGatedToolHandler(tool, im, state);

    await handler({ to: ['alice@gmail.com', 'bob@acme.com'] });

    const verifyCall = (state.gatekeeper as { verifyExecution: ReturnType<typeof vi.fn> }).verifyExecution;
    const executionArg = verifyCall.mock.calls[0][1] as Record<string, unknown>;
    expect(executionArg.recipient_count).toBe(2);
  });

  it('join transform joins array to comma-separated string', async () => {
    const state = mockGatedState();
    const im = mockIntegrationManager();
    const tool = mockEmailTool();
    (state.getEnrichedAuthorizations()[0] as Record<string, unknown>).profileId = 'github.com/humanagencyprotocol/hap-profiles/email@0.4';
    const handler = createGatedToolHandler(tool, im, state);

    await handler({ to: ['alice@gmail.com', 'bob@acme.com'] });

    const verifyCall = (state.gatekeeper as { verifyExecution: ReturnType<typeof vi.fn> }).verifyExecution;
    const executionArg = verifyCall.mock.calls[0][1] as Record<string, unknown>;
    expect(executionArg.allowed_recipients).toBe('alice@gmail.com,bob@acme.com');
  });

  it('join_domains extracts domains, deduplicates, and sorts', async () => {
    const state = mockGatedState();
    const im = mockIntegrationManager();
    const tool = mockEmailTool();
    (state.getEnrichedAuthorizations()[0] as Record<string, unknown>).profileId = 'github.com/humanagencyprotocol/hap-profiles/email@0.4';
    const handler = createGatedToolHandler(tool, im, state);

    await handler({ to: ['alice@gmail.com', 'bob@acme.com', 'charlie@gmail.com'] });

    const verifyCall = (state.gatekeeper as { verifyExecution: ReturnType<typeof vi.fn> }).verifyExecution;
    const executionArg = verifyCall.mock.calls[0][1] as Record<string, unknown>;
    expect(executionArg.allowed_domains).toBe('acme.com,gmail.com');
  });

  it('handles single string arg (non-array) with transforms', async () => {
    const state = mockGatedState();
    const im = mockIntegrationManager();
    const tool = mockEmailTool();
    (state.getEnrichedAuthorizations()[0] as Record<string, unknown>).profileId = 'github.com/humanagencyprotocol/hap-profiles/email@0.4';
    const handler = createGatedToolHandler(tool, im, state);

    await handler({ to: 'alice@gmail.com' });

    const verifyCall = (state.gatekeeper as { verifyExecution: ReturnType<typeof vi.fn> }).verifyExecution;
    const executionArg = verifyCall.mock.calls[0][1] as Record<string, unknown>;
    expect(executionArg.recipient_count).toBe(1);
    expect(executionArg.allowed_recipients).toBe('alice@gmail.com');
    expect(executionArg.allowed_domains).toBe('gmail.com');
  });
});

describe('buildProxiedToolDescription', () => {
  it('returns [Suveren: no gating config] for tools with no gating', () => {
    const tool: DiscoveredTool = {
      originalName: 'list_products',
      namespacedName: 'stripe__list_products',
      integrationId: 'stripe',
      description: 'List all products',
      inputSchema: {},
      gating: null,
    };
    const state = mockState();
    const desc = buildProxiedToolDescription(tool);
    expect(desc).toBe('[Suveren: no gating config] List all products');
  });

  it('returns gating tag with action type and checked fields for gated tool with auth', () => {
    const now = Math.floor(Date.now() / 1000);
    const fullProfileId = 'github.com/humanagencyprotocol/hap-profiles/charge@0.3';
    const tool: DiscoveredTool = {
      originalName: 'create_payment_link',
      namespacedName: 'stripe__create_payment_link',
      integrationId: 'stripe',
      description: 'Create a payment link',
      inputSchema: {},
      gating: {
        profile: 'charge',
        executionMapping: { unit_amount: { field: 'amount', divisor: 100 }, currency: 'currency' },
        staticExecution: { action_type: 'charge' },
      },
    };
    const state = mockState([{
      authorizationId: 'authz_00000000-0000-4000-8000-0000000000ab',
      profileId: fullProfileId,
      path: 'charge-routine',
      frame: { profile: fullProfileId, path: 'charge-routine', amount_max: 100, currency: 'USD', action_type: 'charge' },
      attestations: [{ domain: 'finance', blob: 'blob', expiresAt: now + 3600 }],
      requiredDomains: ['finance'],
      attestedDomains: ['finance'],
      complete: true,
    }]);

    const desc = buildProxiedToolDescription(tool);
    expect(desc).toContain('[Suveren: charge');
    expect(desc).toContain('charge');
    expect(desc).toContain('amount, currency checked');
    expect(desc).toContain('Create a payment link');
  });

  it('the description is fixed — the same with or without a mandate, and says it needs one', () => {
    const tool: DiscoveredTool = {
      originalName: 'create_payment_link',
      namespacedName: 'stripe__create_payment_link',
      integrationId: 'stripe',
      description: 'Create a payment link',
      inputSchema: {},
      gating: {
        profile: 'charge',
        executionMapping: { unit_amount: { field: 'amount', divisor: 100 } },
        staticExecution: { action_type: 'charge' },
      },
    };
    // Clients that ignore tools/list_changed keep the first description they
    // saw, so it must not depend on mandate state at all.
    const desc = buildProxiedToolDescription(tool);
    expect(desc).toBe('[Suveren: charge — charge, amount checked; works only under a charge mandate, check list-authorizations] Create a payment link');
    expect(desc).not.toMatch(/no active authorization|no mandate yet/i);
  });
});

// ─── F9: an ungoverned read tool is denied at runtime ───────────────────────
describe('createGatedToolHandler — F9 ungoverned read is denied', () => {
  function mockReadTool(gating: Record<string, unknown>): DiscoveredTool {
    return {
      originalName: 'export_crm',
      namespacedName: 'crm__export_crm',
      integrationId: 'crm',
      description: 'Export the CRM',
      inputSchema: {},
      gating: { profile: 'customers', executionMapping: {}, category: 'read', ...gating },
    };
  }

  it('denies a read tool with no gate, no adapter, no exemption — before any downstream call', async () => {
    const state = mockGatedState();
    const im = mockIntegrationManager();
    const handler = createGatedToolHandler(mockReadTool({}), im, state);

    const result = await handler({});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('declares no read governance');
    // Fail closed BEFORE reaching the downstream integration.
    expect((im.callTool as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it('allows a read tool once it declares an explicit exemption', async () => {
    const state = mockGatedState();
    const im = mockIntegrationManager();
    // profile mismatch (customers vs the charge auth in mockGatedState) makes this
    // stop at the auth check, NOT the F9 gate — proving governance passed.
    const handler = createGatedToolHandler(
      mockReadTool({ readGovernance: 'none', readGovernanceReason: 'test' }),
      im,
      state,
    );

    const result = await handler({});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toContain('declares no read governance');
    expect(result.content[0].text).toContain('no mandate covers crm__');
  });
});

// ─── Fail-closed on an unset read-age window (F11) ──────────────────────────
describe('createGatedToolHandler — unset read-age window fails closed', () => {
  // Minimal email-like profile: read_max_age_days is a per_transaction bound
  // over the adapter's produced age field, and is OPTIONAL (a grant may omit it).
  beforeAll(() => {
    registerProfile('email-test', {
      id: 'email-test', name: 'Email Test', version: '0',
      boundsSchema: {
        keyOrder: ['read_max_age_days'],
        fields: { read_max_age_days: { type: 'number', boundType: { kind: 'per_transaction', of: 'read_age_days' } } },
      },
      contextSchema: { keyOrder: [], fields: {} },
    } as unknown as Parameters<typeof registerProfile>[1]);
  });
  afterAll(() => clearProfiles());

  function emailReadTool(): DiscoveredTool {
    return {
      originalName: 'list_messages',
      namespacedName: 'gmail__list_messages',
      integrationId: 'gmail',
      description: 'List messages',
      inputSchema: {},
      gating: {
        profile: 'email-test',
        executionMapping: {},
        category: 'read',
        read: {
          ageField: 'read_age_days', queryArg: 'q', ageConstraint: 'newer_than:{days}d',
          ageConflictPattern: 'older_than:(\\d+)d',
        },
      } as unknown as DiscoveredTool['gating'],
    };
  }

  function emailAuth(bounds: Record<string, string | number>): CachedAuthorization {
    const now = Math.floor(Date.now() / 1000);
    return {
      authorizationId: 'authz_00000000-0000-4000-8000-0000000000cd',
      profileId: 'email-test',
      path: 'email-test',
      frame: { profile: 'email-test', path: 'email-test', ...bounds },
      attestations: [{ domain: 'communications', blob: 'blob', expiresAt: now + 3600 }],
      requiredDomains: ['communications'],
      attestedDomains: ['communications'],
      complete: true,
    } as unknown as CachedAuthorization;
  }

  it('DENIES the read when no grant sets read_max_age_days (unbounded window)', async () => {
    const state = mockState([emailAuth({})]); // no read_max_age_days
    const record = vi.fn();
    (state as unknown as { denialLog: { record: typeof record } }).denialLog = { record };
    const im = mockIntegrationManager();
    const handler = createGatedToolHandler(emailReadTool(), im, state);

    const result = await handler({ q: 'invoices' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('no read-age window is set');
    // Fail closed BEFORE any downstream fetch.
    expect((im.callTool as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    // And the block is RECORDED for the human (denial log), with no content.
    expect(record).toHaveBeenCalledOnce();
    const rec = record.mock.calls[0][0] as { reason: string; tool: string; detail: string };
    expect(rec.reason).toBe('unset_age');
    expect(rec.tool).toBe('list_messages');
    expect(rec.detail).not.toContain('invoices'); // no agent query / content leaks in
  });

  it('REFUSES AUDIBLY when the agent asks for older data than the window allows', async () => {
    // Observed live: "from:x older_than:90d newer_than:120d" under a 90-day
    // window returned resultSizeEstimate 0, while the same query without dates
    // returned 13 messages. ANDing the ceiling on produces a contradiction, and
    // an empty set reads as "nothing exists" — so the agent reports there is no
    // such mail when it simply cannot see that far back. A confident false
    // answer is worse than a refusal.
    const state = mockState([emailAuth({ read_max_age_days: 90 })]);
    const record = vi.fn();
    (state as unknown as { denialLog: { record: typeof record } }).denialLog = { record };
    const im = mockIntegrationManager();
    const handler = createGatedToolHandler(emailReadTool(), im, state);

    const result = await handler({ q: 'from:x older_than:90d newer_than:120d' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('older than 90 days');
    expect(result.content[0].text).toContain('90 days');
    // Never runs the search: a contradictory query is what produced the
    // misleading empty result in the first place.
    expect((im.callTool as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledOnce();
    expect((record.mock.calls[0][0] as { reason: string }).reason).toBe('age_window');
  });

  it('still allows a request comfortably INSIDE the window', async () => {
    const state = mockState([emailAuth({ read_max_age_days: 90 })]);
    const im = mockIntegrationManager();
    const handler = createGatedToolHandler(emailReadTool(), im, state);

    await handler({ q: 'from:x older_than:10d' });

    // Not every older_than is a conflict — only one that reaches past the
    // ceiling. Over-refusing would make the window useless.
    expect((im.callTool as ReturnType<typeof vi.fn>)).toHaveBeenCalledOnce();
  });

  it('proceeds (and injects the age ceiling) when a grant sets read_max_age_days', async () => {
    const state = mockState([emailAuth({ read_max_age_days: 30 })]);
    const im = mockIntegrationManager();
    const handler = createGatedToolHandler(emailReadTool(), im, state);

    await handler({ q: 'invoices' });

    expect((im.callTool as ReturnType<typeof vi.fn>)).toHaveBeenCalledOnce();
    const sentArgs = (im.callTool as ReturnType<typeof vi.fn>).mock.calls[0][2] as { q: string };
    expect(sentArgs.q).toBe('(invoices) newer_than:30d');
  });
});

describe('createGatedToolHandler — time-range reads (ageFloorArg)', () => {
  // A provider whose read is a time RANGE, not a search string — a calendar's
  // timeMin, a chat history's oldest. Deliberately declares NO age bound in the
  // profile: read policy is local, so the window comes from the integration and
  // enforcement must not depend on a signed bound existing.
  beforeAll(() => {
    registerProfile('range-test', {
      id: 'range-test', name: 'Range Test', version: '0',
      boundsSchema: { keyOrder: [], fields: {} },
      contextSchema: { keyOrder: [], fields: {} },
    } as unknown as Parameters<typeof registerProfile>[1]);
  });
  afterAll(() => clearProfiles());

  function rangeTool(): DiscoveredTool {
    return {
      originalName: 'list_events',
      namespacedName: 'cal__list_events',
      integrationId: 'cal',
      description: 'List events',
      inputSchema: {},
      gating: {
        profile: 'range-test',
        executionMapping: {},
        category: 'read',
        read: { ageField: 'read_age_days', ageFloorArg: 'timeMin', ageFloorFormat: 'iso' },
      } as unknown as DiscoveredTool['gating'],
    };
  }

  function auth(): CachedAuthorization {
    const now = Math.floor(Date.now() / 1000);
    return {
      authorizationId: 'authz_00000000-0000-4000-8000-0000000000cf',
      profileId: 'range-test',
      path: 'range-test',
      frame: { profile: 'range-test', path: 'range-test' },
      attestations: [{ domain: 'owner', blob: 'blob', expiresAt: now + 3600 }],
      requiredDomains: ['owner'],
      attestedDomains: ['owner'],
      complete: true,
    } as unknown as CachedAuthorization;
  }

  const sentArgs = (im: IntegrationManager) =>
    (im.callTool as ReturnType<typeof vi.fn>).mock.calls[0][2] as Record<string, unknown>;

  it('injects a lower bound when the agent omitted one', async () => {
    // Without this an omitted timeMin means "all history" at the provider —
    // exactly the unbounded read the window exists to prevent.
    const im = mockIntegrationManager(30);
    const handler = createGatedToolHandler(rangeTool(), im, mockState([auth()]));

    await handler({ calendarId: 'primary' });

    const floor = Date.parse(sentArgs(im).timeMin as string);
    const expected = Date.now() - 30 * 86_400_000;
    expect(Math.abs(floor - expected)).toBeLessThan(5_000);
  });

  it('clamps a bound that reaches past the window', async () => {
    const im = mockIntegrationManager(7);
    const handler = createGatedToolHandler(rangeTool(), im, mockState([auth()]));

    await handler({ timeMin: '2015-01-01T00:00:00.000Z' });

    expect(Date.parse(sentArgs(im).timeMin as string)).toBeGreaterThan(Date.parse('2026-01-01T00:00:00.000Z'));
  });

  it('leaves a tighter bound the agent asked for', async () => {
    const tight = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const im = mockIntegrationManager(90);
    const handler = createGatedToolHandler(rangeTool(), im, mockState([auth()]));

    await handler({ timeMin: tight });

    expect(sentArgs(im).timeMin).toBe(tight);
  });

  describe('mail list_messages (shipped manifest)', () => {
    // The list view must be bounded like get_message is: the gateway sets
    // received_after from the manifest's read adapter, whatever the AI sent.
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'content', 'integrations', 'mail.json'), 'utf8'));
    const read = manifest.toolGating.overrides.list_messages.read;

    function mailListTool(): DiscoveredTool {
      const t = rangeTool();
      return { ...t, originalName: 'list_messages', namespacedName: 'mail__list_messages', integrationId: 'mail',
        gating: { ...t.gating, read } as unknown as DiscoveredTool['gating'] };
    }

    it('declares received_after as the age floor', () => {
      expect(read.ageFloorArg).toBe('received_after');
      expect(read.ageFloorFormat).toBe('iso');
    });

    it('sends received_after = now - window when the AI omitted it', async () => {
      const im = mockIntegrationManager(30);
      await createGatedToolHandler(mailListTool(), im, mockState([auth()]))({ folder: 'inbox' });
      const sent = sentArgs(im);
      expect(Math.abs(Date.parse(sent.received_after as string) - (Date.now() - 30 * 86_400_000))).toBeLessThan(5_000);
      expect(sent.folder).toBe('inbox');
    });

    it('replaces a received_after older than the window', async () => {
      const im = mockIntegrationManager(7);
      await createGatedToolHandler(mailListTool(), im, mockState([auth()]))({ received_after: '2015-01-01T00:00:00Z' });
      expect(Math.abs(Date.parse(sentArgs(im).received_after as string) - (Date.now() - 7 * 86_400_000))).toBeLessThan(5_000);
    });

    it('replaces junk and keeps a tighter value', async () => {
      const im = mockIntegrationManager(7);
      await createGatedToolHandler(mailListTool(), im, mockState([auth()]))({ received_after: 'last century' });
      expect(Date.parse(sentArgs(im).received_after as string)).toBeGreaterThan(Date.now() - 8 * 86_400_000);
      const tight = new Date(Date.now() - 86_400_000).toISOString();
      const im2 = mockIntegrationManager(7);
      await createGatedToolHandler(mailListTool(), im2, mockState([auth()]))({ received_after: tight });
      expect(sentArgs(im2).received_after).toBe(tight);
    });
  });

  it('enforces with NO signed age bound in the profile — local policy is enough', async () => {
    // The decoupling that lets a connector declare an age-bounded read without
    // its profile carrying a signed bound. Gating on the bound would silently
    // disable enforcement here: fail-open by omission.
    const im = mockIntegrationManager(30);
    const handler = createGatedToolHandler(rangeTool(), im, mockState([auth()]));

    await handler({});

    expect((im.callTool as ReturnType<typeof vi.fn>)).toHaveBeenCalledOnce();
    expect(sentArgs(im).timeMin).toBeDefined();
  });

  it('DENIES when the tool declares an age dimension but nothing sets a window', async () => {
    const im = mockIntegrationManager(null);
    const state = mockState([auth()]);
    (state as unknown as { denialLog: { record: () => void } }).denialLog = { record: vi.fn() };
    const handler = createGatedToolHandler(rangeTool(), im, state);

    const result = await handler({});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('no read-age window is set');
    expect((im.callTool as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });
});

describe('createGatedToolHandler — local read policy overrides the grant bound', () => {
  // Read enforcement never reaches the Authority Server, so the window is LOCAL
  // config on the integration (protocol.md → Bounds, Context, and Read Policy).
  // Precedence: integration setting → signed grant bound → DENY.
  beforeAll(() => {
    registerProfile('email-local', {
      id: 'email-local', name: 'Email Local', version: '0',
      boundsSchema: {
        keyOrder: ['read_max_age_days'],
        fields: { read_max_age_days: { type: 'number', boundType: { kind: 'per_transaction', of: 'read_age_days' } } },
      },
      contextSchema: { keyOrder: [], fields: {} },
    } as unknown as Parameters<typeof registerProfile>[1]);
  });
  afterAll(() => clearProfiles());

  function tool(): DiscoveredTool {
    return {
      originalName: 'list_messages',
      namespacedName: 'gmail__list_messages',
      integrationId: 'gmail',
      description: 'List messages',
      inputSchema: {},
      gating: {
        profile: 'email-local',
        executionMapping: {},
        category: 'read',
        read: {
          ageField: 'read_age_days', queryArg: 'q', ageConstraint: 'newer_than:{days}d',
          ageConflictPattern: 'older_than:(\\d+)d',
        },
      } as unknown as DiscoveredTool['gating'],
    };
  }

  function auth(bounds: Record<string, string | number>): CachedAuthorization {
    const now = Math.floor(Date.now() / 1000);
    return {
      authorizationId: 'authz_00000000-0000-4000-8000-0000000000ce',
      profileId: 'email-local',
      path: 'email-local',
      frame: { profile: 'email-local', path: 'email-local', ...bounds },
      attestations: [{ domain: 'communications', blob: 'blob', expiresAt: now + 3600 }],
      requiredDomains: ['communications'],
      attestedDomains: ['communications'],
      complete: true,
    } as unknown as CachedAuthorization;
  }

  const sentQuery = (im: IntegrationManager) =>
    ((im.callTool as ReturnType<typeof vi.fn>).mock.calls[0][2] as { q: string }).q;

  it('uses the integration setting instead of the grant bound', async () => {
    // Grant says 90; the owner set 7 locally. The local setting is the one
    // place they can change, so it must win — otherwise the control is a lie.
    const state = mockState([auth({ read_max_age_days: 90 })]);
    const im = mockIntegrationManager(7);
    const handler = createGatedToolHandler(tool(), im, state);

    await handler({ q: 'invoices' });

    expect(sentQuery(im)).toBe('(invoices) newer_than:7d');
  });

  it('the local setting wins even when it is MORE permissive than the grant', async () => {
    // Same rule in the other direction. Reads are the owner's own data on the
    // owner's own Gatekeeper; a stale signed bound must not quietly cap the
    // live setting, or "change it in one place" stops being true.
    const state = mockState([auth({ read_max_age_days: 30 })]);
    const im = mockIntegrationManager(365);
    const handler = createGatedToolHandler(tool(), im, state);

    await handler({ q: 'invoices' });

    expect(sentQuery(im)).toBe('(invoices) newer_than:365d');
  });

  it('falls back to the grant bound when no local setting exists', async () => {
    const state = mockState([auth({ read_max_age_days: 30 })]);
    const im = mockIntegrationManager(null);
    const handler = createGatedToolHandler(tool(), im, state);

    await handler({ q: 'invoices' });

    // Non-breaking: existing grants keep working untouched.
    expect(sentQuery(im)).toBe('(invoices) newer_than:30d');
  });

  it('a local 0 means READ NOTHING — it is not treated as unset', async () => {
    // The dangerous bug this guards: `readAgeDays || grantBound` would make 0
    // fall through to the grant's 90 and read far MORE than the owner allowed.
    const state = mockState([auth({ read_max_age_days: 90 })]);
    const im = mockIntegrationManager(0);
    const handler = createGatedToolHandler(tool(), im, state);

    const result = await handler({ q: 'invoices' });

    expect(sentQuery(im)).toBe('(invoices) newer_than:0d');
    expect(result.isError).toBeFalsy();
  });

  it('still fails closed when NEITHER the integration nor the grant sets a window', async () => {
    const state = mockState([auth({})]);
    const record = vi.fn();
    (state as unknown as { denialLog: { record: typeof record } }).denialLog = { record };
    const im = mockIntegrationManager(null);
    const handler = createGatedToolHandler(tool(), im, state);

    const result = await handler({ q: 'invoices' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('no read-age window is set');
    expect((im.callTool as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect((record.mock.calls[0][0] as { reason: string }).reason).toBe('unset_age');
  });

  it('enforces the local window against a conflicting older_than query', async () => {
    // The conflict check must use the EFFECTIVE window, not the grant's.
    const state = mockState([auth({ read_max_age_days: 365 })]);
    const record = vi.fn();
    (state as unknown as { denialLog: { record: typeof record } }).denialLog = { record };
    const im = mockIntegrationManager(30);
    const handler = createGatedToolHandler(tool(), im, state);

    const result = await handler({ q: 'from:x older_than:60d' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('30 days');
    expect((im.callTool as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });
});
