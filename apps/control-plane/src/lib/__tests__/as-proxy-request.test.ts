/**
 * The REAL proxy (http-proxy-middleware) in front of a stub upstream: which headers reach the Authority Server for a request whose body
 * the legacy guard read first, and that the body arrives intact. The page session's secrets and the browser's cookie must never arrive;
 * the device Authorization must.
 */
import { describe, it, expect, afterEach } from 'vitest';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { asProxyRequestHandler } from '../as-proxy-request';

const servers: Server[] = [];
afterEach(async () => { for (const s of servers.splice(0)) await new Promise<void>(r => { s.closeAllConnections?.(); s.close(() => r()); }); });

async function listen(app: http.RequestListener): Promise<number> {
  const s: Server = await new Promise(r => { const sv = http.createServer(app).listen(0, '127.0.0.1', () => r(sv)); });
  servers.push(s);
  return (s.address() as AddressInfo).port;
}

async function rig(cookie: string | null, parseBodyFirst: boolean) {
  const seen: Array<{ headers: http.IncomingHttpHeaders; body: string }> = [];
  const upstream = await listen((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => { seen.push({ headers: req.headers, body }); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  });
  const errors: unknown[] = [];
  const app = express();
  if (parseBodyFirst) app.use(express.json(), (req, _res, next) => { (req as unknown as { bodyParsedForProxy: boolean }).bodyParsedForProxy = true; next(); });
  app.use(createProxyMiddleware({
    target: `http://127.0.0.1:${upstream}`,
    on: { proxyReq: asProxyRequestHandler({ timeoutMs: 5000, spCookie: () => cookie }), error: (e) => { errors.push(e); } },
  }));
  const port = await listen(app);
  const post = (path: string, body: unknown) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    const payload = JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: {
      'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
      'x-suveren-session': 'PAGE-SESSION-SECRET', 'x-suveren-confirmation': 'CONFIRM', cookie: 'suveren_page=PAGE-COOKIE; other=1',
    } }, res => { let t = ''; res.on('data', c => { t += c; }); res.on('end', () => resolve({ status: res.statusCode ?? 0, text: t })); });
    r.on('error', reject);
    r.end(payload);
  });
  return { seen, errors, post };
}

describe('the /api proxy, with the body read in front of it', () => {
  it('a device session: Authorization is set, the page secrets and the browser cookie never arrive, the body arrives as parsed', async () => {
    const w = await rig('Bearer device-token-1', true);
    const r = await w.post('/api/proposals/p1/resolve', { action: 'reject', domain: 'u1', outcome: 'change_needed' });
    expect(r.status).toBe(200);
    expect(w.errors).toEqual([]);
    const h = w.seen[0].headers;
    expect(h.authorization).toBe('Bearer device-token-1');
    expect(h['x-suveren-session']).toBeUndefined();
    expect(h['x-suveren-confirmation']).toBeUndefined();
    expect(h.cookie).toBeUndefined();
    expect(JSON.stringify(h)).not.toMatch(/PAGE-SESSION-SECRET|PAGE-COOKIE|CONFIRM/);
    expect(JSON.parse(w.seen[0].body)).toEqual({ action: 'reject', domain: 'u1', outcome: 'change_needed' });
  });

  it('an account-key session: the server-side cookie replaces the browser\'s, no Authorization', async () => {
    const w = await rig('as_session=abc', true);
    expect((await w.post('/api/proposals/p1/resolve', { action: 'reject' })).status).toBe(200);
    const h = w.seen[0].headers;
    expect(h.cookie).toBe('as_session=abc');
    expect(h.authorization).toBeUndefined();
    expect(h['x-suveren-session']).toBeUndefined();
  });

  it('a request whose body was not read first is scrubbed the same way', async () => {
    const w = await rig('Bearer device-token-2', false);
    expect((await w.post('/api/proposals/p1/reject', { reason: 'no' })).status).toBe(200);
    const h = w.seen[0].headers;
    expect(h.authorization).toBe('Bearer device-token-2');
    expect(h.cookie).toBeUndefined();
    expect(h['x-suveren-session']).toBeUndefined();
  });

  it('with no AS session there is no cookie and no Authorization at all', async () => {
    const w = await rig(null, true);
    expect((await w.post('/api/proposals/p1/resolve', { action: 'reject' })).status).toBe(200);
    expect(w.seen[0].headers.cookie).toBeUndefined();
    expect(w.seen[0].headers.authorization).toBeUndefined();
  });
});
