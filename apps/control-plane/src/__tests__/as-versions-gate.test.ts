/**
 * B1 (gate G5): the gateway page hands out no authority until the Authority Server's protocol versions are confirmed.
 *
 * Real: the state machine (`@hap/core/as-versions`), real HTTP to a stand-in Authority Server whose /api/as/compat first gives no
 * answer, then answers; real express routing with the gate mounted the way index.ts mounts it. Stood in: the routes behind the gate
 * (they only say that they ran).
 */
import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import { createServer, type Server, type RequestListener } from 'node:http';
import { AsVersionsCheck, compatNotServed } from '@hap/core/as-versions';
import { SUPPORTED_VERSIONS } from '@hap/core';
import { grantsAuthority, proxyChangeRefusable, mandateRequestRefused, refuseGrantsUntilAsVersionsConfirmed, judgeProxyChange, AS_VERSIONS_TEXTS } from '../lib/as-versions-gate';

const servers: Server[] = [];
const checks: AsVersionsCheck[] = [];
afterEach(async () => {
  for (const c of checks.splice(0)) c.stop();
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

function listen(app: RequestListener | express.Express): Promise<string> {
  const s = createServer(app as RequestListener);
  servers.push(s);
  return new Promise((resolve) => s.listen(0, '127.0.0.1', () => {
    const a = s.address();
    resolve(`http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`);
  }));
}

/** A stand-in Authority Server: `mode` decides what /api/as/compat answers. */
async function standInAs() {
  const as = { mode: 'down' as 'down' | 'ok' | 'old' | 'gone', compatCalls: 0 };
  const url = await listen((req: Parameters<RequestListener>[0], res: Parameters<RequestListener>[1]) => {
    if (req.url !== '/api/as/compat') { res.writeHead(404).end(); return; }
    as.compatCalls++;
    if (as.mode === 'down') { res.writeHead(502).end('bad gateway'); return; }
    if (as.mode === 'gone') { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(as.mode === 'ok' ? { protocolVersion: '0.7', supportedVersions: ['0.7'] } : { protocolVersion: '0.6', supportedVersions: ['0.6'] }));
  });
  return { as, url };
}

async function gateway(asUrl: string, firstRetryMs = 60_000) {
  const check = new AsVersionsCheck({
    fetchCompat: async () => {
      const res = await fetch(`${asUrl}/api/as/compat`);
      if (res.status === 404) throw compatNotServed(404);
      if (!res.ok) throw new Error(String(res.status));
      return res.json();
    },
    ours: SUPPORTED_VERSIONS,
    firstRetryMs, maxRetryMs: Math.max(firstRetryMs, 60_000),
  });
  checks.push(check);
  check.start();
  const ran: string[] = [];
  const app = express();
  app.use(refuseGrantsUntilAsVersionsConfirmed({ check, waitMs: 2_000 }));
  const route = (name: string) => (_q: express.Request, res: express.Response) => { ran.push(name); res.json({ ok: true }); };
  app.post('/api/mandate/sign', route('sign'));
  app.post('/api/mandate/revoke', route('revoke'));
  app.post('/device-decision/:id/approve', route('approve'));
  app.post('/device-decision/:id/reject', route('reject'));
  app.post('/api/team-changes/:t/remove', route('team-remove'));
  app.put('/api/gateway-settings', route('settings'));
  // the /api proxy, as index.ts guards it
  app.use((req, res, next) => {
    if (!req.path.startsWith('/api/')) { next(); return; }
    judgeProxyChange({ check, waitMs: 2_000 }, req, res, () => { ran.push(`proxy ${req.method} ${req.path}`); res.json({ ok: true }); });
  });
  return { url: await listen(app), check, ran };
}

const post = (url: string, method = 'POST') => fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });

describe('which requests hand out authority', () => {
  it('giving, approving, team list changes and pairing are; ending, rejecting, withdrawing and reads are not', () => {
    for (const [m, p] of [
      ['POST', '/api/mandate/sign'], ['POST', '/api/mandate/prepare'], ['POST', '/api/mandate/change'], ['POST', '/api/mandate/renew'],
      ['POST', '/api/mandate/give-on-phone'], ['POST', '/api/mandate/confirm-identity'], ['POST', '/internal/mandate'], ['POST', '/internal/mandate/offer'],
      ['POST', '/device-decision/p1/approve'], ['POST', '/device-decision/p1/check'], ['POST', '/device-decision/p1/resolve'],
      ['POST', '/api/team-join/admin/t/u/add'], ['POST', '/api/team-changes/t/remove'], ['POST', '/api/team-leave/t'], ['DELETE', '/api/team-changes/t/handover'],
      ['POST', '/auth/device/pairing/admit/start'], ['POST', '/auth/device/pairing/join/confirm'], ['POST', '/auth/device/dashboard-passkeys/r1/approve'],
      // spellings a second parser might read differently
      ['POST', '/API/Mandate/Sign/'], ['POST', '//api//mandate/sign'], ['POST', '/api/mandate/%73ign'], ['POST', '/api/mandate/sign?x=1'],
    ]) expect(grantsAuthority(m, p), `${m} ${p}`).toBe(true);
    for (const [m, p] of [
      ['POST', '/api/mandate/revoke'], ['DELETE', '/api/mandate/give-on-phone/m1'], ['POST', '/api/mandate/forget-identity'],
      ['POST', '/device-decision/p1/reject'], ['POST', '/device-decision/p1/withdraw'], ['GET', '/device-decision/approve-way'],
      ['GET', '/api/team-changes/t'], ['POST', '/auth/login'], ['POST', '/auth/unlock'], ['PUT', '/api/gateway-settings'],
      ['POST', '/auth/device/pairing/cancel'],
    ]) expect(grantsAuthority(m, p), `${m} ${p}`).toBe(false);
  });

  it('through the /api proxy every change is refusable except ending a mandate, rejecting and withdrawing', () => {
    for (const [m, p] of [['POST', '/api/proposals/p1/approve'], ['POST', '/api/proposals/p1/resolve'], ['POST', '/api/as/mandate'], ['POST', '/api/groups'],
      ['POST', '/api/groups/join'], ['DELETE', '/api/groups/join'], ['PUT', '/api/anything'], ['POST', '/api/proposals']]) {
      expect(proxyChangeRefusable(m, p), `${m} ${p}`).toBe(true);
    }
    for (const [m, p] of [['GET', '/api/proposals'], ['POST', '/api/authorizations/a1/revoke'], ['POST', '/api/authorizations/a1/delete'],
      ['POST', '/api/attestations/a1/revoke'], ['POST', '/api/proposals/p1/reject'], ['POST', '/api/proposals/p1/withdraw']]) {
      expect(proxyChangeRefusable(m, p), `${m} ${p}`).toBe(false);
    }
    // the take-away paths are POST routes: another method on them is refused like any change
    expect(proxyChangeRefusable('PUT', '/api/authorizations/a1/revoke')).toBe(true);
    expect(proxyChangeRefusable('DELETE', '/api/proposals/p1/reject')).toBe(true);
  });

  it('below every route: the ceremony\'s request of a mandate is refused until the versions are confirmed (a give finished in the background)', () => {
    for (const s of ['checking', 'unreachable', 'incompatible'] as const) {
      expect(mandateRequestRefused('POST', '/api/as/mandate', s), s).toBe(true);
      expect(mandateRequestRefused('POST', '//api/as/mandate/', s), s).toBe(true);
    }
    expect(mandateRequestRefused('POST', '/api/as/mandate', 'compatible')).toBe(false);
    expect(mandateRequestRefused('GET', '/api/as/mandate', 'unreachable')).toBe(false);
    expect(mandateRequestRefused('POST', '/api/authorizations/a1/revoke', 'unreachable')).toBe(false);
  });
});

describe('the gate, wired as index.ts wires it, against a real stand-in Authority Server', () => {
  it('no answer from /api/as/compat: changes that hand out authority are refused; ending, rejecting and local settings pass', async () => {
    const { url: asUrl } = await standInAs();
    const g = await gateway(asUrl);

    for (const path of ['/api/mandate/sign', '/device-decision/p1/approve', '/api/team-changes/t1/remove', '/api/proposals/p1/approve', '/api/groups']) {
      const r = await post(`${g.url}${path}`);
      expect(r.status, path).toBe(503);
      expect(await r.json(), path).toEqual({ error: 'as_versions_unconfirmed', code: 'as_versions_unconfirmed', message: AS_VERSIONS_TEXTS.unconfirmed });
    }
    for (const path of ['/api/mandate/revoke', '/device-decision/p1/reject', '/api/authorizations/a1/revoke', '/api/proposals/p1/reject']) {
      expect((await post(`${g.url}${path}`)).status, path).toBe(200);
    }
    expect((await post(`${g.url}/api/gateway-settings`, 'PUT')).status).toBe(200);
    expect((await fetch(`${g.url}/api/proposals`)).status).toBe(200);
    expect(g.ran).toEqual(['revoke', 'reject', 'proxy POST /api/authorizations/a1/revoke', 'proxy POST /api/proposals/p1/reject', 'settings', 'proxy GET /api/proposals']);
    expect(g.check.state).toBe('unreachable');
  });

  it('once the server answers with a common version, the next change asks again and goes through', async () => {
    const { as, url: asUrl } = await standInAs();
    const g = await gateway(asUrl, 200);
    expect((await post(`${g.url}/api/mandate/sign`)).status).toBe(503);
    g.check.stop(); // no timer: only the request itself can ask again
    as.mode = 'ok';
    await new Promise((r) => setTimeout(r, 250));
    expect((await post(`${g.url}/api/mandate/sign`)).status).toBe(200);
    expect(g.check.state).toBe('compatible');
    expect((await post(`${g.url}/api/proposals/p1/approve`)).status).toBe(200);
    expect(g.ran).toEqual(['sign', 'proxy POST /api/proposals/p1/approve']);
  });

  it('requests while the server does not answer do not turn into a stream of checks (review finding 7)', async () => {
    const { as, url: asUrl } = await standInAs();
    const g = await gateway(asUrl);
    await g.check.check();
    const before = as.compatCalls;
    for (let i = 0; i < 10; i++) expect((await post(`${g.url}/api/mandate/sign`)).status).toBe(503);
    expect(as.compatCalls - before).toBe(0);
  });

  it('a server without a common version: refused as incompatible; requests do not ask again (the 10-minute timer does)', async () => {
    const { as, url: asUrl } = await standInAs();
    as.mode = 'old';
    const g = await gateway(asUrl);
    const r = await post(`${g.url}/device-decision/p1/approve`);
    expect(r.status).toBe(503);
    expect(((await r.json()) as { code?: string }).code).toBe('as_incompatible');
    const calls = as.compatCalls;
    as.mode = 'ok';
    expect((await post(`${g.url}/api/mandate/sign`)).status).toBe(503);
    expect(as.compatCalls, 'a request does not ask again').toBe(calls);
    expect(g.ran).toEqual([]);
  });

  it('a server without /api/as/compat (404): refused as incompatible', async () => {
    const { as, url: asUrl } = await standInAs();
    as.mode = 'gone';
    const g = await gateway(asUrl);
    const r = await post(`${g.url}/api/mandate/sign`);
    expect(r.status).toBe(503);
    expect(((await r.json()) as { code?: string }).code).toBe('as_incompatible');
    expect(g.check.state).toBe('incompatible');
  });

  it('a request right after the start waits for the first answer instead of being refused for a race', async () => {
    const { as, url: asUrl } = await standInAs();
    as.mode = 'ok';
    const g = await gateway(asUrl);
    expect((await post(`${g.url}/api/mandate/sign`)).status).toBe(200);
  });
});
