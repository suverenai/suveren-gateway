/**
 * Re-check R1 F3: when another program answers on the MCP port, the page is told so (GET /mcp/health answers
 * 502 `mcp_port_other_program` with the port), not the generic "unreachable". The real router and bridge against a
 * program on the port that answers like a web server but cannot prove it is the MCP server.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';

let squatter: Server;
let page: Server;
let pageUrl = '';
let mcpPort = 0;

beforeAll(async () => {
  squatter = createServer((_q, s) => { s.setHeader('content-type', 'application/json'); s.end('{"status":"ok"}'); });
  await new Promise<void>(r => squatter.listen(0, '127.0.0.1', () => r()));
  mcpPort = (squatter.address() as AddressInfo).port;
  process.env.SUVEREN_MCP_INTERNAL_URL = `http://127.0.0.1:${mcpPort}`; // read by mcp-bridge.ts at import (below)
  const bridge = await import('../lib/mcp-bridge');
  bridge.setInternalSecret('health-other-program-secret');
  const { createMCPRouter } = await import('../routes/mcp');
  const app = express();
  app.use('/mcp', createMCPRouter({ version: () => '0.0.0' }));
  page = await new Promise<Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  pageUrl = `http://127.0.0.1:${(page.address() as AddressInfo).port}`;
});

afterAll(async () => {
  delete process.env.SUVEREN_MCP_INTERNAL_URL;
  await new Promise<void>(r => squatter.close(() => r()));
  await new Promise<void>(r => page.close(() => r()));
});

describe('GET /mcp/health with another program on the MCP port', () => {
  it('names it, with the port', async () => {
    const res = await fetch(`${pageUrl}/mcp/health`);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'MCP server unreachable', code: 'mcp_port_other_program', port: mcpPort });
  });
});

describe('without a supervisor (a test stack)', () => {
  it('the guess from a program that cannot prove itself still counts', async () => {
    const state = await import('../lib/mcp-port-state');
    state.setMcpPortHeld(null);
    state.inferPortHeld(mcpPort);
    expect(state.mcpPortHealth()).toEqual({ mcpPortHeld: { state: 'other_program', port: mcpPort } });
  });
});
