/**
 * An action type that no bound governs was ticketed without limit (audit H2:
 * calendar delete, LinkedIn delete). The gateway now refuses a gated write
 * whose action type no bound the mandate sets (cumulative, or per-transaction
 * with the type in its requiredFor), and no capability switch, governs.
 *
 * Generic by construction: made-up profile `ledger-test` and connector
 * `vaultbooks` (tool `purge_entry`, action type `purge`), so a name written
 * into the code would fail these cases. Same harness as write-capability-gate.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { registerProfile, clearProfiles, type AgentProfile } from '@hap/core';
import { createGatedToolHandler, ungovernedActionType, newerVersionCanLimit } from '../src/lib/tool-proxy';
import type { SharedState, EnrichedAuthorization } from '../src/lib/shared-state';
import type { CachedAuthorization } from '../src/lib/attestation-cache';
import type { IntegrationManager, DiscoveredTool } from '../src/lib/integration-manager';
import { testReceiptKeypair, makeSignedReceipt, echoTicketRequest } from './helpers/real-receipt';

const V2 = 'ledger-test@2';    // has a purge limit
const V1 = 'ledger-test@1';    // action type declared, no bound for it (an older version of V2)

const base = (fields: AgentProfile['boundsSchema']['fields'], id: string): AgentProfile => ({
  id, version: '1', description: 'made-up',
  boundsSchema: { keyOrder: ['profile', ...Object.keys(fields)], actionTypes: ['purge', 'file'], fields: { profile: { type: 'string', required: true }, ...fields } },
  executionContextSchema: { fields: {} }, requiredGates: [], ttl: { default: 1, max: 1 }, retention_minimum: 1,
} as AgentProfile);

const count = (appliesTo: string[], required = true) => ({ type: 'number', required, boundType: { kind: 'cumulative_count', window: 'daily' }, appliesTo });

beforeAll(() => {
  registerProfile(V2, base({ file_daily_max: count(['file']), purge_daily_max: count(['purge'], false) }, V2));
  registerProfile(V1, base({ file_daily_max: count(['file']) }, V1));
  registerProfile('ledger-sum', base({ file_daily_max: count(['file']), purge_value_max: { type: 'number', required: false, boundType: { kind: 'cumulative_sum', of: 'value', window: 'daily' }, appliesTo: ['purge'] } }, 'ledger-sum'));
  registerProfile('ledger-switch', base({ purge_access: { type: 'string', required: true, boundType: { kind: 'enum', values: ['allowed', 'none'] } } }, 'ledger-switch'));
  // A per-transaction bound governs the action types it lists in requiredFor, and only those (the Authority Server's rule).
  const perCall = (requiredFor?: string[]) => ({ type: 'number', required: false, boundType: { kind: 'per_transaction', of: 'value', ...(requiredFor ? { requiredFor } : {}) } });
  registerProfile('ledger-percall', base({ file_daily_max: count(['file']), purge_value_max: perCall(['purge']) }, 'ledger-percall'));
  registerProfile('ledger-percall-other', base({ file_daily_max: count(['file']), purge_value_max: perCall(['file']) }, 'ledger-percall-other'));
  registerProfile('ledger-percall-none', base({ file_daily_max: count(['file']), purge_value_max: perCall() }, 'ledger-percall-none'));
});
afterAll(() => clearProfiles());

function auth(profileId: string, bounds: Record<string, string | number>): CachedAuthorization {
  const full = { profile: profileId, ...bounds };
  return {
    authorizationId: 'authz_00000000-0000-4000-8000-0000000000a1', profileId, path: 'ledger-routine',
    frame: full, bounds: full, attestations: [], requiredDomains: [], attestedDomains: [], deferredCommitmentDomains: [], complete: true,
  } as unknown as CachedAuthorization;
}

function purgeTool(profileId: string, withSwitch = false): DiscoveredTool {
  return {
    originalName: 'purge_entry', namespacedName: 'vaultbooks__purge_entry', integrationId: 'vaultbooks', description: '',
    inputSchema: { type: 'object', properties: { id: {} } },
    gating: {
      profile: profileId, executionMapping: {}, staticExecution: { action_type: 'purge' },
      ...(withSwitch ? { boundField: 'purge_access', requiredValue: 'allowed' } : {}),
    },
  } as unknown as DiscoveredTool;
}

async function run(profileId: string, bounds: Record<string, string | number>, withSwitch = false) {
  const kp = testReceiptKeypair();
  const postReceipt = vi.fn().mockImplementation(async (req: { action: string; executionContext?: Record<string, unknown>; authorizationId?: string; profileId?: string; idempotencyKey?: string }) => ({
    receipt: makeSignedReceipt(kp, { id: 'rcpt-1', action: req.action, ...echoTicketRequest(req), executionContext: req.executionContext ?? {}, authorizationId: req.authorizationId, profileId: req.profileId, idempotencyKey: req.idempotencyKey }),
  }));
  const a = auth(profileId, bounds);
  const verifyExecution = vi.fn().mockResolvedValue({ result: { approved: true, errors: [] } });
  const state = {
    getEnrichedAuthorizations: () => [{ ...a, gateContent: null } as EnrichedAuthorization],
    spClient: { postReceipt, isUnlocked: () => true },
    cache: { getAllAuthorizations: () => [a], getPublicKey: async () => kp.publicKeyHex, getTrustedIssuer: async () => kp.issuer },
    gatekeeper: { verifyExecution }, executionLog: { record: vi.fn() },
    executionJournal: { begin: () => ({ ok: true }), complete: () => {} }, archiveReceipt: vi.fn().mockResolvedValue(undefined),
  } as unknown as SharedState;
  const tool = purgeTool(profileId, withSwitch);
  const callTool = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: '{"ok":true}' }] });
  const im = { getAllTools: () => [tool], callTool } as unknown as IntegrationManager;
  const result = await createGatedToolHandler(tool, im, state)({ id: 'e-1' });
  return { result, postReceipt, callTool };
}

describe('a gated write whose action type nothing in the mandate governs', () => {
  it('count bound for the action type left UNSET: refused, no ticket requested, connector not called', async () => {
    const { result, postReceipt, callTool } = await run(V2, { file_daily_max: 5 });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(/purge_daily_max/);
    expect(postReceipt).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });

  it('count bound blank: refused too', async () => {
    const { result, postReceipt } = await run(V2, { file_daily_max: 5, purge_daily_max: '' });
    expect(result.isError).toBe(true);
    expect(postReceipt).not.toHaveBeenCalled();
  });

  it('count bound set to a limit: runs (the limit itself is the Authority Server\'s to enforce)', async () => {
    const { result, postReceipt, callTool } = await run(V2, { file_daily_max: 5, purge_daily_max: 2 });
    expect(result.isError).toBeFalsy();
    expect(postReceipt).toHaveBeenCalledOnce();
    expect(callTool).toHaveBeenCalledOnce();
  });

  it('a profile version with no bound for the action type at all: refused, and the text says a newer mandate is needed', async () => {
    const { result, postReceipt } = await run(V1, { file_daily_max: 5 });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(/too old to cover/);
    expect(postReceipt).not.toHaveBeenCalled();
  });

  it('no version of the profile has a bound for the action type: refused, and the text does not say "too old"', async () => {
    const { result, postReceipt, callTool } = await run('ledger-percall-none', { file_daily_max: 5, purge_value_max: 100 });
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).not.toMatch(/too old/);
    expect(text).toMatch(/Purge is not allowed under this mandate, and no limit can be set for it\. Nothing ran and no ticket was requested\./);
    expect(postReceipt).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });

  it('a per-transaction bound that requires its value for the action type, set: governs it, the call runs', async () => {
    const { result, postReceipt, callTool } = await run('ledger-percall', { file_daily_max: 5, purge_value_max: 100 });
    expect(result.isError).toBeFalsy();
    expect(postReceipt).toHaveBeenCalledOnce();
    expect(callTool).toHaveBeenCalledOnce();
  });

  it('that per-transaction bound left unset: refused with the set-a-limit text naming it', async () => {
    const { result, postReceipt } = await run('ledger-percall', { file_daily_max: 5 });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(/until the person sets a limit for it \(purge_value_max\)/);
    expect(postReceipt).not.toHaveBeenCalled();
  });

  it('a cumulative sum bound that is set governs it', async () => {
    const { result } = await run('ledger-sum', { file_daily_max: 5, purge_value_max: 100 });
    expect(result.isError).toBeFalsy();
  });

  it('a capability switch the tool declares governs it (no count bound needed)', async () => {
    const { result } = await run('ledger-switch', { purge_access: 'allowed' }, true);
    expect(result.isError).toBeFalsy();
  });
});

describe('ungovernedActionType', () => {
  it('names the bounds that could govern', () => {
    expect(ungovernedActionType(V2, { file_daily_max: 1 }, 'purge', false)).toEqual({ couldGovern: ['purge_daily_max'] });
    expect(ungovernedActionType(V2, { purge_daily_max: 0 }, 'purge', false)).toBeNull();
    expect(ungovernedActionType('unknown-profile', {}, 'purge', false)).toBeNull(); // the Gatekeeper refuses an unknown profile first
    expect(ungovernedActionType('ledger-switch', {}, 'purge', false)).toEqual({ couldGovern: [] });
  });

  it('counts a per-transaction bound only for the action types in its requiredFor', () => {
    expect(ungovernedActionType('ledger-percall', { purge_value_max: 1 }, 'purge', false)).toBeNull();
    expect(ungovernedActionType('ledger-percall', {}, 'purge', false)).toEqual({ couldGovern: ['purge_value_max'] });
    expect(ungovernedActionType('ledger-percall-other', { purge_value_max: 1 }, 'purge', false)).toEqual({ couldGovern: [] });
    expect(ungovernedActionType('ledger-percall-none', { purge_value_max: 1 }, 'purge', false)).toEqual({ couldGovern: [] });
  });
});

describe('newerVersionCanLimit', () => {
  it('is true only when a newer version of the same profile has a bound for the action type', () => {
    expect(newerVersionCanLimit(V1, 'purge')).toBe(true);
    expect(newerVersionCanLimit(V2, 'purge')).toBe(false);          // already the newest
    expect(newerVersionCanLimit('ledger-switch', 'purge')).toBe(false); // no newer version
  });
});
