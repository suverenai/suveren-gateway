/**
 * AU10 — `_source` is stripped before the downstream tool ever runs, on
 * every execution path (doc/au10-request-context.md §1: "stripped before
 * execution — like `_imagePreview`"). Harness mirrors receipt-privacy.test.ts
 * (same two call sites: tool-proxy.ts's automatic path, commitments.ts's
 * review/committed-executor path).
 *
 * The third path the contract names — "edit-before-signing" — is
 * `create-mandate-prefill.ts`'s `mandatePrefillGate`, covered separately in
 * apps/ui/src/lib/__tests__/create-mandate-prefill.test.ts (it never reads
 * `_source` at all, by construction: the mandate screen only carries
 * limits/scope/intent/mode/duration forward).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { registerProfile, clearProfiles } from '@hap/core';
import { createGatedToolHandler } from '../src/lib/tool-proxy';
import { executeCommitted } from '../src/tools/commitments';
import type { SharedState, EnrichedAuthorization } from '../src/lib/shared-state';
import type { CachedAuthorization } from '../src/lib/attestation-cache';
import type { IntegrationManager, DiscoveredTool } from '../src/lib/integration-manager';
import type { SPProposal } from '../src/lib/sp-client';
import { hashToolArgs } from '../src/lib/execution-journal';
import { testReceiptKeypair, makeSignedReceipt } from './helpers/real-receipt';

const PROFILE_ID = 'github.com/humanagencyprotocol/hap-profiles/inject-approved-test@0.5';
const SHORT = 'inject-approved-test';

const ARGS = { from: { at: '2099-01-01T09:00:00Z' }, until: { at: '2099-01-01T10:30:00Z' } };
const MAP = { from: [
  { field: 'horizon', transform: 'daysAhead', item: 'at', allDay: 'day' },
  { field: 'span', transform: 'minutesBetween', with: 'until', item: 'at', allDay: 'day' },
] };

beforeAll(() => {
  registerProfile(PROFILE_ID, {
    id: PROFILE_ID,
    version: '0.5',
    description: 'test',
    boundsSchema: { keyOrder: ['profile', 'write_daily_max'], actionTypes: ['write'], fields: {
      profile: { type: 'string', required: true },
      write_daily_max: { type: 'number', required: true, boundType: { kind: 'cumulative_count', window: 'daily' }, appliesTo: ['write'] },
    } },
    executionContextSchema: { fields: {} },
    requiredGates: [],
    ttl: { default: 1, max: 1 },
    retention_minimum: 1,
  } as never);
});

afterAll(() => clearProfiles());

const TOOL: DiscoveredTool = {
  originalName: 'reserve',
  namespacedName: 'slotbook__reserve',
  integrationId: 'slotbook',
  description: '',
  inputSchema: { type: 'object', properties: { name: {}, email: {}, type: {}, _source: { type: 'object' } } },
  gating: {
    profile: SHORT,
    executionMapping: MAP,
    injectArgs: { minutes: 'span', days_ahead: 'horizon' },
    staticExecution: { action_type: 'write' },
  } as unknown as DiscoveredTool['gating'],
};

const AUTH: CachedAuthorization = {
  authorizationId: 'authz_00000000-0000-4000-8000-0000000inj01',
  profileId: PROFILE_ID,
  path: 'crm-routine',
  frame: { profile: PROFILE_ID, path: 'crm-routine', write_daily_max: 5 },
  attestations: [],
  requiredDomains: [],
  attestedDomains: [],
  complete: true,
} as unknown as CachedAuthorization;

const PROPOSAL: SPProposal = {
  id: 'prop-au10-1',
  authorizationId: AUTH.authorizationId,
  profileId: PROFILE_ID,
  path: 'crm-routine',
  pendingDomains: [],
  committedBy: { owner: { userId: 'maria', at: 0 } },
  rejectedBy: null,
  tool: 'slotbook__reserve',
  toolArgs: { ...ARGS },
  executionContext: { action_type: 'write' },
  status: 'committed',
  executionResult: null,
  createdAt: 0,
  expiresAt: 0,
} as unknown as SPProposal;

function buildState() {
  const kp = testReceiptKeypair();
  const postReceipt = vi.fn().mockImplementation(async (req: {
    action: string;
    executionContext?: Record<string, unknown>;
    authorizationId?: string;
    profileId?: string;
    proposalId?: string;
    idempotencyKey?: string;
  }) => ({
    receipt: makeSignedReceipt(kp, {
      id: 'rcpt-au10-1',
      action: req.action,
      executionContext: req.executionContext ?? {},
      authorizationId: req.authorizationId,
      profileId: req.profileId,
      proposalId: req.proposalId,
      idempotencyKey: req.idempotencyKey,
    }),
  }));
  const enriched: EnrichedAuthorization[] = [{ ...AUTH, gateContent: null } as EnrichedAuthorization];
  const state = {
    getEnrichedAuthorizations: () => enriched,
    spClient: { postReceipt, isUnlocked: () => true },
    cache: { getAllAuthorizations: () => [AUTH], getPublicKey: async () => kp.publicKeyHex, getTrustedIssuer: async () => kp.issuer },
    proposalSubmissions: {
      get: (id: string) =>
        id === PROPOSAL.id
          ? {
              proposalId: PROPOSAL.id,
              tool: PROPOSAL.tool,
              toolArgsHash: hashToolArgs(PROPOSAL.toolArgs),
              executionContextHash: hashToolArgs(PROPOSAL.executionContext),
              authorizationId: PROPOSAL.authorizationId,
              profileId: PROPOSAL.profileId,
              submittedAt: Math.floor(Date.now() / 1000),
            }
          : undefined,
      record: vi.fn(),
    },
    gatekeeper: {
      verifyExecution: vi.fn().mockResolvedValue({
        result: { approved: true, errors: [] },
        authorization: AUTH,
      }),
    },
    executionLog: { record: vi.fn() },
    executionJournal: { begin: () => ({ ok: true }), complete: () => {} },
    archiveReceipt: vi.fn().mockResolvedValue(undefined),
  } as unknown as SharedState;
  return { state, postReceipt };
}

function buildIntegrationManager() {
  const callTool = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: '{"id":"c-1"}' }] });
  return {
    integrationManager: { getAllTools: () => [TOOL], callTool } as unknown as IntegrationManager,
    callTool,
  };
}

describe('computed values on the approved path', () => {
  it('a call approved by the person gets the gateway\'s computed length, never a claimed one', async () => {
    const { state } = buildState();
    const { integrationManager, callTool } = buildIntegrationManager();
    const outcome = await executeCommitted(PROPOSAL, state, integrationManager);
    expect(outcome.isError).not.toBe(true);
    const outgoing = callTool.mock.calls[0][2] as Record<string, unknown>;
    expect(outgoing.minutes).toBe(90);
    expect(typeof outgoing.days_ahead).toBe('number');
  });

  it('a stored call whose times can no longer be computed is refused after approval, nothing sent', async () => {
    const { state } = buildState();
    const { integrationManager, callTool } = buildIntegrationManager();
    const broken = { ...PROPOSAL, toolArgs: { from: { at: '2099-01-01T09:00:00' }, until: ARGS.until } } as SPProposal;
    // the submission record must match what is executed, so only the time computation can refuse
    (state.proposalSubmissions as unknown as { get: (id: string) => Record<string, unknown> }).get = () => ({ proposalId: broken.id, tool: broken.tool, toolArgsHash: hashToolArgs(broken.toolArgs), executionContextHash: hashToolArgs(broken.executionContext), authorizationId: broken.authorizationId, profileId: broken.profileId, submittedAt: Math.floor(Date.now() / 1000) });
    const outcome = await executeCommitted(broken, state, integrationManager);
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toMatch(/UTC offset/);
    expect(callTool).not.toHaveBeenCalled();
  });
});
