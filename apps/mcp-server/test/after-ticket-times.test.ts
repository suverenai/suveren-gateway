/**
 * The event times are filled into the connector call just before it runs, AFTER the ticket was issued (tool-proxy.ts
 * injectComputedArgs). When that fails, the AI must not hear "no ticket was requested": the ticket was issued and counted, and
 * a corrected call counts again (independent review 2027-01-01). Behavioural: the real handler, a signed ticket, then the fill-in
 * refuses; the downstream tool never runs.
 */
import { describe, it, expect, vi } from 'vitest';
import type { CachedAuthorization } from '../src/lib/attestation-cache';
import type { SharedState, EnrichedAuthorization } from '../src/lib/shared-state';
import type { IntegrationManager, DiscoveredTool } from '../src/lib/integration-manager';
import { testReceiptKeypair, makeSignedReceipt, echoTicketRequest } from './helpers/real-receipt';

vi.mock('../src/lib/time-mapping', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/time-mapping')>();
  return {
    ...real,
    // The fill-in at run time refuses (a value that was valid at approval can no longer be computed).
    injectComputedArgs: () => { throw new real.MappingRefusal('"end" cannot be worked out from this call'); },
  };
});

const { createGatedToolHandler } = await import('../src/lib/tool-proxy');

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

describe('the event times fail after the ticket', () => {
  it('the ticket was requested and counted; the AI is told so, and the tool does not run', async () => {
    const postReceipt = vi.fn();
    const base = mockGatedState();
    const state = { ...base, spClient: { ...(base as unknown as { spClient: object }).spClient, postReceipt: vi.fn((...a: unknown[]) => { postReceipt(...a); return (base.spClient.postReceipt as (...x: unknown[]) => unknown)(...a); }) } } as unknown as SharedState;
    const im = mockIntegrationManager();
    const handler = createGatedToolHandler(mockTool('charge'), im, state);
    const result = await handler({ amount: 50, currency: 'EUR' });
    expect(postReceipt).toHaveBeenCalledOnce();
    expect((im.callTool as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    expect(text).toContain('Nothing ran. The ticket was already issued and stays counted against the mandate\'s limits. A corrected call is a new action and counts again.');
    expect(text).not.toMatch(/no ticket was requested/);
  });
});
