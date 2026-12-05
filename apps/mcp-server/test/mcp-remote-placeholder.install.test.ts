/**
 * The gateway no longer writes a credential onto a connector's command line. Mollie's manifest passes
 * "Authorization: Bearer ${MOLLIE_ACCESS_TOKEN}" and relies on the REAL mcp-remote (the shipped lock's version) to fill the
 * placeholder from its own environment. This starts the real binary, installed from the shipped lock with no install scripts,
 * against a local stub server and reads the header the stub receives. If mcp-remote did not expand it, Mollie could not start.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import http from 'node:http';
import { mkdtempSync, rmSync, readFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectorLockDir } from '../src/lib/connector-install';

const MANIFEST = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'content', 'integrations', 'mollie.json'), 'utf8')) as { npmPackage: string; npmVersion: string; mcp: { command: string; args: string[] } };

let work: string; let server: http.Server; let transport: StdioClientTransport | undefined;
const seen: Array<string | undefined> = [];

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'suveren-mcp-remote-'));
  process.env.SUVEREN_MANIFESTS_DIR = join(__dirname, '..', '..', '..', 'content', 'integrations');
  cpSync(connectorLockDir(), join(work, 'tree'), { recursive: true });
  execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: join(work, 'tree'), stdio: 'pipe', shell: process.platform === 'win32' });
  server = http.createServer((req, res) => { req.resume(); req.on('end', () => { seen.push(req.headers.authorization); res.writeHead(401, { 'content-type': 'application/json' }); res.end('{}'); }); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
}, 180_000);
afterAll(async () => {
  await transport?.close().catch(() => undefined);
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(work, { recursive: true, force: true });
});

describe('the real mcp-remote fills ${VAR} in a header from its own environment', () => {
  it('sends the credential in the Authorization header although the command line holds only the placeholder', async () => {
    const port = (server.address() as { port: number }).port;
    const headerArg = MANIFEST.mcp.args[MANIFEST.mcp.args.indexOf('--header') + 1];
    expect(headerArg).toContain('${MOLLIE_ACCESS_TOKEN}'); // the manifest keeps the placeholder
    const bin = join(work, 'tree', 'node_modules', '.bin', process.platform === 'win32' ? `${MANIFEST.mcp.command}.cmd` : MANIFEST.mcp.command);
    const args = [`http://127.0.0.1:${port}/mcp`, '--allow-http', '--header', headerArg];
    // The way the gateway starts a connector: the MCP SDK's stdio transport, which spawns through cross-spawn. On Windows that
    // quotes an argument with a space ("Authorization: Bearer ${...}") for cmd.exe; a plain spawn with a shell would split it.
    transport = new StdioClientTransport({
      command: bin, args,
      env: { PATH: process.env.PATH ?? '', HOME: work, USERPROFILE: work, MOLLIE_ACCESS_TOKEN: 'token-for-this-test' },
      stderr: 'ignore',
    });
    expect(args.join(' ')).not.toContain('token-for-this-test');
    await transport.start();
    await transport.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !seen.includes('Bearer token-for-this-test')) await new Promise((r) => setTimeout(r, 250));
    expect(seen).toContain('Bearer token-for-this-test');
  }, 60_000);
});
