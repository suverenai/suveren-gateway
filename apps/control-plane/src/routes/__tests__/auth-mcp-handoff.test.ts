import { describe, it, expect, vi, afterEach, beforeAll, afterAll } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import { mkdtempSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vault } from '../../lib/vault';
import { createAuthRouter } from '../auth';
import { setInternalSecret } from '../../lib/mcp-bridge';
import { asMcpPeer } from '../../__tests__/helpers/internal-peer';

// There is no default Authority Server: these routes are tested against a set one (the SUVEREN_AS_URL tier), as on an
// installed gateway. auth.ts refuses every route with `as_not_configured` without one (as-not-configured.test.ts).
const __asUrlBefore = process.env.SUVEREN_AS_URL;
beforeAll(() => { process.env.SUVEREN_AS_URL = 'https://www.suveren.ai'; });
afterAll(() => { if (__asUrlBefore === undefined) delete process.env.SUVEREN_AS_URL; else process.env.SUVEREN_AS_URL = __asUrlBefore; });


const tmp = () => mkdtempSync(join(tmpdir(), 'auth-session-'));

function startServer(vault: Vault, onSessionEstablished?: () => void) {
  const app = express();
  app.use(express.json());
  const noopAuth = (_req: express.Request, _res: express.Response, next: express.NextFunction) => next();
  const noopRateLimit = (_req: express.Request, _res: express.Response, next: express.NextFunction) => next();
  app.use('/auth', createAuthRouter(vault, noopAuth, noopRateLimit, onSessionEstablished));
  return new Promise<{ url: string; close: () => Promise<void> }>(resolve => {
    const server: Server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>(r => server.close(() => r())),
      });
    });
  });
}


// eslint-disable-next-line @typescript-eslint/no-explicit-any
let stop: (() => Promise<void>) | null = null;
const realFetch = globalThis.fetch;
afterEach(async () => { await stop?.(); stop = null; vi.unstubAllGlobals(); });

const closed = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });

/** The AS answers the session; the MCP server's /internal/configure fails `failures` times (a closed socket), then works. */
function stub(serverUrl: string, failures: number) {
  let configureCalls = 0;
  const seen: string[] = [];
  vi.stubGlobal('fetch', asMcpPeer(vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith(serverUrl)) return realFetch(url, init);
    if (url.includes('/api/auth/session')) {
      return { ok: true, status: 200, headers: { getSetCookie: () => ['hap-session=abc; Path=/; HttpOnly'] }, json: async () => ({ user: { id: 'u1' }, sessionExpiresAt: 1_800_000_000 }) } as unknown as Response;
    }
    seen.push(url);
    if (url.includes('/internal/configure')) {
      configureCalls += 1;
      if (configureCalls <= failures) throw closed();
    }
    return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
  })));
  setInternalSecret('test-secret');
  return { calls: () => configureCalls, seen };
}

const login = (url: string) => fetch(`${url}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': 'hap_test' } });

describe('POST /auth/login — the MCP server must have the session before sign-in reports success', () => {
  it('retries a closed connection to the MCP server and then succeeds', { timeout: 15_000 }, async () => {
    const vault = new Vault(tmp());
    const { url, close } = await startServer(vault); stop = close;
    const s = stub(url, 1);
    const res = await login(url);
    expect(res.status).toBe(200);
    expect(s.calls()).toBe(2);
    expect(vault.isUnlocked()).toBe(true);
  });

  it('answers 503 mcp_handoff_failed and locks the vault when the MCP server never gets the session', { timeout: 15_000 }, async () => {
    const vault = new Vault(tmp());
    const { url, close } = await startServer(vault); stop = close;
    const s = stub(url, 99);
    const res = await login(url);
    expect(res.status).toBe(503);
    const body = await res.json() as { code?: string; message?: string };
    expect(body.code).toBe('mcp_handoff_failed');
    expect(body.message).toBeTruthy();
    expect(s.calls()).toBe(4);
    expect(vault.isUnlocked()).toBe(false);
    // As logout does: the MCP server is told to drop its session, and the new session ends on the Authority Server.
    expect(s.seen.some(u => u.includes('/internal/clear-session'))).toBe(true);
    expect(s.seen.some(u => u.includes('/api/auth/logout'))).toBe(true);
  });

  it('a successful sign-in does not clear the MCP session or end the server session', { timeout: 15_000 }, async () => {
    const vault = new Vault(tmp());
    const { url, close } = await startServer(vault); stop = close;
    const s = stub(url, 0);
    expect((await login(url)).status).toBe(200);
    expect(s.seen.some(u => u.includes('/internal/clear-session'))).toBe(false);
    expect(s.seen.some(u => u.includes('/api/auth/logout'))).toBe(false);
  });
});
