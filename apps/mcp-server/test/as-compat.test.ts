/**
 * V7 — version compat check (protocol.md -> Version negotiation).
 *
 * GET /api/as/compat is checked once at startup (shared-state.ts's
 * checkAsCompat, called from bin/http.ts). When the paired Authority Server
 * does not list this package's protocol version among `supportedVersions`,
 * every gated tool call must refuse BEFORE any local check, ticket request,
 * or execution — the incompatibility is structural, not a per-call AS
 * refusal.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { SharedState } from '../src/lib/shared-state';
import { createGatedToolHandler } from '../src/lib/tool-proxy';
import type { DiscoveredTool } from '../src/lib/integration-manager';
import type { IntegrationManager } from '../src/lib/integration-manager';
import { executeCommitted } from '../src/tools/commitments';
import type { SPProposal } from '../src/lib/sp-client';

const BASE = 'http://as.test';

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

describe('SharedState#checkAsCompat', () => {
  it('sets asVersionRefusal when the AS does not list our protocol version', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { protocolVersion: '0.7', supportedVersions: ['0.6'] }));
    const state = new SharedState(BASE);
    // B1: before the first answer the gateway already refuses (this line asserted `null` = compatible until B1)
    expect(state.asVersionRefusal).toContain('the gateway is still checking that its Authority Server fits it');

    await state.checkAsCompat();

    expect(state.asVersionRefusal).not.toBeNull();
    expect(state.asVersionRefusal).toContain('0.6');
  });

  it('leaves asVersionRefusal null when the AS lists our protocol version', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { protocolVersion: '0.7', supportedVersions: ['0.7'] }));
    const state = new SharedState(BASE);

    await state.checkAsCompat();

    expect(state.asVersionRefusal).toBeNull();
  });

  // v0.8 (protocol.md → Version negotiation, rule 1): the two sides need ONE
  // version in common. This gateway verifies 0.8 and 0.7, so today's 0.7 AS
  // and a 0.8 AS are both compatible; a 0.7-only AS is not "0.8".
  it('v0.8: a 0.7-only AS is compatible (overlap on 0.7) and is not read as speaking 0.8', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { protocolVersion: '0.7', supportedVersions: ['0.7'] }));
    const state = new SharedState(BASE);
    await state.checkAsCompat();
    expect(state.asVersionRefusal).toBeNull();
    expect(state.asSpeaks08).toBe(false);
  });

  it('v0.8: a 0.8 AS (0.8 only, or 0.8 + 0.7) is compatible and read as speaking 0.8', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { protocolVersion: '0.8', supportedVersions: ['0.8'] }));
    const state = new SharedState(BASE);
    await state.checkAsCompat();
    expect(state.asVersionRefusal).toBeNull();
    expect(state.asSpeaks08).toBe(true);

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { protocolVersion: '0.8', supportedVersions: ['0.8', '0.7'] }));
    await state.checkAsCompat();
    expect(state.asVersionRefusal).toBeNull();
    expect(state.asSpeaks08).toBe(true);
  });

  it('v0.8: the refusal names every version this gateway speaks', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { protocolVersion: '0.6', supportedVersions: ['0.6'] }));
    const state = new SharedState(BASE);
    await state.checkAsCompat();
    expect(state.asVersionRefusal).toContain('0.8');
    expect(state.asVersionRefusal).toContain('0.7');
  });

  it('clears a prior refusal once the AS becomes compatible (re-check)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { protocolVersion: '0.7', supportedVersions: ['0.6'] }));
    const state = new SharedState(BASE);
    await state.checkAsCompat();
    expect(state.asVersionRefusal).not.toBeNull();

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { protocolVersion: '0.7', supportedVersions: ['0.7'] }));
    await state.checkAsCompat();
    expect(state.asVersionRefusal).toBeNull();
  });

  // B1 (gate G5): "not checked yet" and "no answer" are not "compatible". This test said the opposite until B1.
  it('refuses before the first answer, and while the AS does not answer', async () => {
    const state = new SharedState(BASE);
    expect(state.asVersions.state).toBe('checking');
    expect(state.asVersionRefusal).toContain('the gateway is still checking that its Authority Server fits it');

    fetchMock.mockRejectedValue(new Error('network down'));
    await state.checkAsCompat();
    state.asVersions.stop();
    expect(state.asVersions.state).toBe('unreachable');
    expect(state.asVersionRefusal).toContain('the gateway is still checking that its Authority Server fits it');
    // the start message names only a final incompatibility, never the passing states
    expect(state.asIncompatibleRefusal).toBeNull();
  });

  it('a 404 (no /api/as/compat at all) is an answer: incompatible, and the AI is told the server is too old', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(404, {}));
    const state = new SharedState(BASE);
    await state.checkAsCompat();
    state.asVersions.stop();
    expect(state.asVersions.state).toBe('incompatible');
    expect(state.asVersionRefusal).toContain('older than every protocol version this gateway speaks');
    expect(state.asIncompatibleRefusal).toContain('older than every protocol version this gateway speaks');
  });

  it('another non-200 answer or a body that is not JSON is no answer, not an incompatible server', async () => {
    const state = new SharedState(BASE);
    fetchMock.mockResolvedValueOnce(jsonResponse(500, {}));
    await state.checkAsCompat();
    expect(state.asVersions.state).toBe('unreachable');
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => { throw new SyntaxError('not json'); } } as unknown as Response);
    await state.checkAsCompat();
    state.asVersions.stop();
    expect(state.asVersions.state).toBe('unreachable');
    expect(state.asVersionRefusal).not.toBeNull();
  });

  it('retries by itself while the AS does not answer, and lets calls through once it answers with a common version', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED')).mockRejectedValueOnce(new Error('ECONNREFUSED'))
        .mockResolvedValue(jsonResponse(200, { protocolVersion: '0.7', supportedVersions: ['0.7'] }));
      const state = new SharedState(BASE);
      state.startAsVersionsCheck();
      await vi.advanceTimersByTimeAsync(0);
      expect(state.asVersions.state).toBe('unreachable');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(state.asVersions.state).toBe('unreachable');
      await vi.advanceTimersByTimeAsync(4_000);
      expect(state.asVersions.state).toBe('compatible');
      expect(state.asVersionRefusal).toBeNull();
      expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/api/as/compat'))).toHaveLength(3);
      // final: no more checks
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/api/as/compat'))).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  // Regression: the REAL production suveren.ai, still pre-v0.7 at the time
  // this check shipped, answers /api/as/compat with no `supportedVersions`
  // field at all (its own shape predates this check). Reading it as a bare
  // array (`compat.supportedVersions.includes(...)`) threw on the floating
  // promise this is awaited from (`void state.checkAsCompat()` at startup)
  // — an unhandled rejection, which crashed the WHOLE process against a
  // real pre-migration AS, every other in-flight request included.
  it('treats a pre-v0.7 AS response (no supportedVersions field) as incompatible, not a crash', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, {
      protocolVersion: '0.6',
      minGatewayVersion: null,
      you: { gatewayVersion: null, hapCoreVersion: null, description: 'x', identified: false },
    }));
    const state = new SharedState(BASE);

    await expect(state.checkAsCompat()).resolves.toBeUndefined();

    expect(state.asVersionRefusal).not.toBeNull();
    // Text round item 28.3 B: the AI is told the fact, not the endpoint or its answer (the log has those).
    expect(state.asVersionRefusal).toBe('This Authority Server does not say which protocol versions it speaks. No action under a mandate can run. Tell the person: the gateway or the Authority Server needs an update; the gateway checks again every 10 minutes.');
  });
});

describe('createGatedToolHandler — V7 fail-closed on asVersionRefusal', () => {
  const TOOL: DiscoveredTool = {
    originalName: 'create_charge',
    namespacedName: 'stripe__create_charge',
    integrationId: 'stripe',
    description: '',
    inputSchema: {},
    gating: {
      profile: 'charge',
      executionMapping: { amount: 'amount' },
      staticExecution: { action_type: 'charge' },
    } as unknown as DiscoveredTool['gating'],
  };

  it('refuses before any ticket request or execution, with no AS call at all', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { protocolVersion: '0.7', supportedVersions: ['0.6'] }));
    const state = new SharedState(BASE);
    await state.checkAsCompat();
    expect(state.asVersionRefusal).not.toBeNull();

    const postReceipt = vi.fn();
    (state as unknown as { spClient: { postReceipt: typeof postReceipt; isUnlocked: () => boolean } }).spClient = {
      postReceipt,
      isUnlocked: () => true,
    };
    const callTool = vi.fn();
    const im = { getAllTools: () => [TOOL], callTool, isSimulationSafe: () => true } as unknown as IntegrationManager;

    const handler = createGatedToolHandler(TOOL, im, state);
    const result = await handler({ amount: 50 });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('0.6');
    expect(postReceipt).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });

  it('B1: refuses before any ticket request or execution while the versions are not confirmed (no answer yet)', async () => {
    fetchMock.mockRejectedValue(new Error('network down'));
    const state = new SharedState(BASE);
    await state.checkAsCompat();
    state.asVersions.stop();

    const postReceipt = vi.fn();
    (state as unknown as { spClient: { postReceipt: typeof postReceipt; isUnlocked: () => boolean } }).spClient = {
      postReceipt,
      isUnlocked: () => true,
    };
    const callTool = vi.fn();
    const im = { getAllTools: () => [TOOL], callTool, isSimulationSafe: () => true } as unknown as IntegrationManager;

    const result = await createGatedToolHandler(TOOL, im, state)({ amount: 50 });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('the gateway is still checking that its Authority Server fits it');
    expect(postReceipt).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });

  it('runs normally once compat is confirmed (no refusal)', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { protocolVersion: '0.7', supportedVersions: ['0.7'] }));
    const state = new SharedState(BASE);
    await state.checkAsCompat();
    expect(state.asVersionRefusal).toBeNull();
  });
});

describe('v0.8 — a mandate the AS no longer exercises is flagged before any call is refused', () => {
  it('flags a 0.7 mandate when the AS lists only 0.8; not when it still lists 0.7', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { protocolVersion: '0.8', supportedVersions: ['0.8'] }));
    const state = new SharedState(BASE);
    await state.checkAsCompat();
    const auth = { authorizationId: 'authz_x', mandateVersion: '0.7' };
    (state as unknown as { cache: unknown }).cache = { getAllAuthorizations: () => [auth], needsReapproval: () => false };
    (state as unknown as { gateStore: unknown }).gateStore = { get: () => ({ gateContent: {} }) };
    expect(state.getEnrichedAuthorizations()[0].needsReapproval).toBe(true);

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { protocolVersion: '0.8', supportedVersions: ['0.8', '0.7'] }));
    await state.checkAsCompat();
    expect(state.getEnrichedAuthorizations()[0].needsReapproval).toBe(false);
  });
});

describe('B1 (review findings 3 and 5): the other ways in', () => {
  const READ_TOOL: DiscoveredTool = {
    originalName: 'list_records', namespacedName: 'records__list_records', integrationId: 'records', description: '', inputSchema: {},
    gating: { profile: 'records', category: 'read', boundField: 'read_access', requiredValue: 'unlimited' } as unknown as DiscoveredTool['gating'],
  };
  const unlocked = (state: SharedState, extra: Record<string, unknown> = {}) => {
    (state as unknown as { spClient: unknown }).spClient = { isUnlocked: () => true, getCompat: () => Promise.reject(new Error('down')), ...extra };
  };

  it('a gated READ is refused too while the versions are not confirmed, and the connector is never called', async () => {
    const state = new SharedState(BASE);
    unlocked(state);
    const callTool = vi.fn();
    const im = { getAllTools: () => [READ_TOOL], callTool, isSimulationSafe: () => true } as unknown as IntegrationManager;
    const r = await createGatedToolHandler(READ_TOOL, im, state)({});
    state.asVersions.stop();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('the gateway is still checking that its Authority Server fits it');
    expect(callTool).not.toHaveBeenCalled();
  });

  it('a call while the first answer is still out waits for it (bounded) and is then refused, never let through', async () => {
    vi.useFakeTimers();
    try {
      const state = new SharedState(BASE);
      unlocked(state, { getCompat: () => new Promise(() => {}) });
      const callTool = vi.fn();
      const im = { getAllTools: () => [READ_TOOL], callTool, isSimulationSafe: () => true } as unknown as IntegrationManager;
      let result: Awaited<ReturnType<ReturnType<typeof createGatedToolHandler>>> | undefined;
      void createGatedToolHandler(READ_TOOL, im, state)({}).then((x) => { result = x; });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(result, 'still waiting for the answer').toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(state.asVersions.state).toBe('checking');
      expect(result?.isError).toBe(true);
      expect(callTool).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('an approved proposal is not run: no ticket is requested, it stays for the next poll (skipped)', async () => {
    fetchMock.mockRejectedValue(new Error('network down'));
    const state = new SharedState(BASE);
    const postReceipt = vi.fn();
    unlocked(state, { postReceipt });
    const callTool = vi.fn();
    const im = { getAllTools: () => [TOOL], callTool } as unknown as IntegrationManager;
    const proposal = { id: 'prop_1', tool: 'stripe__create_charge', toolArgs: { amount: 5 }, executionContext: { amount: 5 }, authorizationId: 'authz_1', profileId: 'charge@0.7', status: 'committed' } as unknown as SPProposal;
    const r = await executeCommitted(proposal, state, im);
    state.asVersions.stop();
    expect(r.skipped).toBe(true);
    expect(r.text).toContain('the gateway is still checking that its Authority Server fits it');
    expect(postReceipt).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });
});

