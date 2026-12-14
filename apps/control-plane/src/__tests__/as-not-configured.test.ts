/**
 * A gateway with no Authority Server set (no default; decided 2026-12-11) answers only /health and its page. Sign-in,
 * Connect, the /api proxy and every other route are refused with `as_not_configured` before they run — a way back from
 * an Authority Server included (a page visit gets the page, never the route behind it).
 */
import { describe, it, expect, afterAll, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { refuseWithoutAuthorityServer, AS_NOT_CONFIGURED_MESSAGE } from '../middleware/as-not-configured';
import { createAuthRouter } from '../routes/auth';
import { Vault } from '../lib/vault';

const ui = mkdtempSync(join(tmpdir(), 'as-not-configured-ui-'));
writeFileSync(join(ui, 'index.html'), '<!doctype html><title>page</title>');
mkdirSync(join(ui, 'assets'));
writeFileSync(join(ui, 'assets', 'app.js'), 'console.log(1)');
afterAll(() => rmSync(ui, { recursive: true, force: true }));

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

let routeRan = false;
async function start(): Promise<string> {
  routeRan = false;
  const app = express();
  app.use(refuseWithoutAuthorityServer(ui));
  app.get('/health', (_q, res) => { res.json({ status: 'ok' }); });
  app.get('/auth/device-setup/callback', (_q, res) => { routeRan = true; res.send('route'); });
  app.post('/auth/login', (_q, res) => { routeRan = true; res.send('route'); });
  app.get('/as-pairing', (_q, res) => { routeRan = true; res.json({}); });
  app.use(express.static(ui));
  return new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => {
      const a = s.address();
      resolve(`http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`);
    });
    servers.push(s);
  });
}

describe('refuseWithoutAuthorityServer', () => {
  it('lets /health through', async () => {
    const url = await start();
    const r = await fetch(`${url}/health`);
    expect(r.status).toBe(200);
  });

  it('serves the page for / and for any page visit, never the route behind it', async () => {
    const url = await start();
    expect(await (await fetch(`${url}/`)).text()).toContain('<title>page</title>');
    const r = await fetch(`${url}/auth/device-setup/callback?code=x`, { headers: { accept: 'text/html' } });
    expect(await r.text()).toContain('<title>page</title>');
    expect(routeRan).toBe(false);
  });

  it('lets the page files through', async () => {
    const url = await start();
    const r = await fetch(`${url}/assets/app.js`);
    expect(r.status).toBe(200);
  });

  it('refuses sign-in and every API call with as_not_configured, before the route runs', async () => {
    const url = await start();
    for (const [method, path] of [['POST', '/auth/login'], ['GET', '/as-pairing'], ['GET', '/api/x'], ['POST', '/internal/x']] as const) {
      const r = await fetch(`${url}${path}`, { method });
      expect(r.status).toBe(503);
      expect(await r.json()).toEqual({ error: 'as_not_configured', code: 'as_not_configured', message: AS_NOT_CONFIGURED_MESSAGE });
    }
    expect(routeRan).toBe(false);
  });
});

describe('the auth router with no Authority Server', () => {
  it('refuses every route with as_not_configured (no default server is ever called)', async () => {
    const before = process.env.SUVEREN_AS_URL;
    delete process.env.SUVEREN_AS_URL;
    try {
      const dir = mkdtempSync(join(tmpdir(), 'as-not-configured-vault-'));
      const app = express();
      app.use(express.json());
      const pass = (_q: express.Request, _s: express.Response, n: express.NextFunction) => n();
      app.use('/auth', createAuthRouter(new Vault(dir), pass, pass));
      const url = await new Promise<string>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => {
          const a = s.address();
          resolve(`http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`);
        });
        servers.push(s);
      });
      const r = await fetch(`${url}/auth/login`, { method: 'POST', headers: { 'x-api-key': 'hap_x' } });
      expect(r.status).toBe(503);
      expect(((await r.json()) as { error: string }).error).toBe('as_not_configured');
      rmSync(dir, { recursive: true, force: true });
    } finally {
      if (before !== undefined) process.env.SUVEREN_AS_URL = before;
    }
  });
});
