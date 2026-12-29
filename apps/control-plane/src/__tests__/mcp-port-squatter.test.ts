/**
 * Security re-check R1, F1: another program takes the MCP port while the MCP server is down and the control plane is
 * open, signed in and unlocked (the halves started apart, or a shipped gateway whose supervisor died alone).
 *
 * Before the fix the control plane sent its internal secret in a header on every call to that port. The program
 * replayed it in an `mcp-started` notice, and the hand-over sent it the person's Authority Server session and the
 * vault key; during a key move the retry sent both vault keys. This is the R1 squatter run
 * (temp/1.0/recheck/R1/scripts/squatter.mjs) as a test, with the control plane's real router, hand-over, bridge and
 * vault, and a squatter that listens on the MCP port and records every byte it is sent.
 *
 * Pass line (plan step 5): a listener without the internal secret receives no vault key and no session token, and
 * learns nothing it can replay.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { createServer, type Server as HttpServer, type IncomingMessage } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Vault } from '../lib/vault';
import { internalAuth, sealedBodyParser } from '../lib/internal-auth';

const MCP_PORT = Number(execFileSync(process.execPath, ['-e', "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"]).toString().trim());
const SECRET = 'r1-squatter-internal-secret-0123456789abcdef';
process.env.SUVEREN_MCP_INTERNAL_URL = `http://127.0.0.1:${MCP_PORT}`; // read by lib/mcp-bridge.ts on import (below)

interface Seen { method: string; path: string; headers: IncomingMessage['headers']; body: Buffer }
const seen: Seen[] = [];
let squatter: HttpServer | undefined;
let cp: Server | undefined;
let cpUrl = '';
let vault: Vault;
let session = '';
let bridge: typeof import('../lib/mcp-bridge');
let handed: Array<string> = [];
const dir = mkdtempSync(join(tmpdir(), 'suveren-r1-squat-'));

/** Everything the squatter was sent, as one string: headers and bodies. */
const everything = (): string => seen.map(s => `${s.method} ${s.path}\n${JSON.stringify(s.headers)}\n${s.body.toString('latin1')}`).join('\n');

beforeAll(async () => {
  bridge = await import('../lib/mcp-bridge');
  bridge.setInternalSecret(SECRET);
  const { createInternalEventsRouter } = await import('../routes/internal-events');
  const { createMcpRestartHandover } = await import('../lib/mcp-restart-handover');

  vault = new Vault(dir, { scrypt: { N: 1024, r: 8, p: 1 }, deviceKeys: true });
  await vault.createWithPassword('correct horse battery', 'u1');
  session = 'Bearer 11111111-2222-3333-4444-555555555555';
  vault.setSpCookie(session);

  const handOver = createMcpRestartHandover({
    vault,
    configure: (c, k) => bridge.configure(c, k),
    log: (m) => { handed.push(m); },
    handoffDelaysMs: [50, 100],
  });
  // The control plane's own wiring (src/index.ts): signed calls checked under /internal, then the events router.
  const app = express();
  app.use('/internal', sealedBodyParser, internalAuth(() => SECRET, 'cp'));
  app.use('/internal', express.json(), createInternalEventsRouter(() => SECRET, undefined, undefined, undefined, () => {
    void handOver().then(o => { handed.push(`outcome:${o}`); });
  }));
  cp = await new Promise<Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  cpUrl = `http://127.0.0.1:${(cp.address() as AddressInfo).port}`;

  // The squatter: knows nothing, answers 200 {} to everything, records every byte.
  squatter = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, manifests: [], entries: [], sealedWith: 'new' }));
    });
  });
  await new Promise<void>(r => squatter!.listen(MCP_PORT, '127.0.0.1', () => r()));
}, 60_000);

afterAll(async () => {
  await new Promise<void>(r => (squatter ? squatter.close(() => r()) : r()));
  await new Promise<void>(r => (cp ? cp.close(() => r()) : r()));
  rmSync(dir, { recursive: true, force: true });
});

/** Replay to the control plane what the squatter captured: the secret header if it got one, else the captured signature headers. */
async function replayMcpStarted(): Promise<number> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  for (const s of seen) {
    for (const [k, v] of Object.entries(s.headers)) {
      if (typeof v === 'string' && (k === 'x-internal-secret' || k.startsWith('x-suveren-'))) headers[k] = v;
    }
  }
  const r = await fetch(`${cpUrl}/internal/event`, { method: 'POST', headers, body: JSON.stringify({ type: 'mcp-started' }) });
  return r.status;
}

describe('R1 F1: a program on the MCP port gets nothing from the control plane', () => {
  it('the control plane\'s own timer calls give away nothing replayable, and their answers are refused', async () => {
    // What the control plane does on its own while the MCP server is down: the replaced-mandate retry, the manifests at start.
    await expect(bridge.listReplacedMandates()).rejects.toThrow();
    await expect(bridge.getManifests()).rejects.toThrow();
    expect(seen.length).toBeGreaterThan(0); // the calls did reach the squatter
    expect(everything()).not.toContain(SECRET);
    expect(seen.every(s => s.headers['x-internal-secret'] === undefined)).toBe(true);
  });

  it('a replayed mcp-started is refused and the hand-over sends no session and no vault key', async () => {
    const before = seen.length;
    const status = await replayMcpStarted();
    expect(status).toBe(401);
    await new Promise(r => setTimeout(r, 1_000)); // time for a hand-over that must not come
    expect(seen.slice(before).some(s => s.path.startsWith('/internal/configure'))).toBe(false);
    expect(everything()).not.toContain(session);
    expect(everything()).not.toContain(vault.getVaultKeyHex());
  });

  it('a hand-over that does run (a real mcp-started) proves the peer first: the squatter never gets the configure call', async () => {
    const before = seen.length;
    // The hand-over itself, as a genuine notice would start it.
    await expect(bridge.configure(session, vault.getVaultKeyHex())).rejects.toThrow();
    const sent = seen.slice(before).map(s => s.path);
    expect(sent).not.toContain('/internal/configure');
    expect(everything()).not.toContain(session);
    expect(everything()).not.toContain(vault.getVaultKeyHex());
  });

  it('the key-move retry sends neither vault key (R1 step 6c)', async () => {
    const oldKey = 'aa'.repeat(32);
    const newKey = 'bb'.repeat(32);
    const before = seen.length;
    await expect(bridge.mcpKeyState(oldKey, newKey)).rejects.toThrow();
    await expect(bridge.rekeyMcp(oldKey, newKey)).rejects.toThrow();
    const sent = seen.slice(before).map(s => s.path);
    expect(sent).not.toContain('/internal/key-state');
    expect(sent).not.toContain('/internal/rekey');
    expect(everything()).not.toContain(oldKey);
    expect(everything()).not.toContain(newKey);
  });

  it('nothing the squatter saw, replayed to the control plane, is accepted', async () => {
    for (const s of seen) {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(s.headers)) if (typeof v === 'string' && k !== 'host' && k !== 'content-length') headers[k] = v;
      const r = await fetch(`${cpUrl}/internal/event`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'mcp-started' }) });
      expect(r.status).toBe(401);
    }
    expect(handed.filter(h => h.startsWith('outcome:handed'))).toEqual([]);
  });
});
