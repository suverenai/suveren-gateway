/**
 * Security review 2026-12, 5a: the approval card hid an argument named `password`, `secret`, `signature`, `apiKey`, …
 * while the gateway still sent its value to the connector. A tool that acts (has an area, is not a read, is not switched
 * off) and offers such a name is now left out at discovery, and a call that carries one is refused before anything else.
 *
 * The discovery half runs the real path: a real MCP server over stdio (fixtures/hidden-name-mcp-server.ts) →
 * IntegrationManager.startIntegration → createMcpServer → a real MCP client's tools/list and tools/call.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { IntegrationManager, type DiscoveredTool } from '../src/lib/integration-manager';
import type { IntegrationConfig } from '../src/lib/integration-registry';
import type { SharedState } from '../src/lib/shared-state';
import { createMcpServer } from '../src/index';
import { createGatedToolHandler } from '../src/lib/tool-proxy';
import { refuseTool, REFUSED_ACTION_ARG_NAMES } from '../src/lib/connector-limits';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'hidden-name-mcp-server.ts');

function config(): IntegrationConfig {
  return {
    id: 'hn',
    name: 'Hidden-name fixture',
    command: 'npx',
    args: ['tsx', FIXTURE],
    env: {},
    envKeys: {},
    profile: 'hn-profile',
    toolGating: {
      default: { executionMapping: {} },
      overrides: {
        pay: { executionMapping: {}, staticExecution: { action_type: 'pay' } },
        note: { executionMapping: {}, staticExecution: { action_type: 'write' } },
        lookup: { category: 'read', boundField: 'read_access', requiredValue: 'unlimited' },
      },
    } as IntegrationConfig['toolGating'],
    enabled: true,
  };
}

describe('discovery: a tool that acts and offers a refused name is left out (real connector over stdio)', () => {
  let im: IntegrationManager;
  afterEach(async () => { await im?.shutdown(); });

  it('`pay` (acts, offers "secret") is not discovered; `note` (acts) and `lookup` (a read offering "password") are', async () => {
    im = new IntegrationManager(new Map());
    await im.startIntegration(config());
    const names = im.getAllTools().map((t) => t.originalName).sort();
    expect(names).toEqual(['lookup', 'note']);
  });

  it('the AI is not offered `hn__pay`, and calling it reaches nothing', async () => {
    im = new IntegrationManager(new Map());
    await im.startIntegration(config());
    const state = {
      getEnrichedAuthorizations: () => [],
      executionLog: { record: () => {}, sumByWindow: () => 0, getAll: () => [], size: 0 },
      spClient: { isUnlocked: () => true, getAuthorizationSummary: async () => null },
      denialLog: { record: () => {} },
      outcomeOutbox: { take: () => [], drain: () => [], peek: () => [], getUndelivered: () => [], markDelivered: () => {} },
    } as unknown as SharedState;
    const { server, refreshTools } = createMcpServer(state, im);
    refreshTools();
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 'c', version: '0' });
    await client.connect(b);
    const listed = (await client.listTools()).tools.map((t) => t.name);
    expect(listed).toContain('hn__note');
    expect(listed).not.toContain('hn__pay');
    const r = await client.callTool({ name: 'hn__pay', arguments: { amount: 10, secret: 's3cr3t' } });
    await client.close();
    expect((r as { isError?: boolean }).isError).toBe(true);
    expect(JSON.stringify(r)).not.toContain('received');
  });
});

describe('discovery: the ways a manifest keeps such a tool (real connector over stdio)', () => {
  let im: IntegrationManager;
  afterEach(async () => { await im?.shutdown(); });
  const withPay = (pay: Record<string, unknown>): IntegrationConfig => {
    const c = config();
    (c.toolGating as { overrides: Record<string, unknown> }).overrides.pay = { executionMapping: {}, staticExecution: { action_type: 'pay' }, ...pay };
    return c;
  };

  it('a manifest that blocks the name keeps the tool, without the argument', async () => {
    im = new IntegrationManager(new Map());
    await im.startIntegration(withPay({ blockedArgs: ['secret'] }));
    const pay = im.getAllTools().find((t) => t.originalName === 'pay');
    expect(pay).toBeDefined();
    expect(Object.keys((pay!.inputSchema as { properties: object }).properties)).not.toContain('secret');
  });

  it('an internal tool (never called by the AI) is not left out by this rule', async () => {
    im = new IntegrationManager(new Map());
    await im.startIntegration(withPay({ internal: true }));
    expect(im.getAllTools().find((t) => t.originalName === 'pay')?.internal).toBe(true);
  });
});

describe('refuseTool: which tools the rule applies to', () => {
  const schema = (name: string) => ({ type: 'object', properties: { amount: { type: 'number' }, [name]: { type: 'string' } } });
  it('a tool that acts is refused for every refused name, and the reason names it', () => {
    for (const n of REFUSED_ACTION_ARG_NAMES) {
      expect(refuseTool({ originalName: 'pay', inputSchema: schema(n), gating: { profile: 'p' } })).toContain(`"${n}"`);
    }
  });
  it('a read, a switched-off tool and a tool without an area are not refused by this rule', () => {
    expect(refuseTool({ originalName: 'pay', inputSchema: schema('secret'), gating: { profile: 'p', category: 'read' } })).toBeNull();
    expect(refuseTool({ originalName: 'pay', inputSchema: schema('secret'), gating: { profile: 'p', category: 'disabled' } })).toBeNull();
    expect(refuseTool({ originalName: 'pay', inputSchema: schema('secret'), gating: null })).toBeNull();
  });
  it('the gateway\'s own names are not refused', () => {
    for (const n of ['_source', '_attachmentsSealed', 'ticket_id']) {
      expect(refuseTool({ originalName: 'pay', inputSchema: schema(n), gating: { profile: 'p' } })).toBeNull();
    }
  });
  it('only exact, top-level names count', () => {
    expect(refuseTool({ originalName: 'pay', inputSchema: schema('Secret'), gating: { profile: 'p' } })).toBeNull();
    const nested = { type: 'object', properties: { options: { type: 'object', properties: { secret: { type: 'string' } } } } };
    expect(refuseTool({ originalName: 'pay', inputSchema: nested, gating: { profile: 'p' } })).toBeNull();
  });
});

// In the installed wiring this check is reached only for a name the manifest blocks (the tool stays offered, without it);
// any other name a tool does not offer is answered first by `UNKNOWN_ARG` (index.ts). It is the second, independent check.
describe('call: a call that carries a refused name is refused first', () => {
  /** Reaching either of these means the refusal did not short-circuit. */
  const explode = new Proxy({}, { get() { throw new Error('did not short-circuit'); } });
  const recorded: Array<Record<string, unknown>> = [];
  const recordOnly = new Proxy({ denialLog: { record: (r: Record<string, unknown>) => recorded.push(r) } }, {
    get(t, k) { if (k in t) return (t as Record<string | symbol, unknown>)[k]; throw new Error('did not short-circuit'); },
  });
  const tool = (category?: string, blockedArgs?: string[]) => ({
    namespacedName: 'acme__pay',
    originalName: 'pay',
    integrationId: 'acme',
    description: '',
    inputSchema: { type: 'object', properties: { amount: { type: 'number' }, secret: { type: 'string' } } },
    gating: { profile: 'acme@1', executionMapping: {}, ...(category ? { category } : {}), ...(blockedArgs ? { blockedArgs } : {}) },
  }) as unknown as DiscoveredTool;

  it('a tool that acts: refused before any manager or state work, recorded under Blocked', async () => {
    for (const t of [tool(), tool(undefined, ['other']), tool(undefined, ['secret'])]) {
      recorded.length = 0;
      const r = await createGatedToolHandler(t, explode as never, recordOnly as never)({ amount: 10, secret: 's3cr3t' });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain('"secret"');
      expect(r.content[0].text).toMatch(/no ticket was requested/);
      expect(recorded).toEqual([expect.objectContaining({ kind: 'unsealed_arg', code: 'REFUSED_ARG_NAME', field: 'secret' })]);
    }
  });

  it('the same call without it, and a read, go on to the gate', async () => {
    await expect(createGatedToolHandler(tool(), explode as never, explode as never)({ amount: 10 })).rejects.toThrow('did not short-circuit');
    await expect(createGatedToolHandler(tool(), explode as never, explode as never)({ amount: 10, _source: { connector: 'x', kind: 'y', id: 'z' } })).rejects.toThrow('did not short-circuit');
    await expect(createGatedToolHandler(tool('read'), explode as never, explode as never)({ amount: 10, secret: 's' })).rejects.toThrow('did not short-circuit');
  });
});
