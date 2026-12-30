/**
 * Re-check R1 F3, review M2: with only [::1] held, nothing answers on 127.0.0.1, so the control plane alone cannot tell
 * "another program holds the port" from "the MCP server is not up". The supervisor knows (the MCP server exited with
 * code 78) and says so over the IPC channel (bundle/lib/mcp-port-held.mjs). Then GET /mcp/health answers
 * `mcp_port_other_program` with the port, and the unauthenticated /health carries only the state and the port.
 *
 * The real router and bridge with nothing listening on the MCP port; the supervisor's message comes through
 * listenForPortState on a stand-in for `process` (the real channel is checked by scripts/loopback-squat-smoke.mjs).
 * Also: code 78 keeps the gateway half-open only before the MCP server ever listened (review low).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { MCP_PORT_STATE_MSG, MCP_PORT_STATE_QUERY, MCP_PORT_HELD_EXIT, portHeldRetryMs } from '../../../../bundle/lib/mcp-port-held.mjs';

let page: Server;
let pageUrl = '';
let mcpPort = 0;
let state: typeof import('../lib/mcp-port-state');

beforeAll(async () => {
  // A free port with nothing on it: what the control plane sees on 127.0.0.1 when only [::1] is held.
  const probe = createServer();
  await new Promise<void>(r => probe.listen(0, '127.0.0.1', () => r()));
  mcpPort = (probe.address() as AddressInfo).port;
  await new Promise<void>(r => probe.close(() => r()));
  process.env.SUVEREN_MCP_INTERNAL_URL = `http://127.0.0.1:${mcpPort}`; // read by mcp-bridge.ts at import (below)
  const bridge = await import('../lib/mcp-bridge');
  bridge.setInternalSecret('port-held-supervisor-secret');
  state = await import('../lib/mcp-port-state');
  const { createMCPRouter } = await import('../routes/mcp');
  const app = express();
  app.use('/mcp', createMCPRouter({ version: () => '0.0.0' }));
  page = await new Promise<Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  pageUrl = `http://127.0.0.1:${(page.address() as AddressInfo).port}`;
});

afterAll(async () => {
  delete process.env.SUVEREN_MCP_INTERNAL_URL;
  await new Promise<void>(r => page.close(() => r()));
});

function supervisedProcess() {
  const sent: unknown[] = [];
  const p = Object.assign(new EventEmitter(), { channel: {}, send: (m: unknown) => { sent.push(m); return true; } });
  return { p: p as unknown as NodeJS.Process, sent };
}

describe('the supervisor says another program holds the MCP port', () => {
  it('the control plane asks for the state when it starts listening', () => {
    const { p, sent } = supervisedProcess();
    expect(state.listenForPortState(p)).toBe(true);
    expect(sent).toEqual([{ type: MCP_PORT_STATE_QUERY }]);
  });

  it('GET /mcp/health names it with the port, though nothing answers on 127.0.0.1', async () => {
    const { p } = supervisedProcess();
    state.listenForPortState(p);
    (p as unknown as EventEmitter).emit('message', { type: MCP_PORT_STATE_MSG, held: true, port: mcpPort });
    const res = await fetch(`${pageUrl}/mcp/health`);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'MCP server unreachable', code: 'mcp_port_other_program', port: mcpPort });
    expect(state.mcpPortHealth()).toEqual({ mcpPortHeld: { state: 'other_program', port: mcpPort } });
  });

  it('when the supervisor says the port is free again: the generic answer, and /health says nothing', async () => {
    const { p } = supervisedProcess();
    state.listenForPortState(p);
    (p as unknown as EventEmitter).emit('message', { type: MCP_PORT_STATE_MSG, held: false, port: mcpPort });
    const res = await fetch(`${pageUrl}/mcp/health`);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'MCP server unreachable' });
    expect(state.mcpPortHealth()).toEqual({});
  });

  it('with a supervisor, a guess from an older failed call does not mark the port held after it said free', () => {
    // The 60 s start-up loop in index.ts ends with the last error of its tries; by then the supervisor may have said
    // the port is free. Before: that guess set "held" again, and the banner stayed although the MCP server was up.
    const { p } = supervisedProcess();
    state.listenForPortState(p);
    (p as unknown as EventEmitter).emit('message', { type: MCP_PORT_STATE_MSG, held: false, port: mcpPort });
    state.inferPortHeld(mcpPort);
    expect(state.mcpPortHeldBy()).toBeNull();
    expect(state.mcpPortHealth()).toEqual({});
  });

  it('a malformed message changes nothing', () => {
    const { p } = supervisedProcess();
    state.listenForPortState(p);
    state.setMcpPortHeld(null);
    for (const m of [{ type: MCP_PORT_STATE_MSG, held: true, port: 'x' }, { type: 'other', held: true, port: 1 }, null, 'x']) {
      (p as unknown as EventEmitter).emit('message', m);
    }
    expect(state.mcpPortHeldBy()).toBeNull();
  });
});

describe('code 78 keeps the page open only before the MCP server ever listened', () => {
  const base = { code: MCP_PORT_HELD_EXIT, stopping: false, controlPlaneAlive: true, mcpEverListened: false, retries: 0 };
  it('at start: 15 s, then longer, then every 5 min', () => {
    expect([0, 1, 2, 3, 4, 9].map(retries => portHeldRetryMs({ ...base, retries }))).toEqual([15_000, 30_000, 60_000, 120_000, 300_000, 300_000]);
  });
  it('after the MCP server listened once, a 78 stops both halves like every other exit', () => {
    expect(portHeldRetryMs({ ...base, mcpEverListened: true })).toBeNull();
  });
  it('another code, a stop under way, or no control plane: stop', () => {
    expect(portHeldRetryMs({ ...base, code: 1 })).toBeNull();
    expect(portHeldRetryMs({ ...base, stopping: true })).toBeNull();
    expect(portHeldRetryMs({ ...base, controlPlaneAlive: false })).toBeNull();
  });
});
