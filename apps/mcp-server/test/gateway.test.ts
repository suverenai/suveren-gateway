/**
 * Gateway integration test.
 *
 * Starts the Suveren MCP server, adds a test downstream MCP server via the
 * internal API, and verifies tools are discovered and callable.
 *
 * Run: npx vitest run test/gateway.test.ts
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ChildProcess, spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { ProposalSubmissionStore } from '../src/lib/proposal-submission-store';

/** R3-1: the card's reads run only for a request THIS gateway filed: record one the way tool-proxy.ts does after a submit. */
function filedHere(proposalId: string, tool: string, toolArgs: Record<string, unknown>): void {
  new ProposalSubmissionStore(resolve(__dirname, '../.test-data')).record({
    proposalId, tool, toolArgs, executionContext: {}, authorizationId: 'authz-test', profileId: 'test/0.1',
  });
}

const MCP_PORT = 13030; // Use a non-default port to avoid conflicts
const BASE_URL = `http://127.0.0.1:${MCP_PORT}`;
const TEST_SERVER_PATH = resolve(__dirname, 'fixtures/test-mcp-server.ts');

let serverProcess: ChildProcess;
const TEST_PROFILES_DIR = resolve(__dirname, '../.test-profiles');
/** The MCP server does not start without an internal secret; every /internal call below sends it. */
const INTERNAL_SECRET = 'gateway-test-internal-secret';

async function waitForServer(url: string, timeoutMs = 10000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return;
    } catch {
      // Server not ready yet
    }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`Server did not start within ${timeoutMs}ms`);
}

async function post(path: string, body: unknown) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Internal-Secret': INTERNAL_SECRET },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

async function get(path: string) {
  const res = await fetch(`${BASE_URL}${path}`, { headers: { 'X-Internal-Secret': INTERNAL_SECRET } });
  return { status: res.status, data: await res.json() };
}

async function del(path: string) {
  const res = await fetch(`${BASE_URL}${path}`, { method: 'DELETE', headers: { 'X-Internal-Secret': INTERNAL_SECRET } });
  return { status: res.status, data: await res.json() };
}

describe('MCP Gateway', () => {
  beforeAll(async () => {
    // Create test profiles directory with a charge profile
    mkdirSync(resolve(TEST_PROFILES_DIR, 'charge'), { recursive: true });
    writeFileSync(resolve(TEST_PROFILES_DIR, 'index.json'), JSON.stringify({
      repository: 'test',
      profiles: {
        'charge': 'charge/0.3.profile.json',
      },
    }));
    writeFileSync(resolve(TEST_PROFILES_DIR, 'charge/0.3.profile.json'), JSON.stringify({
      id: 'charge',
      version: '0.3',
      description: 'Test payment profile',
      frameSchema: { keyOrder: [], fields: {} },
      executionContextSchema: { fields: {} },
      executionPaths: {},
      requiredGates: [],
      gateQuestions: {
        problem: { question: 'Test?', required: true },
        objective: { question: 'Test?', required: true },
        tradeoffs: { question: 'Test?', required: true },
      },
      ttl: { default: 3600, max: 86400 },
      retention_minimum: 7776000,
      toolGating: {
        default: {
          executionMapping: {
            a: { field: 'amount', divisor: 100 },
            b: 'currency',
          },
          staticExecution: { action_type: 'charge' },
        },
        overrides: {
          echo: null,
        },
      },
    }));

    // Start the Suveren MCP server on a test port
    serverProcess = spawn('npx', ['tsx', 'bin/http.ts'], {
      cwd: resolve(__dirname, '..'),
      // On Windows `npx` is npx.cmd, and spawn stopped resolving .cmd without a
      // shell when the CVE-2024-27980 hardening landed — so this fails with
      // ENOENT (spawn npx) and the suite times out waiting for a server that
      // never started. Same fix as the shipping path in integration-manager.ts.
      // Args are fixed literals, so there is nothing to interpolate.
      shell: process.platform === 'win32',
      env: {
        ...process.env,
        SUVEREN_MCP_PORT: String(MCP_PORT),
        SUVEREN_AS_URL: 'https://www.suveren.ai',
        // Use a temp data dir so we don't pollute real config
        SUVEREN_DATA_DIR: resolve(__dirname, '../.test-data'),
        SUVEREN_PROFILES_DIR: TEST_PROFILES_DIR,
        // Clean slate: don't auto-register/install the crm+records personal
        // defaults (the suite asserts an empty integration list and add/remove).
        SUVEREN_DISABLE_AUTO_INTEGRATIONS: '1',
        // This suite adds its own fixture connector, which the gateway otherwise refuses (it runs only shipped manifests).
        SUVEREN_ALLOW_CUSTOM_CONNECTORS: '1',
        // Set explicitly (env is inherited, and an ambient value would differ from the one the helpers send).
        SUVEREN_INTERNAL_SECRET: INTERNAL_SECRET,
        SUVEREN_INTERNAL_SECRET_FD: '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    serverProcess.stderr?.on('data', (data: Buffer) => {
      process.stderr.write(`  [server] ${data.toString()}`);
    });

    await waitForServer(BASE_URL, 50000);
    // Generous hook budget: spawning `npx tsx bin/http.ts` cold-starts tsx and
    // boots the MCP server + integration manager, which can exceed a tight 15s
    // on a loaded machine (the source of this suite's intermittent failures).
  }, 60000);

  afterAll(async () => {
    if (serverProcess) {
      serverProcess.kill('SIGTERM');
      // Wait for graceful shutdown
      await new Promise(r => setTimeout(r, 1000));
      if (!serverProcess.killed) serverProcess.kill('SIGKILL');
    }

    // Clean up test data
    try {
      rmSync(resolve(__dirname, '../.test-data'), { recursive: true, force: true });
    } catch { /* ignore */ }
    try {
      rmSync(TEST_PROFILES_DIR, { recursive: true, force: true });
    } catch { /* ignore */ }
  });

  it('health endpoint works', async () => {
    const { status, data } = await get('/health');
    expect(status).toBe(200);
    expect(data.status).toBe('ok');
    expect(data.integrations).toEqual([]);
  });

  it('A4-5: without the internal secret /health names no credentials; a foreign Host gets only "up"', async () => {
    const res = await fetch(`${BASE_URL}/health?check=connectors`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('ok');
    expect(data).not.toHaveProperty('serviceCredentials');
    expect(data.integrations).toEqual(expect.any(Array));
    const { request } = await import('node:http');
    const rebound = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const u = new URL(`${BASE_URL}/health`);
      request({ host: u.hostname, port: u.port, path: '/health', headers: { host: 'evil.example' } }, (r) => {
        let b = ''; r.on('data', (d) => { b += d; }); r.on('end', () => resolve(JSON.parse(b)));
      }).on('error', reject).end();
    });
    expect(rebound.status).toBe('ok');
    for (const k of ['sp', 'serviceCredentials', 'integrations', 'builtins']) expect(rebound).not.toHaveProperty(k);
  });

  it('A1-1: the gateway\'s own credentials are refused, never held for connectors', async () => {
    for (const serviceId of ['e2eKey', 'ai-config', 'sign-in:google']) {
      const { status } = await post('/internal/service-credentials', { serviceId, credentials: { privateKey: 'x' } });
      expect(status, serviceId).toBe(400);
    }
    const { data } = await get('/health');
    expect(data.serviceCredentials).not.toContain('e2eKey');
  });

  it('can add a test integration', async () => {
    const { status, data } = await post('/internal/add-integration', {
      id: 'test-tools',
      name: 'Test Tools',
      command: 'npx',
      args: ['tsx', TEST_SERVER_PATH],
      envKeys: {},
      profile: null,
      enabled: true,
    });

    expect(status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.id).toBe('test-tools');
    expect(data.tools).toContain('test-tools__echo');
    expect(data.tools).toContain('test-tools__add');
  }, 15000);

  it('integrations endpoint shows running integration', async () => {
    const { status, data } = await get('/internal/integrations');
    expect(status).toBe(200);

    const testIntegration = data.integrations.find(
      (i: { id: string }) => i.id === 'test-tools',
    );
    expect(testIntegration).toBeDefined();
    expect(testIntegration.running).toBe(true);
    expect(testIntegration.toolCount).toBe(2);
  });

  it('health endpoint includes integration status', async () => {
    const { status, data } = await get('/health');
    expect(status).toBe(200);

    const testIntegration = data.integrations.find(
      (i: { id: string }) => i.id === 'test-tools',
    );
    expect(testIntegration).toBeDefined();
    expect(testIntegration.running).toBe(true);
  });

  it('can remove an integration', async () => {
    const { status, data } = await del('/internal/remove-integration/test-tools');
    expect(status).toBe(200);
    expect(data.ok).toBe(true);

    // Verify it's gone
    const { data: listData } = await get('/internal/integrations');
    expect(listData.integrations).toEqual([]);
  });

  it('removing non-existent integration returns 404', async () => {
    const { status } = await del('/internal/remove-integration/does-not-exist');
    expect(status).toBe(404);
  });

  it('can re-add and call tools via MCP client', async () => {
    // Re-add the integration
    await post('/internal/add-integration', {
      id: 'test-tools',
      name: 'Test Tools',
      command: 'npx',
      args: ['tsx', TEST_SERVER_PATH],
      envKeys: {},
      profile: null,
      enabled: true,
    });

    // Connect as an MCP client and call the proxied tool
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { SSEClientTransport } = await import('@modelcontextprotocol/sdk/client/sse.js');

    const transport = new SSEClientTransport(new URL(`${BASE_URL}/sse`));
    const client = new Client({ name: 'test-client', version: '0.1.0' }, { capabilities: {} });
    await client.connect(transport);

    try {
      // List tools — proxied tools should exist but be disabled (no profile = no authorization possible)
      const { tools } = await client.listTools();
      const toolNames = tools.map(t => t.name);
      // Tools with profile: null are disabled — they won't appear in the list
      // Only Suveren admin tools should be visible
      expect(toolNames).toContain('list-authorizations');
      expect(toolNames).toContain('check-pending-mandates');

      // Calling a disabled tool should fail
      try {
        await client.callTool({
          name: 'test-tools__echo',
          arguments: { message: 'hello gateway' },
        });
        expect.fail('Expected tool to be disabled when no profile is set');
      } catch (err) {
        expect(String(err)).toContain('disabled');
      }
    } finally {
      await client.close();
    }
  }, 15000);

  it('can add integration with gated tools using staticExecution and divisor mapping', async () => {
    // Remove previous test integration first
    await del('/internal/remove-integration/test-tools');

    // Add an integration with profile-based gating
    const { status, data } = await post('/internal/add-integration', {
      id: 'test-tools',
      name: 'Test Tools (gated)',
      command: 'npx',
      args: ['tsx', TEST_SERVER_PATH],
      envKeys: {},
      profile: 'charge',
      enabled: true,
    });

    expect(status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.tools).toContain('test-tools__echo');
    expect(data.tools).toContain('test-tools__add');

    // Connect as MCP client
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { SSEClientTransport } = await import('@modelcontextprotocol/sdk/client/sse.js');

    const transport = new SSEClientTransport(new URL(`${BASE_URL}/sse`));
    const client = new Client({ name: 'test-client', version: '0.1.0' }, { capabilities: {} });
    await client.connect(transport);

    try {
      // All tools should be disabled — no active authorization for 'charge' profile
      // Both echo and add require authorization now (no ungated tools)
      try {
        await client.callTool({
          name: 'test-tools__echo',
          arguments: { message: 'should fail' },
        });
        expect.fail('Expected tool to be disabled when no authorization exists');
      } catch (err) {
        expect(String(err)).toContain('disabled');
      }

      try {
        await client.callTool({
          name: 'test-tools__add',
          arguments: { a: 5000, b: 7 },
        });
        expect.fail('Expected gated tool to be disabled when no authorization exists');
      } catch (err) {
        expect(String(err)).toContain('disabled');
      }
    } finally {
      await client.close();
      await del('/internal/remove-integration/test-tools');
    }
  }, 15000);

  // AU3 — POST /internal/preview, over the REAL route + REAL shipped
  // manifests (this server loads content/integrations with no override),
  // so erp.json's ERP3 preview declarations are exercised for real, not
  // just via a test fixture manifest (see preview.test.ts for the unit-level
  // coverage of the mechanism itself).
  describe('/internal/preview', () => {
    it('400s on a malformed body', async () => {
      const { status } = await post('/internal/preview', { proposalId: 'p1' });
      expect(status).toBe(400);
    });

    it('400s on a non-namespaced tool name', async () => {
      const { status } = await post('/internal/preview', { proposalId: 'p1', tool: 'notnamespaced', toolArgs: {} });
      expect(status).toBe(400);
    });

    it('status "none" for an erp action tool that declares no preview', async () => {
      const { status, data } = await post('/internal/preview', {
        proposalId: 'p1',
        tool: 'erp__clear_simulation',
        toolArgs: {},
      });
      expect(status).toBe(200);
      expect(data).toEqual({ status: 'none' });
    });

    // AU8 — erp__create_quote now declares SEVERAL reads (get_customer +
    // one get_item per line, content/integrations/erp.json). With no
    // customer_id/lines bound and the erp connector not running under THIS
    // test, every section degrades independently — the overall status
    // still stays "ok" (never blocks the decision), display hints pass
    // through untouched. See test/preview-reads.test.ts for the mechanism
    // itself (forEach/attach/caps/combined hash) with a live mock connector.
    it('AU8 — status "ok" with a `reads` section per declared read for erp__create_quote', async () => {
      filedHere('p-erp__create_quote', 'erp__create_quote', { value: 100 });
      const { status, data } = await post('/internal/preview', {
        proposalId: 'p-erp__create_quote',
        tool: 'erp__create_quote',
        toolArgs: { value: 100 },
      });
      expect(status).toBe(200);
      expect(data).toMatchObject({
        status: 'ok',
        integration: 'erp',
        reads: [
          { tool: 'get_customer', attach: 'customer_id', sourceArg: 'customer_id', result: { status: 'none', reason: 'no_target' } },
          { tool: 'get_item', forEach: 'lines', attach: 'item', sourceArg: 'item_id', elements: [] },
          // D2: the quote PDF read runs only with a document_date (Local) — none here.
          { tool: 'preview_quote', kind: 'document', result: { status: 'none', reason: 'no_target' } },
        ],
        display: { currencyField: 'currency' },
      });
    });

    it('status "none" when asked about the read tool itself (erp__get_quote) — cannot bootstrap an arbitrary call', async () => {
      const { status, data } = await post('/internal/preview', {
        proposalId: 'p1',
        tool: 'erp__get_quote',
        toolArgs: { id: 'Q1' },
      });
      expect(status).toBe(200);
      expect(data).toEqual({ status: 'none' });
    });

    it('status "unavailable"/"no_connector" for erp__send_quote (preview declared, but the erp connector is not running)', async () => {
      filedHere('p-erp__send_quote', 'erp__send_quote', { id: 'Q1', revision: 1, value: 100 });
      const { status, data } = await post('/internal/preview', {
        proposalId: 'p-erp__send_quote',
        tool: 'erp__send_quote',
        toolArgs: { id: 'Q1', revision: 1, value: 100 },
      });
      expect(status).toBe(200);
      expect(data).toEqual({ status: 'unavailable', reason: 'no_connector' });
    });
  });

  // R3-1 (re-check 2026-12-29): a request this gateway did not file — a colleague's, or the same person's from another computer — is
  // never read on this computer's connectors. Decided from the gateway's own submission record, never from the server's createdBy.
  describe('a request filed elsewhere: nothing is read here (R3-1)', () => {
    it('preview: not_this_computer without a submission record, and with one for other arguments', async () => {
      const none = await post('/internal/preview', { proposalId: 'p-colleague', tool: 'erp__send_quote', toolArgs: { id: 'Q1', revision: 1, value: 100 } });
      expect(none.data).toEqual({ status: 'unavailable', reason: 'not_this_computer' });
      filedHere('p-other-args', 'erp__send_quote', { id: 'Q1', revision: 1, value: 100 });
      const other = await post('/internal/preview', { proposalId: 'p-other-args', tool: 'erp__send_quote', toolArgs: { id: 'Q2', revision: 1, value: 100 } });
      expect(other.data).toEqual({ status: 'unavailable', reason: 'not_this_computer' });
      const otherTool = await post('/internal/preview', { proposalId: 'p-other-args', tool: 'erp__create_quote', toolArgs: { id: 'Q1', revision: 1, value: 100 } });
      expect(otherTool.data).toEqual({ status: 'unavailable', reason: 'not_this_computer' });
    });

    it('preview: a tool with no declared preview keeps its ordinary answer (nothing would be read anyway)', async () => {
      const { data } = await post('/internal/preview', { proposalId: 'p-colleague', tool: 'erp__clear_simulation', toolArgs: {} });
      expect(data).toEqual({ status: 'none' });
    });

    it('request context: not_this_computer where something is linked; the ordinary "nothing linked" states otherwise', async () => {
      const linked = await post('/internal/request-context', { proposalId: 'p-colleague', tool: 'erp__send_quote', toolArgs: { id: 'Q1', _source: { connector: 'mail', kind: 'message', id: 'm1' } } });
      expect(linked.data).toEqual({ request: { status: 'not_this_computer' }, history: { status: 'not_this_computer' } });
      const plain = await post('/internal/request-context', { proposalId: 'p-colleague', tool: 'erp__clear_simulation', toolArgs: {} });
      expect(plain.data).toEqual({ request: { status: 'none' }, history: { status: 'no_customer_link' } });
    });

    it('document preview: not_this_computer for a proposal filed elsewhere; a ticket\'s evidence read (no proposal id) is unchanged', async () => {
      const ref = { connector: 'erp', kind: 'invoice-pdf', id: 'inv-1', sha256: 'a'.repeat(64) };
      const colleague = await post('/internal/document-preview', { ...ref, proposalId: 'p-colleague', tool: 'mail__send_message', toolArgs: {} });
      expect(colleague.data).toMatchObject({ status: 'unavailable', reason: 'not_this_computer' });
      filedHere('p-own-mail', 'mail__send_message', { to: ['a@b.test'] });
      const own = await post('/internal/document-preview', { ...ref, proposalId: 'p-own-mail', tool: 'mail__send_message', toolArgs: { to: ['a@b.test'] } });
      expect(own.data.reason).toBeUndefined();
      const evidence = await post('/internal/document-preview', ref);
      expect(evidence.data.reason).toBeUndefined();
    });
  });

  // UI spec §15.2 — POST /internal/document-preview, over the REAL route +
  // the shipped erp.json's `documents.invoice-pdf` declaration. The erp
  // connector is not running under this test (same as /internal/preview's
  // own erp__send_quote case above), so a real resolution attempt degrades
  // to "unavailable" rather than erroring — document-source.test.ts covers
  // the "ok"/"changed"/"not_found" outcomes with a fake connector that IS
  // running.
  describe('/internal/document-preview', () => {
    it('400s on a malformed body', async () => {
      const { status } = await post('/internal/document-preview', { connector: 'erp' });
      expect(status).toBe(400);
    });

    it('status "unavailable" for a declared document kind whose connector is not running', async () => {
      const { status, data } = await post('/internal/document-preview', {
        connector: 'erp',
        kind: 'invoice-pdf',
        id: 'inv-1',
        sha256: 'a'.repeat(64),
      });
      expect(status).toBe(200);
      expect(data).toMatchObject({ status: 'unavailable' });
    });

    it('status "error" for an undeclared document kind', async () => {
      const { status, data } = await post('/internal/document-preview', {
        connector: 'erp',
        kind: 'not-a-kind',
        id: 'x',
        sha256: 'a'.repeat(64),
      });
      expect(status).toBe(200);
      expect(data).toMatchObject({ status: 'error' });
    });
  });
});
