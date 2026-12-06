/**
 * Audit H3: the AI stated a calendar event's duration and look-ahead itself, so it could understate both. The gateway now
 * computes them from the call's own start and end (manifest transforms `minutesBetween` / `daysAhead`), injects them into the
 * connector call, and refuses times it cannot read exactly.
 *
 * Generic by construction: a made-up connector `slotbook` (tool `reserve`, arguments `from` / `until` with properties
 * `at` / `day`, execution fields `span` / `horizon`), so a name written into code would fail these cases.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerProfile, clearProfiles, type AgentProfile } from '@hap/core';
import { mapExecutionArgs, MappingRefusal } from '@hap/core/execution-mapping';
import { createGatedToolHandler } from '../src/lib/tool-proxy';
import { completeMappingArgs, injectComputedArgs } from '../src/lib/time-mapping';
import { invalidExecutionMappingReason, invalidArgDeclarationsReason } from '../src/lib/manifest-loader';
import type { SharedState, EnrichedAuthorization } from '../src/lib/shared-state';
import type { CachedAuthorization } from '../src/lib/attestation-cache';
import type { IntegrationManager, DiscoveredTool } from '../src/lib/integration-manager';
import { testReceiptKeypair, makeSignedReceipt, echoTicketRequest } from './helpers/real-receipt';

const NOW = Date.parse('2026-12-05T10:00:00Z');
const MAP = {
  from: [
    { field: 'horizon', transform: 'daysAhead', item: 'at', allDay: 'day' },
    { field: 'span', transform: 'minutesBetween', with: 'until', item: 'at', allDay: 'day' },
  ],
} as never;
const run = (args: Record<string, unknown>) => mapExecutionArgs(MAP, args, { nowMs: NOW });
const refusal = (args: Record<string, unknown>) => { try { run(args); } catch (e) { return e instanceof MappingRefusal ? e.message : 'other error'; } return null; };

describe('the time transforms', () => {
  it('computes the length and the days ahead from the call\'s own times, across offsets', () => {
    expect(run({ from: { at: '2026-12-08T09:00:00+01:00' }, until: { at: '2026-12-08T10:30:00+01:00' } })).toEqual({ horizon: 3, span: 90 });
    expect(run({ from: { at: '2026-12-08T08:00:00Z' }, until: { at: '2026-12-08T10:30:00+01:00' } })).toEqual({ horizon: 3, span: 90 });
  });

  it('an all-day event counts 1440 minutes per day', () => {
    expect(run({ from: { day: '2026-12-10' }, until: { day: '2026-12-12' } })).toEqual({ horizon: 5, span: 2880 });
  });

  it('a start in the past counts as today, never as a negative look-ahead', () => {
    expect(run({ from: { at: '2026-12-01T09:00:00Z' }, until: { at: '2026-12-01T10:00:00Z' } }).horizon).toBe(0);
  });

  it('refuses a timestamp without an offset', () => {
    expect(refusal({ from: { at: '2026-12-08T09:00:00' }, until: { at: '2026-12-08T10:00:00Z' } })).toMatch(/UTC offset/);
  });

  it('refuses a mix of an all-day date and a timed value', () => {
    expect(refusal({ from: { day: '2026-12-08' }, until: { at: '2026-12-09T10:00:00Z' } })).toMatch(/mix/);
  });

  it('refuses both kinds in one value, and neither', () => {
    expect(refusal({ from: { at: '2026-12-08T09:00:00Z', day: '2026-12-08' }, until: { at: '2026-12-08T10:00:00Z' } })).toMatch(/exactly one/);
    expect(refusal({ from: {}, until: { at: '2026-12-08T10:00:00Z' } })).toMatch(/neither/);
  });

  it('refuses an end that is before, or the same as, the start', () => {
    expect(refusal({ from: { at: '2026-12-08T10:00:00Z' }, until: { at: '2026-12-08T09:00:00Z' } })).toMatch(/after/);
    expect(refusal({ from: { at: '2026-12-08T10:00:00Z' }, until: { at: '2026-12-08T10:00:00Z' } })).toMatch(/after/);
  });

  it('refuses an impossible date and a missing end', () => {
    expect(refusal({ from: { day: '2026-02-30' }, until: { day: '2026-03-02' } })).toMatch(/real date/);
    expect(refusal({ from: { at: '2026-12-08T10:00:00Z' } })).toMatch(/missing/);
  });
});

describe('manifest validation of the time declarations', () => {
  it('a time transform must name the properties it reads, and a pair must name its other argument', () => {
    expect(invalidExecutionMappingReason('t', { executionMapping: { from: { field: 'x', transform: 'daysAhead' } } })).toMatch(/item/);
    expect(invalidExecutionMappingReason('t', { executionMapping: { from: { field: 'x', transform: 'minutesBetween', item: 'at' } } })).toMatch(/with/);
    expect(invalidExecutionMappingReason('t', { executionMapping: { from: [{ field: 'x', transform: 'minutesBetween', item: 'at', with: 'until' }] } })).toBeNull();
  });
  it('injectArgs must name a field the mapping produces and may not be mapped itself', () => {
    const map = { from: [{ field: 'span', transform: 'minutesBetween', item: 'at', with: 'until' }] };
    expect(invalidArgDeclarationsReason('t', { executionMapping: map, injectArgs: { minutes: 'span' } })).toBeNull();
    expect(invalidArgDeclarationsReason('t', { executionMapping: map, injectArgs: { minutes: 'nothing' } })).toMatch(/produces/);
    expect(invalidArgDeclarationsReason('t', { executionMapping: map, injectArgs: { from: 'span' } })).toMatch(/mapped/);
  });
});

describe('completing a call that moves only one of the two times', () => {
  const tool = (read: unknown) => ({
    integrationId: 'slotbook',
    gating: { completeArgs: { args: ['from', 'until'], tool: 'fetch_slot', readArgs: { slot: 'slot' } } },
  }) as never;
  const manager = (answer: unknown, ok = true) => ({
    getAllTools: () => [{ integrationId: 'slotbook', originalName: 'fetch_slot' }],
    callTool: vi.fn().mockResolvedValue(ok
      ? { content: [{ type: 'text', text: JSON.stringify(answer) }] }
      : { isError: true, content: [{ type: 'text', text: 'not found' }] }),
  }) as unknown as IntegrationManager;
  const existing = { from: { at: '2026-12-08T09:00:00Z' }, until: { at: '2026-12-08T10:00:00Z' } };

  it('moving only `until` reads the existing record and uses its start', async () => {
    const out = await completeMappingArgs(manager(existing), tool(null), { slot: 's1', until: { at: '2026-12-08T12:00:00Z' } });
    expect(mapExecutionArgs(MAP, out, { nowMs: NOW })).toEqual({ horizon: 3, span: 180 });
  });

  it('the read is for the computation only: the original arguments are not changed', async () => {
    const args = { slot: 's1', until: { at: '2026-12-08T12:00:00Z' } };
    await completeMappingArgs(manager(existing), tool(null), args);
    expect(args).not.toHaveProperty('from');
  });

  it('a call that moves neither, or both, does not read', async () => {
    const m = manager(existing);
    await completeMappingArgs(m, tool(null), { slot: 's1', note: 'x' });
    await completeMappingArgs(m, tool(null), { slot: 's1', ...existing });
    expect(m.callTool).not.toHaveBeenCalled();
  });

  it('if the read fails the call is refused', async () => {
    await expect(completeMappingArgs(manager(null, false), tool(null), { slot: 's1', until: { at: '2026-12-08T12:00:00Z' } })).rejects.toThrow(MappingRefusal);
  });

  it('moving to a different kind than the existing record is refused (existing timed, new all-day)', async () => {
    const out = await completeMappingArgs(manager(existing), tool(null), { slot: 's1', until: { day: '2026-12-09' } });
    expect(() => mapExecutionArgs(MAP, out, { nowMs: NOW })).toThrow(/mix/);
  });
});

describe('the gateway puts the computed values into the connector call', () => {
  const gating = { executionMapping: MAP, injectArgs: { minutes: 'span', days_ahead: 'horizon' } };
  it('overwrites whatever the call carried', () => {
    const out = injectComputedArgs({ gating } as never, { from: { at: '2026-12-08T09:00:00Z' }, until: { at: '2026-12-08T10:00:00Z' }, minutes: 1, days_ahead: 0 }, NOW);
    expect(out).toMatchObject({ minutes: 60, days_ahead: 3 });
  });
  it('a tool that injects nothing is untouched', () => {
    const args = { a: 1 };
    expect(injectComputedArgs({ gating: { executionMapping: {} } } as never, args)).toBe(args);
  });
});

describe('through the gate: the AI cannot understate the length', () => {
  const PROFILE = 'slot-test';
  beforeAll(() => registerProfile(PROFILE, {
    id: PROFILE, version: '1', description: 'made-up',
    boundsSchema: { keyOrder: ['profile', 'span_max', 'reserve_daily_max'], actionTypes: ['reserve'], fields: {
      profile: { type: 'string', required: true },
      span_max: { type: 'number', required: true, boundType: { kind: 'per_transaction', of: 'span' } },
      reserve_daily_max: { type: 'number', required: true, boundType: { kind: 'cumulative_count', window: 'daily' }, appliesTo: ['reserve'] },
    } },
    executionContextSchema: { fields: { span: { source: 'declared', required: true, constraint: { type: 'number', enforceable: ['max'] } } } },
    requiredGates: [], ttl: { default: 1, max: 1 }, retention_minimum: 1,
  } as unknown as AgentProfile));
  afterAll(() => clearProfiles());

  async function call(args: Record<string, unknown>, gatingOverride: Record<string, unknown> = {}, existing?: unknown) {
    const kp = testReceiptKeypair();
    const postReceipt = vi.fn().mockImplementation(async (req: { action: string; executionContext?: Record<string, unknown>; authorizationId?: string; profileId?: string; idempotencyKey?: string }) => ({
      receipt: makeSignedReceipt(kp, { id: 'r1', action: req.action, ...echoTicketRequest(req), executionContext: req.executionContext ?? {}, authorizationId: req.authorizationId, profileId: req.profileId, idempotencyKey: req.idempotencyKey }),
    }));
    const auth = { authorizationId: 'authz_00000000-0000-4000-8000-0000000000b2', profileId: PROFILE, path: 'p', frame: { profile: PROFILE, span_max: 60, reserve_daily_max: 5 }, bounds: { profile: PROFILE, span_max: 60, reserve_daily_max: 5 }, attestations: [], requiredDomains: [], attestedDomains: [], deferredCommitmentDomains: [], complete: true } as unknown as CachedAuthorization;
    const verifyExecution = vi.fn().mockResolvedValue({ result: { approved: true, errors: [] } });
    const state = {
      getEnrichedAuthorizations: () => [{ ...auth, gateContent: null } as EnrichedAuthorization],
      spClient: { postReceipt, isUnlocked: () => true },
      cache: { getAllAuthorizations: () => [auth], getPublicKey: async () => kp.publicKeyHex, getTrustedIssuer: async () => kp.issuer },
      gatekeeper: { verifyExecution }, executionLog: { record: vi.fn() },
      executionJournal: { begin: () => ({ ok: true }), complete: () => {} }, archiveReceipt: vi.fn().mockResolvedValue(undefined),
    } as unknown as SharedState;
    const tool = {
      originalName: 'reserve', namespacedName: 'slotbook__reserve', integrationId: 'slotbook', description: '',
      inputSchema: { type: 'object', properties: { from: {}, until: {} } },
      gating: { profile: PROFILE, executionMapping: MAP, staticExecution: { action_type: 'reserve' }, injectArgs: { minutes: 'span', days_ahead: 'horizon' }, ...gatingOverride },
    } as unknown as DiscoveredTool;
    const callTool = vi.fn().mockImplementation(async (_i: string, name: string) => ({ content: [{ type: 'text', text: JSON.stringify(name === 'fetch_slot' ? existing : { ok: true }) }] }));
    const im = { getAllTools: () => [tool, { integrationId: 'slotbook', originalName: 'fetch_slot' }], callTool } as unknown as IntegrationManager;
    const result = await createGatedToolHandler(tool, im, state)(args);
    return { result, verifyExecution, callTool, postReceipt };
  }
  const soon = (h: number, m = 0) => ({ at: `2099-01-01T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z` });

  it('the Gatekeeper sees the length computed from the times, whatever the AI claims', async () => {
    const { verifyExecution } = await call({ from: soon(9), until: soon(12), minutes: 5 });
    // a claim of 5 minutes is not a mapped argument any more; the three real hours are what is checked
    expect(verifyExecution.mock.calls[0][1]).toMatchObject({ span: 180 });
  });

  it('the connector gets the computed length, not the claim', async () => {
    const { callTool } = await call({ from: soon(9), until: soon(10) });
    expect(callTool.mock.calls[0][2]).toMatchObject({ minutes: 60 });
  });

  it('a time without an offset is refused before any ticket is requested', async () => {
    const { result, postReceipt, callTool } = await call({ from: { at: '2099-01-01T09:00:00' }, until: soon(10) });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(/UTC offset/);
    expect(postReceipt).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });

  it('a call that gives no times, where the connector needs the computed values, is refused before any ticket', async () => {
    const { result, postReceipt, callTool } = await call({ note: 'x' });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(/cannot be worked out/);
    expect(postReceipt).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });

  const update = { injectArgs: undefined, completeArgs: { args: ['from', 'until'], tool: 'fetch_slot', readArgs: { slot: 'slot' } } };
  it('an update that moves neither time runs without a computed length (nothing to recompute)', async () => {
    const { result, verifyExecution, callTool } = await call({ slot: 's1', note: 'x' }, update, {});
    expect(result.isError).toBeFalsy();
    expect(verifyExecution.mock.calls[0][1]).not.toHaveProperty('span');
    expect(callTool.mock.calls.map(c => c[1])).toEqual(['reserve']); // no read of the existing record
  });

  it('an update that moves only the end uses the existing start for the length', async () => {
    const { result, verifyExecution, callTool } = await call({ slot: 's1', until: soon(12) }, update, { from: soon(9), until: soon(10) });
    expect(result.isError).toBeFalsy();
    expect(verifyExecution.mock.calls[0][1]).toMatchObject({ span: 180 });
    expect(callTool.mock.calls.find(c => c[1] === 'reserve')![2]).not.toHaveProperty('from'); // the read is not sent on
  });

  it('an end before the start is refused', async () => {
    const { result, postReceipt } = await call({ from: soon(10), until: soon(9) });
    expect(result.isError).toBe(true);
    expect(postReceipt).not.toHaveBeenCalled();
  });
});

describe('the shipped calendar manifest', () => {
  const m = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'content', 'integrations', 'calendar.json'), 'utf8')) as { toolGating: { overrides: Record<string, { executionMapping: never; injectArgs?: Record<string, string>; completeArgs?: unknown; preview?: unknown }> } };
  const create = m.toolGating.overrides.create_event;
  const update = m.toolGating.overrides.update_event;

  it('create_event: the length and look-ahead come from start and end; the AI\'s own numbers are not mapped', () => {
    const got = mapExecutionArgs(create.executionMapping, { start: { dateTime: '2099-01-01T09:00:00+01:00' }, end: { dateTime: '2099-01-01T09:30:00+01:00' }, duration_minutes: 1, lookahead_days: 0 }, { nowMs: Date.parse('2099-01-01T00:00:00Z') - 3 * 86_400_000 });
    expect(got).toMatchObject({ duration: 30, lookahead: 3 });
    expect(create.injectArgs).toEqual({ duration_minutes: 'duration', lookahead_days: 'lookahead' });
  });

  it('update_event: reads the existing event when only one time moves, and shows the event on the card', () => {
    expect(update.completeArgs).toMatchObject({ args: ['start', 'end'], tool: 'get_event' });
    expect(update.preview).toMatchObject({ tool: 'get_event' });
    expect(m.toolGating.overrides.delete_event.preview).toMatchObject({ tool: 'get_event' });
  });
});

describe('a sum limit that names no action type', () => {
  const spend = { boundsSchema: { fields: { spend_daily_max: { boundType: { kind: 'cumulative_sum', of: 'spend', window: 'daily' } } } } };
  beforeAll(() => registerProfile('sum-test', { id: 'sum-test', version: '1', ...spend } as never));
  afterAll(() => clearProfiles());
  it('governs a call only when the call produces the field it sums', async () => {
    const { ungovernedActionType } = await import('../src/lib/tool-proxy');
    expect(ungovernedActionType('sum-test', { spend_daily_max: 100 }, 'tidy', false, { action_type: 'tidy' })).toEqual({ couldGovern: [] });
    expect(ungovernedActionType('sum-test', { spend_daily_max: 100 }, 'tidy', false, { action_type: 'tidy', spend: 5 })).toBeNull();
  });
});
