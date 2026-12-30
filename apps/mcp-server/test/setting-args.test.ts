/**
 * `settingArgs`: a write argument whose value the person sets once in the
 * connector's settings, never the AI (setting-args.ts).
 *
 *  - loader: the declaration is validated strictly (write tools only, a text
 *    settings field, no argument another declaration already owns);
 *  - the gateway puts the setting into the call, replacing nothing the AI may
 *    choose: an AI value that differs is refused, an empty or malformed
 *    setting is refused, before any mandate, proposal or ticket;
 *  - the value from the setting is what the proposal carries, what the ticket's
 *    content hash covers and what the connector receives.
 *
 * Driven through the real `createGatedToolHandler` with a MADE-UP "venue"
 * profile and manifest — nothing here depends on a shipped connector, except
 * the last block, which reads the shipped manifests.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { registerProfile, clearProfiles, type AgentProfile } from '@hap/core';
import { createGatedToolHandler } from '../src/lib/tool-proxy';
import { computeContentBinding } from '../src/lib/content-binding';
import { classifySealedArgs } from '../src/lib/sealed-args';
import { applySettingArgs, settingFormatProblem, settingArgsRefusalText } from '../src/lib/setting-args';
import { settingFormatProblem as savedFormatProblem } from '../../control-plane/src/lib/setting-format';
import { invalidManifestSettingArgsReason, loadManifests } from '../src/lib/manifest-loader';
import { withSettingLabels, withoutBlockedArgs } from '../src/lib/integration-manager';
import type { SharedState, EnrichedAuthorization } from '../src/lib/shared-state';
import type { CachedAuthorization } from '../src/lib/attestation-cache';
import type { IntegrationManager, DiscoveredTool } from '../src/lib/integration-manager';
import { testReceiptKeypair, makeSignedReceipt, echoTicketRequest } from './helpers/real-receipt';

const PROFILE_ID = 'venue-setting-test@1';
const PROFILE = {
  id: PROFILE_ID,
  name: 'Venue',
  version: '1',
  description: 'made-up profile: the whole payload is bound',
  boundsSchema: {
    keyOrder: ['profile', 'book_daily_max'],
    actionTypes: ['book'],
    fields: {
      profile: { type: 'string', required: true },
      book_daily_max: { type: 'number', required: false, boundType: { kind: 'cumulative_count', window: 'daily' }, appliesTo: ['book'] },
    },
  },
  scopeSchema: { keyOrder: [], fields: {} },
  executionContextSchema: { fields: {} },
  requiredGates: [],
  ttl: { default: 3600, max: 3600 },
  retention_minimum: 1,
  content_binding: { version: '1', kind: 'jcs' },
} as unknown as AgentProfile;

const FIELDS = [
  { key: 'token', label: 'Token', type: 'password' },
  { key: 'returnPage', label: 'Page after booking', type: 'text', format: 'https-url', optional: true, hint: 'Where the guest lands.' },
  { key: 'plain', label: 'Plain', type: 'text' },
];

const OVERRIDE = {
  summary: 'Booking',
  executionMapping: {},
  staticExecution: { action_type: 'book' },
  settingArgs: { return_url: 'returnPage' },
};

const manifestOf = (override: Record<string, unknown>, fields: unknown[] = FIELDS) => ({
  credentials: { fields, envMapping: {} },
  toolGating: { default: { executionMapping: {} }, overrides: { book_room: override } },
}) as never;

// A real manifest for "venue", loaded by the real loader: the gate reads the
// setting's label and format from it.
beforeAll(() => {
  registerProfile(PROFILE_ID, PROFILE);
  const dir = mkdtempSync(join(tmpdir(), 'setting-args-'));
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ integrations: { venue: 'venue.json' } }));
  writeFileSync(join(dir, 'venue.json'), JSON.stringify({
    id: 'venue', name: 'Venue', version: '1.0.0', description: 'made up', icon: 'x', profile: PROFILE_ID,
    mcp: { command: 'venue-mcp', args: [] },
    credentials: { fields: FIELDS, envMapping: { VENUE_TOKEN: 'token' } },
    oauth: null,
    toolGating: { default: { executionMapping: {} }, overrides: { book_room: OVERRIDE } },
  }));
  expect(loadManifests(dir)).toBe(1);
});
beforeEach(() => registerProfile(PROFILE_ID, PROFILE));
afterEach(() => clearProfiles());

describe('loader: settingArgs is validated strictly', () => {
  it('accepts a write tool naming a text settings field', () => {
    expect(invalidManifestSettingArgsReason(manifestOf(OVERRIDE))).toBeNull();
  });
  it.each([
    ['not an object', { settingArgs: ['return_url'] }, /must be a non-empty object/],
    ['empty', { settingArgs: {} }, /must be a non-empty object/],
    ['on a read tool', { category: 'read', settingArgs: { return_url: 'returnPage' } }, /write tools only/],
    ['on a disabled tool', { category: 'disabled', settingArgs: { return_url: 'returnPage' } }, /write tools only/],
    ['an unknown field', { settingArgs: { return_url: 'nope' } }, /not a credentials field/],
    ['a secret field', { settingArgs: { return_url: 'token' } }, /not a text field/],
    ['a blocked argument', { blockedArgs: ['return_url'], settingArgs: { return_url: 'returnPage' } }, /blocked/],
    ['a mapped argument', { executionMapping: { return_url: 'x' }, settingArgs: { return_url: 'returnPage' } }, /mapped/],
    ['an injected argument', { injectArgs: { return_url: 'x' }, settingArgs: { return_url: 'returnPage' } }, /injected/],
    ['a defaulted argument', { argDefaults: { return_url: 'https://a.example' }, settingArgs: { return_url: 'returnPage' } }, /defaulted/],
    ['a not-content argument', { nonContentArgs: ['return_url'], settingArgs: { return_url: 'returnPage' } }, /not content/],
    ['a gateway-owned argument', { settingArgs: { _source: 'returnPage' } }, /owned by the gateway/],
  ])('refuses %s', (_name, extra, reason) => {
    expect(invalidManifestSettingArgsReason(manifestOf({ ...OVERRIDE, ...extra }))).toMatch(reason);
  });
  it('refuses an unknown format, a format on a secret field and a blank hint', () => {
    expect(invalidManifestSettingArgsReason(manifestOf(OVERRIDE, [{ key: 'returnPage', label: 'P', type: 'text', format: 'url' }])))
      .toMatch(/format must be one of https-url/);
    expect(invalidManifestSettingArgsReason(manifestOf(OVERRIDE, [{ key: 'returnPage', label: 'P', type: 'text' }, { key: 't', label: 'T', type: 'password', format: 'https-url' }])))
      .toMatch(/text fields only/);
    expect(invalidManifestSettingArgsReason(manifestOf(OVERRIDE, [{ key: 'returnPage', label: 'P', type: 'text', hint: ' ' }])))
      .toMatch(/hint must be a non-empty string/);
  });
});

describe('https-url format', () => {
  it.each([
    ['https://shop.example/thanks', null],
    ['https://shop.example', null],
    ['http://shop.example/thanks', 'is not an https:// address'],
    ['javascript:alert(1)', 'is not an https:// address'],
    ['shop.example/thanks', 'is not a web address'],
    ['https://user:pw@shop.example/', 'contains a user name or password'],
    ['https://user@shop.example/', 'contains a user name or password'],
  ])('%s → %s', (value, problem) => {
    expect(settingFormatProblem('https-url', value)).toBe(problem);
    // The control plane checks the same rule when the person saves the setting (its own copy): kept in step.
    expect(savedFormatProblem('https-url', value)).toBe(problem);
  });
});

describe('applySettingArgs', () => {
  const info = { returnPage: { label: 'Page after booking', format: 'https-url' } };
  const decl = { return_url: 'returnPage' };
  const set = { returnPage: 'https://shop.example/thanks' };

  it('fills an omitted argument from the setting, without touching the input', () => {
    const args = { room: 'r1' };
    expect(applySettingArgs(decl, set, info, args)).toEqual({ ok: true, args: { room: 'r1', return_url: 'https://shop.example/thanks' } });
    expect(args).toEqual({ room: 'r1' });
  });
  it.each([null, '', '  '])('treats %j from the AI as omitted', v => {
    expect(applySettingArgs(decl, set, info, { return_url: v })).toEqual({ ok: true, args: { return_url: 'https://shop.example/thanks' } });
  });
  it('accepts the same value from the AI', () => {
    expect(applySettingArgs(decl, set, info, { return_url: 'https://shop.example/thanks' }).ok).toBe(true);
  });
  it('refuses a different value from the AI', () => {
    expect(applySettingArgs(decl, set, info, { return_url: 'https://evil.example/' }))
      .toEqual({ ok: false, reason: 'differs', arg: 'return_url', label: 'Page after booking' });
    expect(applySettingArgs(decl, set, info, { return_url: { href: 'https://shop.example/thanks' } }).ok).toBe(false);
  });
  it('refuses when the setting is empty or no settings are known', () => {
    expect(applySettingArgs(decl, { returnPage: ' ' }, info, {})).toMatchObject({ ok: false, reason: 'unset' });
    expect(applySettingArgs(decl, undefined, info, {})).toMatchObject({ ok: false, reason: 'unset' });
  });
  it('refuses a stored value that does not match the format (fail closed even if it got stored)', () => {
    expect(applySettingArgs(decl, { returnPage: 'http://shop.example' }, info, {}))
      .toMatchObject({ ok: false, reason: 'invalid', problem: 'is not an https:// address' });
  });
  it('the refusal names the argument and the setting, never a value', () => {
    const text = settingArgsRefusalText('venue__book_room', { ok: false, reason: 'differs', arg: 'return_url', label: 'Page after booking' });
    expect(text).toContain('"return_url"');
    expect(text).toContain('"Page after booking"');
    expect(text).toContain('Nothing ran and no ticket was requested.');
  });
});

describe('schema, sealed-args and card label', () => {
  it('the argument is removed from what the AI sees, required or not', () => {
    const schema = { type: 'object', properties: { room: {}, return_url: {} }, required: ['room', 'return_url'] };
    expect(withoutBlockedArgs(schema, Object.keys(OVERRIDE.settingArgs))).toEqual({ type: 'object', properties: { room: {} }, required: ['room'] });
  });
  it('under a field binding, the setting argument is a declared reference, not an unsealed one', () => {
    const c = classifySealedArgs({ staticExecution: { action_type: 'book' }, settingArgs: { return_url: 'returnPage' } },
      { version: '2', kind: 'jcs', fields: ['room'], appliesTo: ['book'] } as never);
    expect(c.classes.get('return_url')).toBe('reference');
  });
  it('the card labels the argument with the setting\'s label, listed after the schema\'s own arguments', () => {
    const view = withSettingLabels(undefined, { return_url: 'returnPage' }, FIELDS, { properties: { room: {}, guest: {} } });
    expect(view).toEqual({ room: {}, guest: {}, return_url: { label: 'Page after booking' } });
    expect(Object.keys(view!)).toEqual(['room', 'guest', 'return_url']);
    // the manifest's own label wins
    expect(withSettingLabels({ return_url: { label: 'Own' } }, { return_url: 'returnPage' }, FIELDS)).toEqual({ return_url: { label: 'Own' } });
  });
});

// ─── Through the real write path ─────────────────────────────────────────────

function tool(): DiscoveredTool {
  return {
    originalName: 'book_room',
    namespacedName: 'venue__book_room',
    integrationId: 'venue',
    description: '',
    inputSchema: { type: 'object', properties: { room: {} } },
    gating: { profile: PROFILE_ID, executionMapping: {}, staticExecution: { action_type: 'book' }, settingArgs: { return_url: 'returnPage' } },
  } as unknown as DiscoveredTool;
}

function auth(review = false): EnrichedAuthorization {
  const bounds = { profile: PROFILE_ID, book_daily_max: 5 };
  return {
    authorizationId: 'authz_00000000-0000-4000-8000-0000000sett1',
    profileId: PROFILE_ID,
    path: 'venue-routine',
    frame: bounds,
    bounds,
    context: {},
    attestations: [],
    requiredDomains: [],
    attestedDomains: [],
    deferredCommitmentDomains: review ? ['owner'] : [],
    complete: true,
    gateContent: null,
  } as unknown as EnrichedAuthorization;
}

async function call(settings: Record<string, string> | undefined, args: Record<string, unknown>, review = false) {
  const t = tool();
  const a = auth(review);
  const kp = testReceiptKeypair();
  const postReceipt = vi.fn().mockImplementation(async (req: Record<string, unknown> & { action: string; executionContext?: Record<string, unknown> }) => ({
    receipt: makeSignedReceipt(kp, {
      id: 'rcpt-venue-setting', action: req.action, ...echoTicketRequest(req as never), executionContext: req.executionContext ?? {},
      authorizationId: req.authorizationId, profileId: req.profileId, idempotencyKey: req.idempotencyKey,
      ...(req.contentHash ? { contentHash: req.contentHash, contentBinding: req.contentBinding } : {}),
    } as never),
  }));
  const submitProposal = vi.fn().mockResolvedValue({ proposal: { id: 'prop-venue-setting' }, unreadableFor: [] });
  const recorded: Array<Record<string, unknown>> = [];
  const verifyExecution = vi.fn().mockResolvedValue({ result: { approved: true, errors: [] }, authorization: a });
  const state = {
    getEnrichedAuthorizations: () => [a],
    spClient: { postReceipt, submitProposal, isUnlocked: () => true },
    cache: { getAllAuthorizations: () => [a as unknown as CachedAuthorization], getPublicKey: async () => kp.publicKeyHex, getTrustedIssuer: async () => kp.issuer },
    gatekeeper: { verifyExecution },
    executionLog: { record: vi.fn() },
    executionJournal: { begin: () => ({ ok: true }), complete: () => {} },
    archiveReceipt: vi.fn().mockResolvedValue(undefined),
    denialLog: { record: (r: Record<string, unknown>) => recorded.push(r) },
  } as unknown as SharedState;
  const callTool = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: '{"ok":true}' }] });
  const im = { getAllTools: () => [t], callTool, connectorSettings: () => settings, isBuiltin: () => false } as unknown as IntegrationManager;
  const result = await createGatedToolHandler(t, im, state)(args);
  return { t, result, text: (result.content[0] as { text: string }).text, verifyExecution, postReceipt, submitProposal, callTool, recorded };
}

const PAGE = 'https://shop.example/thanks';

describe('the write path', () => {
  it('automatic: the connector receives the setting, and the ticket\'s content hash covers it', async () => {
    const r = await call({ returnPage: PAGE }, { room: 'r1' });
    expect(r.result.isError).toBeFalsy();
    expect(r.callTool).toHaveBeenCalledOnce();
    expect((r.callTool.mock.calls[0][2] as Record<string, unknown>).return_url).toBe(PAGE);
    const req = r.postReceipt.mock.calls[0][0] as { contentHash?: string };
    const expected = computeContentBinding(PROFILE_ID, r.t, { room: 'r1', return_url: PAGE }, 'book');
    expect(req.contentHash).toBeDefined();
    expect(req.contentHash).toBe(expected?.contentHash);
    expect(req.contentHash).not.toBe(computeContentBinding(PROFILE_ID, r.t, { room: 'r1' }, 'book')?.contentHash);
  });

  it('review: the proposal the person approves carries the setting', async () => {
    const r = await call({ returnPage: PAGE }, { room: 'r1' }, true);
    expect(r.submitProposal).toHaveBeenCalledOnce();
    expect((r.submitProposal.mock.calls[0][0] as { toolArgs: Record<string, unknown> }).toolArgs).toEqual({ room: 'r1', return_url: PAGE });
    expect(r.callTool).not.toHaveBeenCalled();
  });

  it('the same value from the AI runs', async () => {
    const r = await call({ returnPage: PAGE }, { room: 'r1', return_url: PAGE });
    expect(r.result.isError).toBeFalsy();
    expect((r.callTool.mock.calls[0][2] as Record<string, unknown>).return_url).toBe(PAGE);
  });

  it.each([
    ['a different value from the AI', { returnPage: PAGE }, { room: 'r1', return_url: 'https://evil.example/' }, 'SETTING_ARG', /Call it again without "return_url"/],
    ['an empty setting', { returnPage: '' }, { room: 'r1' }, 'SETTING_MISSING', /"Page after booking" is empty/],
    ['no settings at all', undefined, { room: 'r1' }, 'SETTING_MISSING', /"Page after booking" is empty/],
    ['a stored http address', { returnPage: 'http://shop.example/' }, { room: 'r1' }, 'SETTING_MISSING', /"Page after booking" is not an https:\/\/ address/],
  ] as const)('%s is refused before any check, proposal or ticket', async (_n, settings, args, code, text) => {
    const r = await call(settings as Record<string, string> | undefined, { ...args }, true);
    expect(r.result.isError).toBe(true);
    expect(r.text).toMatch(text);
    expect(r.text).toContain('Nothing ran and no ticket was requested.');
    expect(r.verifyExecution).not.toHaveBeenCalled();
    expect(r.postReceipt).not.toHaveBeenCalled();
    expect(r.submitProposal).not.toHaveBeenCalled();
    expect(r.callTool).not.toHaveBeenCalled();
    expect(r.recorded).toEqual([expect.objectContaining({ code, field: 'return_url', who: 'gateway' })]);
  });
});

describe('the shipped payment manifest', () => {
  const ROOT = join(import.meta.dirname, '..', '..', '..');
  const mollie = JSON.parse(readFileSync(join(ROOT, 'content', 'integrations', 'mollie.json'), 'utf8'));
  it('CreatePayment takes redirect_url only from the person\'s setting', () => {
    const o = mollie.toolGating.overrides.CreatePayment;
    expect(o.settingArgs).toEqual({ redirect_url: 'redirectUrl' });
    expect(o.blockedArgs).not.toContain('redirect_url');
  });
  it('CreatePaymentLink keeps redirect_url blocked: the payment provider shows its own page, no setting needed', () => {
    const o = mollie.toolGating.overrides.CreatePaymentLink;
    expect(o.blockedArgs).toContain('redirect_url');
    expect(o.settingArgs).toBeUndefined();
  });
  it('the setting is a text field checked as an https address', () => {
    const f = mollie.credentials.fields.find((x: { key: string }) => x.key === 'redirectUrl');
    expect(f).toMatchObject({ type: 'text', format: 'https-url' });
    expect(invalidManifestSettingArgsReason(mollie)).toBeNull();
  });
});
