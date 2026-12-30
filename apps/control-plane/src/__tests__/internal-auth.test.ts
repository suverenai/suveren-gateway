/**
 * lib/internal-auth.ts: the signed calls between the two halves (re-check R1 F1), over a real Express server.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  H_BOOT, H_NONCE, H_SIG, H_TS, InternalPeerUnproven, requestMac, SKEW_MS, isInternalCallerAuthed, internalAuth, internalFetch,
  peerChallengeHandler, provePeer, sealedBodyParser, PEER_CHALLENGE_PATH,
} from '../lib/internal-auth';

const SECRET = 'internal-auth-test-secret';
let server: Server;
let base = '';
const got: Array<{ body: unknown; authed: boolean }> = [];

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(sealedBodyParser);
  app.use(internalAuth(() => SECRET, 'mcp'));
  app.post(PEER_CHALLENGE_PATH, peerChallengeHandler(() => SECRET));
  app.all('/internal/echo', (req, res) => {
    const authed = isInternalCallerAuthed(req, SECRET);
    got.push({ body: req.body, authed });
    if (!authed) { res.status(403).json({ error: 'no' }); return; }
    res.json({ echo: req.body });
  });
  server = await new Promise<Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));

describe('internal-auth', () => {
  it('a signed call with a sealed body reaches the route as plain JSON, and its answer is verified', async () => {
    const res = await internalFetch(`${base}/internal/echo?x=1`, 'mcp', SECRET, { method: 'POST', body: JSON.stringify({ a: 1 }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ echo: { a: 1 } });
  });

  it('the peer challenge resolves only for the peer', async () => {
    await expect(provePeer(base, 'mcp', SECRET)).resolves.toBeUndefined();
    await expect(provePeer(base, 'mcp', 'another-secret')).rejects.toBeInstanceOf(InternalPeerUnproven);
  });

  it('a call signed for the other direction is not accepted (no reflection)', async () => {
    const before = got.filter(g => g.authed).length;
    await expect(internalFetch(`${base}/internal/echo`, 'cp', SECRET, { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(InternalPeerUnproven);
    expect(got.filter(g => g.authed).length).toBe(before);
  });

  it('a replayed request is refused', async () => {
    // Capture a real signed request by sending it through a recorder, then replay its headers and body twice.
    let captured: { headers: Record<string, string>; body: Buffer } | null = null;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      captured = { headers: init.headers as Record<string, string>, body: Buffer.from(init.body as Uint8Array) };
      return realFetch(url, init);
    }) as typeof fetch;
    try {
      await internalFetch(`${base}/internal/echo`, 'mcp', SECRET, { method: 'POST', body: JSON.stringify({ n: 1 }) });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(captured).not.toBeNull();
    const again = await realFetch(`${base}/internal/echo`, { method: 'POST', headers: captured!.headers, body: captured!.body });
    expect(again.status).toBe(403);
  });

  it('a request outside the time window is refused, though correctly signed', async () => {
    const old = String(Date.now() - SKEW_MS - 5_000);
    const nonce = 'c'.repeat(32);
    const sig = requestMac(SECRET, 'mcp', '', 'POST', PEER_CHALLENGE_PATH, old, nonce, Buffer.alloc(0));
    const res = await fetch(`${base}${PEER_CHALLENGE_PATH}`, { method: 'POST', headers: { [H_TS]: old, [H_NONCE]: nonce, [H_SIG]: sig, [H_BOOT]: '' } });
    expect(res.status).toBe(401);
    const now = String(Date.now());
    const ok = await fetch(`${base}${PEER_CHALLENGE_PATH}`, { method: 'POST', headers: { [H_TS]: now, [H_NONCE]: 'd'.repeat(32), [H_SIG]: requestMac(SECRET, 'mcp', '', 'POST', PEER_CHALLENGE_PATH, now, 'd'.repeat(32), Buffer.alloc(0)), [H_BOOT]: '' } });
    expect(ok.status).toBe(200); // the same request in time passes: the window is what refused it
  });

  it('a request a listener captured is refused by the peer after its restart (another boot id)', async () => {
    const { createServer } = await import('node:http');
    const port = Number(new URL(base).port) + 0;
    // A second peer on its own port: a fresh module, so a fresh boot id (a restart).
    const restartedPeer = async (): Promise<{ url: string; close: () => Promise<void>; hits: number[] }> => {
      vi.resetModules();
      const fresh = await import('../lib/internal-auth');
      const hits: number[] = [];
      const app = express();
      app.use(fresh.sealedBodyParser);
      app.use(fresh.internalAuth(() => SECRET, 'mcp'));
      app.post(fresh.PEER_CHALLENGE_PATH, fresh.peerChallengeHandler(() => SECRET));
      app.post('/internal/echo', (req, res) => { hits.push(1); if (!fresh.isInternalCallerAuthed(req, SECRET)) { res.status(403).end(); return; } res.json({ ran: true }); });
      const srv = await new Promise<Server>(r => { const s2 = app.listen(0, '127.0.0.1', () => r(s2)); });
      return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, close: () => new Promise<void>(r => srv.close(() => r())), hits };
    };
    expect(port).toBeGreaterThan(0);
    const first = await restartedPeer();
    // Prove the first start, then capture what the caller sends it (as a listener on that address would).
    let captured: { headers: Record<string, string>; body: Buffer } | null = null;
    const realFetch = globalThis.fetch;
    await internalFetch(`${first.url}/internal/echo`, 'mcp', SECRET, { method: 'POST', body: '{}' });
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      if (String(url).endsWith('/internal/echo')) captured = { headers: init.headers as Record<string, string>, body: Buffer.from(init.body as Uint8Array) };
      return realFetch(url, init);
    }) as typeof fetch;
    try { await internalFetch(`${first.url}/internal/echo`, 'mcp', SECRET, { method: 'POST', body: JSON.stringify({ secret: 'payload' }) }); } finally { globalThis.fetch = realFetch; }
    await first.close();
    const second = await restartedPeer();
    const replay = await realFetch(`${second.url}/internal/echo`, { method: 'POST', headers: { ...captured!.headers }, body: captured!.body });
    expect(replay.status).toBe(403);
    await second.close();
    void createServer;
  });

  it('a redirect from the address is not followed (a listener cannot relay to the real peer)', async () => {
    const { createServer } = await import('node:http');
    let peerHits = 0;
    const counting = express();
    counting.use((_req, _res, next) => { peerHits++; next(); });
    const squat = createServer((req, res) => { res.writeHead(307, { location: `${base}${req.url}` }); res.end(); });
    await new Promise<void>(r => squat.listen(0, '127.0.0.1', () => r()));
    const squatUrl = `http://127.0.0.1:${(squat.address() as AddressInfo).port}`;
    const before = got.length;
    await expect(internalFetch(`${squatUrl}/internal/echo`, 'mcp', SECRET, { method: 'POST', body: '{"x":1}' })).rejects.toThrow();
    expect(got.length).toBe(before); // the real peer never got the request
    await new Promise<void>(r => squat.close(() => r()));
    expect(peerHits).toBe(0);
  });

  it('a signed call without a body gives the route an empty body', async () => {
    const res = await internalFetch(`${base}/internal/echo`, 'mcp', SECRET, { method: 'GET' });
    expect(await res.json()).toEqual({ echo: {} });
  });

  it('the secret itself still opens the routes for a caller that has it (test stacks), and nothing else does', async () => {
    const ok = await fetch(`${base}/internal/echo`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-secret': SECRET }, body: '{"b":2}' });
    expect(ok.status).toBe(200);
    const no = await fetch(`${base}/internal/echo`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-secret': 'wrong' }, body: '{}' });
    expect(no.status).toBe(403);
  });

  it('the two copies of the module are identical', () => {
    const cp = readFileSync(join(__dirname, '../lib/internal-auth.ts'), 'utf8');
    const mcp = readFileSync(join(__dirname, '../../../mcp-server/src/lib/internal-auth.ts'), 'utf8');
    expect(mcp).toBe(cp);
  });
});
