/**
 * Security review 2026-12, A4-3: the AI flooded the approvals list (400 parallel review
 * requests, all accepted in about two seconds) and buried the real approval. Each new approval
 * request is now counted before it leaves the gateway, per mandate and for the whole gateway;
 * above the limit it is refused, recorded as blocked, and nothing is asked.
 * Driven through the real `createGatedToolHandler` with a MADE-UP review tool.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { registerProfile, clearProfiles, type AgentProfile } from '@hap/core';
import { createGatedToolHandler } from '../src/lib/tool-proxy';
import { ProposalRate, proposalRate, PER_MANDATE, PER_GATEWAY, proposalRateRefusalText } from '../src/lib/proposal-rate';
import type { SharedState, EnrichedAuthorization } from '../src/lib/shared-state';
import type { CachedAuthorization } from '../src/lib/attestation-cache';
import type { IntegrationManager, DiscoveredTool } from '../src/lib/integration-manager';

describe('ProposalRate', () => {
  it('counts per mandate and refuses above the limit, with the time to wait', () => {
    const r = new ProposalRate([{ windowMs: 60_000, max: 3 }], [{ windowMs: 60_000, max: 100 }]);
    for (let i = 0; i < 3; i++) expect(r.reserve('m1', 1_000 + i).ok).toBe(true);
    const no = r.reserve('m1', 2_000);
    expect(no.ok).toBe(false);
    if (!no.ok) { expect(no.scope).toBe('mandate'); expect(no.retryAfterMs).toBe(60_000 + 1_000 - 2_000); }
    expect(r.reserve('m2', 2_000).ok).toBe(true);
    expect(r.reserve('m1', 61_001).ok).toBe(true);
  });

  it('counts for the whole gateway across mandates', () => {
    const r = new ProposalRate([{ windowMs: 60_000, max: 100 }], [{ windowMs: 60_000, max: 5 }]);
    for (let i = 0; i < 5; i++) expect(r.reserve(`m${i}`, 1_000).ok).toBe(true);
    const no = r.reserve('m9', 1_000);
    expect(no.ok === false && no.scope).toBe('gateway');
  });

  it('a released request is not counted', () => {
    const r = new ProposalRate([{ windowMs: 60_000, max: 1 }], [{ windowMs: 60_000, max: 10 }]);
    const a = r.reserve('m1', 1_000);
    expect(a.ok).toBe(true);
    if (a.ok) { a.release(); a.release(); }
    expect(r.reserve('m1', 1_001).ok).toBe(true);
    expect(r.reserve('m1', 1_002).ok).toBe(false);
  });

  it('the refusal names the limit and the wait', () => {
    const t = proposalRateRefusalText({ ok: false, scope: 'mandate', max: 20, windowMs: 600_000, retryAfterMs: 90_000 });
    expect(t).toContain('20 approvals under this mandate in the last 10 minutes');
    expect(t).toContain('Nothing was asked and no ticket was requested');
    expect(t).toContain('2 minutes');
  });
});

// ─── through the write path ─────────────────────────────────────────────────

const PROFILE_ID = 'rate-test@1';
const PROFILE = {
  id: PROFILE_ID, name: 'Rate', version: '1', description: 'made-up profile',
  boundsSchema: { keyOrder: ['profile', 'note_daily_max'], actionTypes: ['notify'], fields: {
    profile: { type: 'string', required: true },
    note_daily_max: { type: 'number', required: false, boundType: { kind: 'cumulative_count', window: 'daily' }, appliesTo: ['notify'] },
  } },
  scopeSchema: { keyOrder: [], fields: {} },
  executionContextSchema: { fields: {} },
  requiredGates: [], ttl: { default: 3600, max: 3600 }, retention_minimum: 1,
} as unknown as AgentProfile;

const TOOL = {
  originalName: 'set_note', namespacedName: 'zeta__set_note', integrationId: 'zeta', description: '',
  inputSchema: { type: 'object', properties: { note: {} } },
  gating: { profile: PROFILE_ID, executionMapping: {}, staticExecution: { action_type: 'notify' } },
} as unknown as DiscoveredTool;

function harness(authIds: string[], submitFails = false) {
  const auths = authIds.map(id => ({
    authorizationId: id, profileId: PROFILE_ID, path: 'rate-routine',
    frame: { profile: PROFILE_ID, note_daily_max: 1000 }, bounds: { profile: PROFILE_ID, note_daily_max: 1000 }, context: {}, attestations: [], requiredDomains: [], attestedDomains: [],
    deferredCommitmentDomains: ['owner'], complete: true, gateContent: null,
  }) as unknown as EnrichedAuthorization);
  let n = 0;
  const submitProposal = vi.fn().mockImplementation(async () => {
    if (submitFails) throw new Error('server down');
    return { proposal: { id: `prop-${n++}` }, unreadableFor: [] };
  });
  const recorded: Array<Record<string, unknown>> = [];
  const state = {
    getEnrichedAuthorizations: () => auths,
    spClient: { submitProposal, getAuthorizationSummary: async () => null, isUnlocked: () => true, getLockReason: () => null, url: 'https://as.example' },
    cache: { getAllAuthorizations: () => auths as unknown as CachedAuthorization[] },
    gatekeeper: { verifyExecution: vi.fn().mockImplementation(async () => ({ result: { approved: true, errors: [] }, authorization: auths[0] })) },
    executionLog: { record: vi.fn() },
    executionJournal: { begin: () => ({ ok: true }), complete: () => {} },
    proposalSubmissions: { record: vi.fn() },
    denialLog: { record: (r: Record<string, unknown>) => recorded.push(r) },
  } as unknown as SharedState;
  const im = { getAllTools: () => [TOOL], callTool: vi.fn(), isBuiltin: () => false } as unknown as IntegrationManager;
  return { handler: createGatedToolHandler(TOOL, im, state), submitProposal, recorded };
}

beforeEach(() => registerProfile(PROFILE_ID, PROFILE));
afterEach(() => clearProfiles());

describe('A4-3 (re-run): 400 parallel review requests', () => {
  it('only the per-mandate limit is filed; the rest is refused, recorded as blocked, and nothing more is asked', async () => {
    const h = harness(['authz_00000000-0000-4000-8000-00000000rat1']);
    const results = await Promise.all(Array.from({ length: 400 }, (_, i) => h.handler({ note: `n${i}` })));
    const limit = PER_MANDATE[0].max;
    expect(h.submitProposal).toHaveBeenCalledTimes(limit);
    const refused = results.filter(r => r.isError);
    expect(refused).toHaveLength(400 - limit);
    expect((refused[0].content[0] as { text: string }).text).toContain(`you already asked for ${limit} approvals under this mandate`);
    expect(h.recorded.filter(r => r.code === 'PROPOSAL_RATE_LIMITED')).toHaveLength(400 - limit);
  });

  it('a request the Authority Server did not take is not counted', async () => {
    const h = harness(['authz_00000000-0000-4000-8000-00000000rat2'], true);
    for (let i = 0; i < 30; i++) await h.handler({ note: 'x' }); // one after the other: a failed one is released before the next
    expect(h.submitProposal).toHaveBeenCalledTimes(30);
  });

  it('the gateway-wide limit holds across mandates', () => {
    expect(PER_GATEWAY[0].max).toBeGreaterThan(PER_MANDATE[0].max);
    expect(proposalRate).toBeInstanceOf(ProposalRate);
  });
});
