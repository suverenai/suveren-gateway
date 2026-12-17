/**
 * A read adapter that sets `ageField` must apply the read window somewhere:
 * the loader refuses a manifest that does not (one predicate, shared by the
 * loader and this test), every shipped manifest passes it, and the mail
 * connector's get_attachment is checked against the message date through the
 * real read path.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { registerProfile, clearProfiles, type AgentProfile } from '@hap/core';
import { invalidManifestAgeEnforcementReason, manifestRefusalReason, type IntegrationManifest } from '../src/lib/manifest-loader';
import { createGatedToolHandler, connectorErrorAnswer, CONNECTOR_ERROR_TEXT_MAX } from '../src/lib/tool-proxy';
import type { SharedState, EnrichedAuthorization } from '../src/lib/shared-state';
import type { CachedAuthorization } from '../src/lib/attestation-cache';
import type { IntegrationManager, DiscoveredTool } from '../src/lib/integration-manager';

const DIR = join(import.meta.dirname, '..', '..', '..', 'content', 'integrations');

function m(read: Record<string, unknown>) {
  return { toolGating: { overrides: { some_tool: { category: 'read', read } } } } as unknown as Pick<IntegrationManifest, 'toolGating'>;
}

describe('invalidManifestAgeEnforcementReason', () => {
  it('refuses ageField alone', () => {
    expect(invalidManifestAgeEnforcementReason(m({ ageField: 'read_age_days' }))).toMatch(/"some_tool".*ageField.*nothing applies/);
  });
  it('refuses ageConstraint without queryArg (the clause has nowhere to go)', () => {
    expect(invalidManifestAgeEnforcementReason(m({ ageField: 'x', ageConstraint: 'newer_than:{days}d' }))).not.toBeNull();
  });
  it('refuses an empty resultDatePath', () => {
    expect(invalidManifestAgeEnforcementReason(m({ ageField: 'x', resultDatePath: [] }))).not.toBeNull();
    expect(invalidManifestAgeEnforcementReason(m({ ageField: 'x', resultDatePath: '' }))).not.toBeNull();
  });
  it('accepts each enforcement point', () => {
    expect(invalidManifestAgeEnforcementReason(m({ ageField: 'x', ageFloorArg: 'timeMin' }))).toBeNull();
    expect(invalidManifestAgeEnforcementReason(m({ ageField: 'x', queryArg: 'q', ageConstraint: 'newer_than:{days}d' }))).toBeNull();
    expect(invalidManifestAgeEnforcementReason(m({ ageField: 'x', resultDatePath: 'received_at' }))).toBeNull();
    expect(invalidManifestAgeEnforcementReason(m({ ageField: 'x', resultDatePath: ['start.dateTime', 'start.date'] }))).toBeNull();
  });
  it('ignores a read adapter without ageField, and non-read tools', () => {
    expect(invalidManifestAgeEnforcementReason(m({ queryArg: 'q' }))).toBeNull();
    expect(invalidManifestAgeEnforcementReason({ toolGating: { overrides: { t: { executionMapping: {} } } } } as never)).toBeNull();
  });
  it('is part of the load-time refusal (manifestRefusalReason)', () => {
    const manifest = {
      id: 'x', name: 'x', version: '1.0.0', profile: 'x', toolGating: m({ ageField: 'x' }).toolGating,
    } as unknown as IntegrationManifest;
    expect(manifestRefusalReason(manifest, [])).toMatch(/nothing applies the read window/);
  });
});

describe('every shipped manifest', () => {
  const files = readdirSync(DIR).filter(f => f.endsWith('.json') && f !== 'index.json');
  it('finds the shipped manifests', () => expect(files.length).toBeGreaterThan(5));
  for (const f of files) {
    it(`${f} passes the age-enforcement rule`, () => {
      const manifest = JSON.parse(readFileSync(join(DIR, f), 'utf8'));
      expect(invalidManifestAgeEnforcementReason(manifest)).toBeNull();
    });
  }
});

describe('mail.json get_attachment', () => {
  const mail = JSON.parse(readFileSync(join(DIR, 'mail.json'), 'utf8')) as { toolGating: { overrides: Record<string, Record<string, any>> } };
  const SHORT = 'email-attachment-age-test';
  const PROFILE: AgentProfile = {
    id: SHORT, version: '1', description: 'test mirror of the email profile read bounds',
    boundsSchema: {
      keyOrder: ['profile', 'read_access', 'read_max_age_days'],
      fields: {
        profile: { type: 'string', required: true },
        read_access: { type: 'string', required: true, boundType: { kind: 'enum', values: ['unlimited', 'none'] } },
        read_max_age_days: { type: 'number', required: false, boundType: { kind: 'per_transaction', of: 'read_age_days' } },
      },
    },
    executionContextSchema: { fields: {} }, requiredGates: [], ttl: { default: 1, max: 1 }, retention_minimum: 1,
  };
  beforeAll(() => registerProfile(SHORT, PROFILE));
  afterAll(() => clearProfiles());

  it('declares where the date is', () => {
    expect(mail.toolGating.overrides.get_attachment.read.resultDatePath).toBe('received_at');
  });

  function run(payload: Record<string, unknown>, isError = false) {
    const o = mail.toolGating.overrides.get_attachment;
    const tool = {
      originalName: 'get_attachment', namespacedName: 'mail__get_attachment', integrationId: 'mail', description: '',
      inputSchema: { type: 'object', properties: {} },
      gating: { profile: SHORT, executionMapping: {}, category: o.category, boundField: o.boundField, requiredValue: o.requiredValue, read: o.read },
    } as unknown as DiscoveredTool;
    const callTool = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: JSON.stringify(payload) }], ...(isError ? { isError: true } : {}) });
    const im = { getAllTools: () => [tool], callTool, getReadAgeDays: () => null } as unknown as IntegrationManager;
    const bounds = { profile: SHORT, read_access: 'unlimited', read_max_age_days: 30 };
    const auth = { authorizationId: 'authz_00000000-0000-4000-8000-0000000000a1', profileId: SHORT, path: 'email', frame: bounds, bounds,
      attestations: [], requiredDomains: [], attestedDomains: [], deferredCommitmentDomains: [], complete: true } as unknown as CachedAuthorization;
    const state = { getEnrichedAuthorizations: () => [{ ...auth, gateContent: null } as EnrichedAuthorization],
      spClient: { isUnlocked: () => true }, asVersionRefusal: undefined } as unknown as SharedState;
    return createGatedToolHandler(tool, im, state)({ message_id: 'm1', index: 0 });
  }
  const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
  const file = { message_id: 'm1', filename: 'a.pdf', contentType: 'application/pdf', size: 3, sha256: 'x', contentBase64: 'QUJD' };

  it('returns the file of a message inside the window', async () => {
    const r = await run({ ...file, received_at: daysAgo(2) });
    expect(r.isError).toBeFalsy();
    expect((r.content[0] as { text: string }).text).toContain('QUJD');
  });
  it('refuses the file of a message older than the window, without returning it', async () => {
    const r = await run({ ...file, received_at: daysAgo(90) });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).not.toContain('QUJD');
  });
  it('passes a connector error on as the error it is, not as "older than the window"', async () => {
    const r = await run({ message: 'Unknown message id: nope' }, true);
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain('Unknown message id');
    expect(JSON.stringify(r)).not.toMatch(/read window|Read blocked/);
  });
  it('passes on only a short cut of a long connector error, never the whole answer', async () => {
    const big = 'E'.repeat(5_000_000);
    const r = await run({ message: big, contentBase64: 'QUJD' }, true);
    expect(r.isError).toBe(true);
    const text = (r.content[0] as { text: string }).text;
    expect(text.length).toBeLessThan(CONNECTOR_ERROR_TEXT_MAX + 20);
    expect(r.content).toHaveLength(1);
    expect(text).not.toContain('QUJD');
  });
  it('connectorErrorAnswer: text only, one item, tolerant of odd shapes', () => {
    expect(connectorErrorAnswer({ content: [{ type: 'image', data: 'x' }, { type: 'text', text: 'bad index' }], structuredContent: { a: 1 } }))
      .toEqual({ content: [{ type: 'text', text: 'bad index' }], isError: true });
    expect(connectorErrorAnswer(undefined).isError).toBe(true);
    expect(connectorErrorAnswer({ content: [] }).content).toHaveLength(1);
  });
  it('refuses an answer without a date (an older connector version)', async () => {
    const r = await run(file);
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).not.toContain('QUJD');
  });
});
