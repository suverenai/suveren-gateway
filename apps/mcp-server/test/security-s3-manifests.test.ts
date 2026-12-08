/**
 * Security plan 0.52.0, workstream S3: what the shipped connector manifests
 * must refuse, read straight from content/integrations (the shipped data).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createGatedToolHandler } from '../src/lib/tool-proxy';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const manifest = (id: string) => JSON.parse(readFileSync(join(ROOT, 'content', 'integrations', `${id}.json`), 'utf8'));
const tool = (id: string, name: string) => manifest(id).toolGating.overrides[name];

describe('A3: a LinkedIn image comes from no web address and no local path the AI names', () => {
  it('create_image_post is switched off until images travel as sealed files', () => {
    expect(tool('linkedin', 'create_image_post').category).toBe('disabled');
  });
  it('and says why, in the manifest', () => {
    expect(tool('linkedin', 'create_image_post')._reason).toBe('Image posts are switched off for now, for safety.');
  });
});

describe('A7: Mollie payment creation takes no webhook and no free extra fields', () => {
  // The connector's real arguments (from its tool list): sequenceType, mandateId and customerId
  // are reachable only through `extra_fields`.
  it.each(['CreatePayment', 'CreatePaymentLink'])('%s blocks extra_fields and webhook_url', t => {
    expect(tool('mollie', t).blockedArgs).toEqual(expect.arrayContaining(['extra_fields', 'webhook_url']));
  });
  it('CreatePaymentLink also blocks redirect_url and reusable (a reusable link is paid many times, only the first counts)', () => {
    expect(tool('mollie', 'CreatePaymentLink').blockedArgs).toEqual(expect.arrayContaining(['redirect_url', 'reusable']));
    expect(tool('mollie', 'CreatePaymentLink').settingArgs).toBeUndefined();
  });
  // 2026-12-08: where the customer lands after a single payment is a fixed setting the person makes once; the AI never sets it.
  it('CreatePayment takes redirect_url from the person\'s setting, never from the AI', () => {
    expect(tool('mollie', 'CreatePayment').settingArgs).toEqual({ redirect_url: 'redirectUrl' });
    expect(tool('mollie', 'CreatePayment').blockedArgs).not.toContain('redirect_url');
  });
});

describe('the gate refuses a call that carries a blocked argument, built from the shipped manifest', () => {
  const explode = new Proxy({}, { get() { throw new Error('guard did not short-circuit'); } });
  const recorded: Array<Record<string, unknown>> = [];
  const recordOnly = new Proxy({ denialLog: { record: (r: Record<string, unknown>) => recorded.push(r) } }, {
    get(t, k) { if (k in t) return (t as Record<string | symbol, unknown>)[k]; throw new Error('guard did not short-circuit'); },
  });
  const handlerFor = (id: string, name: string) => createGatedToolHandler({
    namespacedName: `${id}__${name}`, originalName: name, integrationId: id, description: '', inputSchema: {},
    gating: { profile: manifest(id).profile, executionMapping: {}, blockedArgs: tool(id, name).blockedArgs },
  } as unknown as Parameters<typeof createGatedToolHandler>[0], explode as never, recordOnly as never);

  it.each([
    ['mollie', 'CreatePaymentLink', { amount: '5.00', currency: 'EUR', description: 'x', reusable: true }, 'reusable'],
    ['mollie', 'CreatePayment', { amount: '5.00', currency: 'EUR', description: 'x', redirect_url: 'https://a.example', extra_fields: { sequenceType: 'recurring' } }, 'extra_fields'],
  ] as const)('%s.%s with a blocked argument is refused before any ticket work', async (id, name, args, bad) => {
    recorded.length = 0;
    const result = await handlerFor(id, name)({ ...args });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/refused/i);
    expect(result.content[0].text).toContain(`"${bad}"`);
    expect(recorded).toEqual([expect.objectContaining({ code: 'BLOCKED_ARG' })]);
  });
});

describe('B2: a delete or archive card shows what is being removed, read by the gateway', () => {
  const cases: Array<[string, string, string, Record<string, string>]> = [
    ['linkedin', 'delete_post', 'get_post', { postUrn: 'postUrn' }],
    ['records', 'delete_record', 'get_record', { id: 'id' }],
    ['records', 'archive_record', 'get_record', { id: 'id' }],
  ];
  it.each(cases)('%s.%s declares a preview read of the target (%s)', (id, t, readTool, args) => {
    const m = manifest(id);
    const p = m.toolGating.overrides[t].preview;
    expect(p?.tool).toBe(readTool);
    expect(p?.args).toEqual(args);
    // the read tool must exist on the connector and be a read in the manifest
    expect(m.toolGating.overrides[readTool].category).toBe('read');
  });
});

describe('B1: the CRM activity source says where its ticket id is', () => {
  it('declares `ticket`, so a record the AI wrote is marked as such', () => {
    expect(manifest('crm').context.sources.activity.ticket).toBe('ticket_id');
  });
});

describe('B1: the mail message source says which tool writes its records', () => {
  it('declares writtenBy, so a message this gateway sent is marked as written by the AI', () => {
    expect(manifest('mail').context.sources.message.writtenBy).toEqual({ tools: ['send_message'], id: 'id' });
  });
});
