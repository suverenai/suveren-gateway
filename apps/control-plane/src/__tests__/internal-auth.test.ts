/**
 * lib/internal-auth.ts: the signed calls between the two halves (re-check R1 F1), over a real Express server.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  H_NONCE, H_SIG, H_TS, InternalPeerUnproven, SKEW_MS, isInternalCallerAuthed, internalAuth, internalFetch,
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
    await expect(internalFetch(`${base}/internal/echo`, 'cp', SECRET, { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(InternalPeerUnproven);
    expect(got.at(-1)?.authed).toBe(false);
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

  it('a request outside the time window is refused', async () => {
    const old = String(Date.now() - SKEW_MS - 5_000);
    const res = await fetch(`${base}/internal/echo`, { method: 'POST', headers: { [H_TS]: old, [H_NONCE]: 'a'.repeat(32), [H_SIG]: 'b'.repeat(64) } });
    expect(res.status).toBe(403);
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
