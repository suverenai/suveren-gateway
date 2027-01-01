/**
 * Text round addendum 2, B1 (recheck R4 F3): when the gateway refuses the device chain the Authority Server showed
 * (rolled back, forked), the AI is told so, in the owner's approved words, and never "cannot reach … reconnecting".
 *
 * The shipped wiring end to end on the MCP side: the REAL bin/http.ts is spawned, the control plane's REAL
 * `unconfigureSession` (apps/control-plane mcp-bridge.ts, the signed internal channel of lib/internal-auth.ts) sends the
 * reason the control plane sends for `chain_rollback` / `chain_fork` (session-reasons.ts), and an MCP client asks a tool.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { ChildProcess, spawn } from 'node:child_process';
import { resolve, join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const PORT = 13081;
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = 'device-alarm-test-secret';
const dataDir = mkdtempSync(join(tmpdir(), 'suveren-device-alarm-'));
let server: ChildProcess | undefined;

const APPROVED =
  "Cannot list authorizations: the Suveren gateway does not trust localhost:4931's answer about this person's devices, so it did not sign in. Nothing ran. " +
  'TELL THE USER: open the Suveren Gateway page in your own browser; it shows what to do.';

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']); return; }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
}

beforeAll(async () => {
  server = spawn('npx', ['tsx', 'bin/http.ts'], {
    cwd: resolve(__dirname, '..'),
    shell: process.platform === 'win32',
    env: {
      ...process.env,
      SUVEREN_MCP_PORT: String(PORT),
      // The R4 run's Authority Server address: nothing listens there, and nothing here needs it to.
      SUVEREN_AS_URL: 'http://localhost:4931',
      SUVEREN_DATA_DIR: dataDir,
      SUVEREN_DISABLE_AUTO_INTEGRATIONS: '1',
      SUVEREN_DEVICE_KEYS: 'on',
      SUVEREN_INTERNAL_SECRET: SECRET,
      SUVEREN_BIND_HOST: '',
      SUVEREN_MCP_TOKEN: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  server.stderr?.on('data', (d: Buffer) => process.stderr.write(`  [server] ${d}`));
  const t0 = Date.now();
  while (Date.now() - t0 < 50_000) {
    try { if ((await fetch(`${BASE}/health`)).ok) return; } catch { /* not up */ }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('server did not start');
}, 60_000);

afterAll(() => {
  if (server) killTree(server);
  rmSync(dataDir, { recursive: true, force: true });
});

describe('a refused device chain, as the AI reads it', () => {
  it('the control plane\'s reason for chain_rollback / chain_fork reaches the MCP server, and the AI gets the approved text', async () => {
    // The control plane's own bridge, as index.ts uses it: MCP_BASE is read when the module loads.
    process.env.SUVEREN_MCP_INTERNAL_URL = BASE;
    const bridge = await import('../../control-plane/src/lib/mcp-bridge');
    const { signInFailedReason } = await import('../../control-plane/src/lib/session-reasons');
    bridge.setInternalSecret(SECRET);

    for (const code of ['chain_rollback', 'chain_fork']) {
      await bridge.unconfigureSession(signInFailedReason({ code }));
      const agent = new Client({ name: 'device-alarm-test', version: '0' });
      await agent.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`)));
      const r = await agent.callTool({ name: 'list-authorizations', arguments: {} }) as { content: Array<{ type: string; text: string }> };
      await agent.close();
      const text = r.content.map(c => c.text).join('\n');
      expect(text, code).toBe(APPROVED);
    }
  }, 60_000);
});
