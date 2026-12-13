/**
 * The Claude Desktop go-between (bin/stdio-bridge.ts): an MCP client talking
 * stdio to it must reach the real gateway MCP server behind it, with and
 * without a token, and get a plain answer when the gateway is not there.
 * Runs the real server and the real bridge program; nothing is mocked.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ChildProcess, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve, join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { bridgeUrl } from '../bin/stdio-bridge';

const ROOT = resolve(__dirname, '..');
const workDir = mkdtempSync(join(tmpdir(), 'suveren-stdio-bridge-'));
const TOKEN = 'b'.repeat(48);

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => ok(port));
    });
    s.on('error', fail);
  });
}

function startServer(port: number, extraEnv: Record<string, string>): ChildProcess {
  const child = spawn('npx', ['tsx', 'bin/http.ts'], {
    cwd: ROOT,
    shell: process.platform === 'win32',
    env: {
      ...process.env,
      SUVEREN_MCP_PORT: String(port),
      SUVEREN_AS_URL: 'https://www.suveren.ai',
      SUVEREN_DATA_DIR: join(workDir, `data-${port}`),
      SUVEREN_DISABLE_AUTO_INTEGRATIONS: '1',
      SUVEREN_INTERNAL_SECRET: 'test-internal-secret', // the MCP server does not start without one
      SUVEREN_BIND_HOST: '',
      SUVEREN_MCP_TOKEN: '',
      SUVEREN_CONTAINER: '',
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (d: Buffer) => process.stderr.write(`  [server:${port}] ${d}`));
  return child;
}

async function waitForServer(port: number, timeoutMs = 50000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return;
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`server on ${port} did not start`);
}

async function stop(child: ChildProcess | undefined): Promise<void> {
  if (!child) return;
  child.kill('SIGTERM');
  await new Promise(r => setTimeout(r, 1000));
  if (!child.killed) child.kill('SIGKILL');
}

function bridgeClient(env: Record<string, string>): { client: Client; transport: StdioClientTransport } {
  const transport = new StdioClientTransport({
    command: process.platform === 'win32' ? 'npx.cmd' : 'npx',
    args: ['tsx', 'bin/stdio-bridge.ts'],
    cwd: ROOT,
    env: { ...(process.env as Record<string, string>), SUVEREN_MCP_TOKEN: '', ...env },
    stderr: 'pipe',
  });
  return { client: new Client({ name: 'bridge-test', version: '0' }), transport };
}

describe('bridgeUrl', () => {
  it('takes this computer only', () => {
    expect(bridgeUrl('http://127.0.0.1:3430/mcp').port).toBe('3430');
    // Not localhost: it may resolve to ::1, where another program could listen on the same port.
    expect(() => bridgeUrl('http://localhost:3430/mcp')).toThrow(/127\.0\.0\.1/);
    expect(() => bridgeUrl('http://[::1]:3430/mcp')).toThrow(/127\.0\.0\.1/);
    expect(() => bridgeUrl('http://example.com:3430/mcp')).toThrow(/127\.0\.0\.1/);
    expect(() => bridgeUrl('http://localhost@evil.example:3430/mcp')).toThrow(/127\.0\.0\.1/);
    expect(() => bridgeUrl('https://127.0.0.1:3430/mcp')).toThrow(/127\.0\.0\.1/);
    expect(() => bridgeUrl(undefined)).toThrow(/missing/);
  });
});

describe('stdio bridge to a gateway without a token', () => {
  let port = 0;
  let server: ChildProcess | undefined;
  beforeAll(async () => {
    port = await freePort();
    server = startServer(port, {});
    await waitForServer(port);
  }, 60000);
  afterAll(async () => { await stop(server); });

  it('passes initialize and tools/list through unchanged', async () => {
    const { client, transport } = bridgeClient({ SUVEREN_MCP_URL: `http://127.0.0.1:${port}/mcp` });
    await client.connect(transport);
    try {
      expect(client.getServerVersion()?.name).toBe('suveren-gateway');
      const { tools } = await client.listTools();
      expect(tools.map(t => t.name)).toContain('list-authorizations');
    } finally {
      await client.close();
    }
  }, 60000);
});

describe('stdio bridge when the gateway restarts', () => {
  it('opens a new session by itself, so Claude Desktop needs no restart', async () => {
    const port = await freePort();
    let server = startServer(port, {});
    await waitForServer(port);
    const { client, transport } = bridgeClient({ SUVEREN_MCP_URL: `http://127.0.0.1:${port}/mcp` });
    try {
      await client.connect(transport);
      expect((await client.listTools()).tools.length).toBeGreaterThan(0);
      await stop(server);
      server = startServer(port, {});
      await waitForServer(port);
      const { tools } = await client.listTools();
      expect(tools.map(t => t.name)).toContain('list-authorizations');
    } finally {
      await client.close().catch(() => {});
      await stop(server);
    }
  }, 120000);
});

describe('stdio bridge to a gateway that requires a token', () => {
  let port = 0;
  let server: ChildProcess | undefined;
  beforeAll(async () => {
    port = await freePort();
    server = startServer(port, { SUVEREN_MCP_TOKEN: TOKEN });
    await waitForServer(port);
  }, 60000);
  afterAll(async () => { await stop(server); rmSync(workDir, { recursive: true, force: true }); });

  it('connects with the token', async () => {
    const { client, transport } = bridgeClient({ SUVEREN_MCP_URL: `http://127.0.0.1:${port}/mcp`, SUVEREN_MCP_TOKEN: TOKEN });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  }, 60000);

  it('is refused without it, and says so', async () => {
    const { client, transport } = bridgeClient({ SUVEREN_MCP_URL: `http://127.0.0.1:${port}/mcp` });
    await expect(client.connect(transport)).rejects.toThrow(/refused the connection/);
    await client.close().catch(() => {});
  }, 60000);
});

describe('stdio bridge with no gateway', () => {
  it('answers initialize with a plain error', async () => {
    const port = await freePort();
    const { client, transport } = bridgeClient({ SUVEREN_MCP_URL: `http://127.0.0.1:${port}/mcp` });
    await expect(client.connect(transport)).rejects.toThrow(/did not answer/);
    await client.close().catch(() => {});
  }, 60000);
});
