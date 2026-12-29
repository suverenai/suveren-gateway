/**
 * Row 34 (gateway 1.0): the MCP server restarts on its own while the control plane stays open.
 *
 * Runs the REAL MCP server (apps/mcp-server/bin/http.ts) as its own process, kills it and starts it again, with the
 * control plane's real internal-events router, its real hand-over (lib/mcp-restart-handover.ts), its real bridge
 * (lib/mcp-bridge.ts `configure`) and a real, unlocked vault. Before the fix the restarted server held no vault key and
 * every store read answered "Vault locked" until someone signed in again; now it says it started and gets the session
 * and the key back by itself.
 *
 * Not the whole control plane (src/index.ts starts a server on import): the router, hand-over and bridge it wires.
 * In the shipped bundle both processes usually stop together (bundle/server.js). mcp-port-squatter.test.ts covers the
 * same hand-over when another program, not the MCP server, is on the port.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Vault } from '../lib/vault';
import { internalAuth, sealedBodyParser } from '../lib/internal-auth';

import { execFileSync } from 'node:child_process';
/** A port nobody listens on now, found before the bridge reads its address (no fixed port to collide with a parallel run). */
const MCP_PORT = Number(execFileSync(process.execPath, ['-e', "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"]).toString().trim());
const MCP_URL = `http://127.0.0.1:${MCP_PORT}`;
const SECRET = 'row34-internal-secret';
process.env.SUVEREN_MCP_INTERNAL_URL = MCP_URL; // read by lib/mcp-bridge.ts when it is imported (below)

const dir = mkdtempSync(join(tmpdir(), 'suveren-row34-'));
let mcp: ChildProcess | undefined;
let cp: Server | undefined;
let cpUrl = '';

function startMcp(): ChildProcess {
  const child = spawn('npx', ['tsx', 'bin/http.ts'], {
    cwd: resolve(__dirname, '../../../mcp-server'),
    shell: process.platform === 'win32',
    env: {
      ...process.env,
      SUVEREN_MCP_PORT: String(MCP_PORT),
      SUVEREN_DATA_DIR: dir,
      SUVEREN_AS_URL: 'http://127.0.0.1:9', // never reached in this test
      SUVEREN_DISABLE_AUTO_INTEGRATIONS: '1',
      SUVEREN_INTERNAL_SECRET: SECRET,
      SUVEREN_CP_INTERNAL_URL: cpUrl,
      SUVEREN_BIND_HOST: '',
      SUVEREN_MCP_TOKEN: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32', // own process group: stop() kills npx and the server it started
  });
  child.stderr?.on('data', (d: Buffer) => { if (process.env.ROW34_VERBOSE) process.stderr.write(`  [mcp] ${d}`); });
  return child;
}

async function waitUp(): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < 60_000) {
    try { if ((await fetch(`${MCP_URL}/health`)).ok) return; } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('the MCP server did not start');
}

async function stop(child: ChildProcess | undefined): Promise<void> {
  if (!child?.pid) return;
  const kill = (sig: NodeJS.Signals) => {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']);
    else try { process.kill(-child.pid!, sig); } catch { /* gone */ }
  };
  kill('SIGKILL'); // it dies, as a crash would
  const t0 = Date.now();
  while (Date.now() - t0 < 15_000) {
    try { await fetch(`${MCP_URL}/health`, { signal: AbortSignal.timeout(500) }); } catch { return; }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('the old MCP server is still answering: the restart did not happen');
}

const evidence = () => fetch(`${MCP_URL}/internal/evidence`, { headers: { 'X-Internal-Secret': SECRET } }).then(r => r.status);

async function evidenceBecomes(status: number, withinMs: number): Promise<number> {
  const t0 = Date.now();
  let last = 0;
  while (Date.now() - t0 < withinMs) {
    last = await evidence();
    if (last === status) return last;
    await new Promise(r => setTimeout(r, 250));
  }
  return last;
}

let vault: Vault;
let configure: (c: string, k?: string) => Promise<void>;

beforeAll(async () => {
  const bridge = await import('../lib/mcp-bridge');
  bridge.setInternalSecret(SECRET);
  configure = bridge.configure;
  const { createInternalEventsRouter } = await import('../routes/internal-events');
  const { createMcpRestartHandover } = await import('../lib/mcp-restart-handover');

  vault = new Vault(dir, { scrypt: { N: 1024, r: 8, p: 1 }, deviceKeys: true });
  await vault.createWithPassword('correct horse battery', 'u1');
  vault.setSpCookie('Bearer 11111111-2222-3333-4444-555555555555'); // signed in
  // An archive sealed with the vault key, as every gateway that ran a ticket has: without the key the MCP server
  // answers "Vault locked" for it (an empty folder would have nothing to lock).
  const archivePath = resolve(__dirname, '../../../mcp-server/src/lib/receipt-archive.ts');
  const { ReceiptArchive } = (await import(archivePath)) as { ReceiptArchive: new (d: string) => { setVaultKey(k: Buffer): void; record(e: Record<string, unknown>): void } };
  const archive = new ReceiptArchive(dir);
  archive.setVaultKey(Buffer.from(vault.getVaultKeyHex(), 'hex'));
  archive.record({ receipt: { id: 't-1' }, authorizationId: 'authz_1', asUrl: 'http://127.0.0.1:9', asPublicKey: 'aa'.repeat(32) });

  const handOver = createMcpRestartHandover({ vault, configure, log: () => {}, handoffDelaysMs: [100, 300, 600] });
  const app = express();
  app.use('/internal', sealedBodyParser, internalAuth(() => SECRET, 'cp')); // as src/index.ts mounts it
  app.use('/internal', express.json(), createInternalEventsRouter(() => SECRET, undefined, undefined, undefined, () => { void handOver(); }));
  cp = await new Promise<Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  cpUrl = `http://127.0.0.1:${(cp.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  await stop(mcp);
  await new Promise<void>(r => (cp ? cp.close(() => r()) : r()));
  rmSync(dir, { recursive: true, force: true });
});

describe('row 34: the MCP server restarts on its own while the control plane stays open', () => {
  it('the restarted server gets the session and the vault key back by itself, without a new sign-in', async () => {
    mcp = startMcp();
    await waitUp();
    // the sign-in hands it the session and the key (what lib/device-session-establish.ts does on the first sign-in)
    await configure(vault.getSpCookie()!, vault.getVaultKeyHex());
    expect(await evidence()).toBe(200);

    // the MCP server dies and comes back; the control plane stays open and nobody signs in
    await stop(mcp);
    mcp = startMcp();
    await waitUp();
    expect(await evidenceBecomes(200, 15_000)).toBe(200);
  }, 180_000);

  it('a locked control plane gives nothing to a restarted MCP server', async () => {
    vault.clearKey();
    await stop(mcp);
    mcp = startMcp();
    await waitUp();
    await new Promise(r => setTimeout(r, 3_000)); // time for the start-up notice and a hand-over that must not come
    expect(await evidence()).toBe(503);
  }, 180_000);
});
