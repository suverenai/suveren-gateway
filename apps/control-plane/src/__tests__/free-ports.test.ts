/**
 * `suveren-gateway restart` after `stop`: the gateway's two servers end one after the other, so a start must wait until BOTH ports
 * are free (bundle/lib/free-ports.mjs). The command itself is not run here: `restart` acts on the real login service of the computer.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createConnection, createServer, type Server } from 'node:net';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForFreePorts } from '../../../../bundle/lib/free-ports.mjs';

const servers: Server[] = [];
afterEach(async () => { for (const s of servers.splice(0)) await new Promise((r) => s.close(r)); });
async function listen(): Promise<{ server: Server; port: number }> {
  const server = createServer((c) => c.destroy());
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: (server.address() as AddressInfo).port };
}
const listening = (port: number) => new Promise<boolean>((r) => {
  const c = createConnection({ port, host: '127.0.0.1' }, () => { c.destroy(); r(true); });
  c.on('error', () => r(false));
});

describe('waiting for both ports of a stopped gateway', () => {
  it('the second port freed later: waits for it', async () => {
    const page = await listen();
    const mcp = await listen();
    page.server.close();
    setTimeout(() => mcp.server.close(), 600);
    const t0 = Date.now();
    expect(await waitForFreePorts([page.port, mcp.port], listening, 10_000)).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(500);
    expect(await listening(mcp.port)).toBe(false);
  });
  it('a port another program keeps: gives up after the time, and says so', async () => {
    const other = await listen();
    expect(await waitForFreePorts([other.port], listening, 300)).toBe(false);
  });
  it('the command waits between stop and start', () => {
    const cli = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../../bundle/bin/suveren-gateway.js'), 'utf-8');
    expect(cli).toMatch(/await stop\(\);[^}]*await waitForFreePorts\(\[SUVEREN_PORT, MCP_PORT\], portTakenOn, 30_000\);[^\n]*\s*\}\s*await start\(\['--detach'\]\);/);
  });
});
