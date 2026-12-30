/**
 * R3-1 (Fable review of #407): the owner's own card reads only once this gateway's submission record exists
 * (card-reads-here.ts). The record must therefore follow the filing with no connector read in between: a card opened
 * while the AU4 snapshot read ran (the proposal already on the Authority Server, no record here yet) said "not available
 * on this computer" for the owner's own request. The snapshot read does not need the proposal id, so it runs before the
 * filing; the record still carries its hash.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerProfile, clearProfiles } from '@hap/core';
import { createGatedToolHandler } from '../src/lib/tool-proxy';
import { loadManifests } from '../src/lib/manifest-loader';
import type { DiscoveredTool } from '../src/lib/integration-manager';
import { reviewHarness } from './helpers/review-harness';

const PROFILE_ID = 'github.com/humanagencyprotocol/hap-profiles/record-first-test@0.1';
let dir: string;

beforeAll(() => {
  registerProfile(PROFILE_ID, {
    id: PROFILE_ID, version: '0.1', description: 'test', executionContextSchema: { fields: {} },
    boundsSchema: { keyOrder: ['profile', 'link_daily_max'], actionTypes: ['link'], fields: {
      profile: { type: 'string', required: true },
      link_daily_max: { type: 'number', required: true, boundType: { kind: 'cumulative_count', window: 'daily' }, appliesTo: ['link'] },
    } },
    requiredGates: [], ttl: { default: 1, max: 1 }, retention_minimum: 1,
  } as never);
  registerProfile('record-first-test', { id: PROFILE_ID } as never);
  dir = mkdtempSync(join(tmpdir(), 'hap-record-first-'));
  mkdirSync(join(dir, 'pay'));
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ integrations: { pay: 'pay/manifest.json' } }));
  writeFileSync(join(dir, 'pay/manifest.json'), JSON.stringify({
    id: 'pay', name: 'Payments', version: '1', description: 'test', icon: 'x', profile: 'record-first-test',
    mcp: { command: 'node', args: [] }, credentials: { fields: [], envMapping: {} }, oauth: null,
    toolGating: {
      default: { executionMapping: {}, staticExecution: {} },
      overrides: {
        get_invoice: { category: 'read', internal: true },
        // a declared preview with no `version`: the AU4 snapshot read runs for this tool
        create_payment_link: { executionMapping: {}, staticExecution: { action_type: 'link' }, preview: { tool: 'get_invoice', args: { id: 'invoice_id' } } },
      },
    },
  }));
  expect(loadManifests(dir)).toBe(1);
});

afterAll(() => { clearProfiles(); rmSync(dir, { recursive: true, force: true }); });

const TOOL: DiscoveredTool = {
  originalName: 'create_payment_link', namespacedName: 'pay__create_payment_link', integrationId: 'pay',
  description: '', inputSchema: { type: 'object' },
  gating: { profile: 'record-first-test', executionMapping: {}, staticExecution: { action_type: 'link' } } as unknown as DiscoveredTool['gating'],
};
const READ: DiscoveredTool = { ...TOOL, originalName: 'get_invoice', namespacedName: 'pay__get_invoice', gating: null } as DiscoveredTool;

describe('a filed proposal is recorded here before any further connector read (R3-1)', () => {
  it('no read between the filing and the record; the record keeps the snapshot hash', async () => {
    const events: string[] = [];
    const h = reviewHarness(PROFILE_ID, [TOOL, READ], (tool) => {
      if (tool !== 'get_invoice') return undefined;
      events.push('read');
      return { id: 'inv-1', gross: 1080 };
    });
    h.submitProposal.mockImplementation(async () => { events.push('file'); return { proposal: { id: 'prop-1' }, unreadableFor: [] }; });
    const record = (h.state.proposalSubmissions as unknown as { record: import('vitest').Mock }).record;
    record.mockImplementation(() => { events.push('record'); });

    await createGatedToolHandler(TOOL, h.im, h.state)({ invoice_id: 'inv-1', amount: 1080, currency: 'EUR' });

    expect(events.slice(events.indexOf('file'))).toEqual(['file', 'record']);
    expect(events).toContain('read');
    expect(record.mock.calls[0][0].previewHash).toMatch(/^sha256:/);
  });
});
