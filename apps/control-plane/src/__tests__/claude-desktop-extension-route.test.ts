/** GET /mcp/claude-desktop-extension — the file over real HTTP, built for this gateway's MCP port. */
import { it, expect, afterEach, vi } from 'vitest';
import express from 'express';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMCPRouter } from '../routes/mcp';

afterEach(() => { vi.unstubAllEnvs(); });

async function serve(bridgePath: string | null) {
  const app = express();
  app.use('/mcp', createMCPRouter({ version: () => '0.53.0', bridgePath: () => bridgePath }));
  const srv = app.listen(0);
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/mcp/claude-desktop-extension`;
  return { url, close: () => srv.close() };
}

it('hands out the .mcpb for this gateway, without the token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cde-route-'));
  const bridge = join(dir, 'stdio-bridge.mjs');
  writeFileSync(bridge, '// bridge\n');
  vi.stubEnv('SUVEREN_MCP_PUBLIC_PORT', '');
  vi.stubEnv('SUVEREN_MCP_PORT', '3430');
  vi.stubEnv('SUVEREN_MCP_TOKEN', 'secret-token-value-that-must-not-leak');
  const { url, close } = await serve(bridge);
  try {
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="suveren-for-claude-desktop.mcpb"');
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);
    const text = body.toString('latin1');
    expect(text).toContain('http://localhost:3430/mcp');
    expect(text).toContain('${user_config.gateway_token}');
    expect(text).not.toContain('secret-token-value-that-must-not-leak');
  } finally {
    close();
  }
});

it('says so when this build has no go-between', async () => {
  vi.stubEnv('SUVEREN_MCP_PORT', '3430');
  const { url, close } = await serve(null);
  try {
    const res = await fetch(url);
    expect(res.status).toBe(503);
  } finally {
    close();
  }
});
