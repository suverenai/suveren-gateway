/**
 * The MCP server's list of shipped profiles, as the control plane reads it, and the page's words for a mandate that server cannot hand
 * over. Real HTTP and the real signed calls; the stand-in speaks them as bin/http.ts does.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { internalAuth, peerChallengeHandler, sealedBodyParser, PEER_CHALLENGE_PATH } from '../lib/internal-auth';

const SECRET = 'shipped-profiles-secret';
const HASH = `sha256:${'a'.repeat(64)}`;
let answer: { status: number; body: unknown } = { status: 200, body: {} };
let srv: Server;
let bridge: typeof import('../lib/mcp-bridge');
let page: Server;
let by: 'person' | 'administrator' = 'person';
const port = (s: Server) => (s.address() as AddressInfo).port;
const listen = (app: express.Express) => new Promise<Server>(r => { const s = createServer(app); s.listen(0, '127.0.0.1', () => r(s)); });

beforeAll(async () => {
  const app = express();
  app.use(sealedBodyParser, internalAuth(() => SECRET, 'mcp'));
  app.post(PEER_CHALLENGE_PATH, peerChallengeHandler(() => SECRET));
  app.use((_q, res) => { if (typeof answer.body === 'string') res.status(answer.status).send(answer.body); else res.status(answer.status).json(answer.body); });
  srv = await listen(app);
  process.env.SUVEREN_MCP_INTERNAL_URL = `http://127.0.0.1:${port(srv)}`; // read by mcp-bridge.ts on import
  bridge = await import('../lib/mcp-bridge');
  bridge.setInternalSecret(SECRET);
  const { createMandateRouter } = await import('../routes/mandate');
  const cp = express();
  cp.use(express.json(), createMandateRouter(() => ({ grants: { active: () => true }, updateBy: by }) as never, { heldBack: async () => [], signedMandate: bridge.getSignedMandate }));
  page = await listen(cp);
});
afterAll(() => { delete process.env.SUVEREN_MCP_INTERNAL_URL; for (const s of [srv, page]) { s.closeAllConnections(); s.close(); } });

it('a readable list is taken', async () => {
  answer = { status: 200, body: { profiles: [{ id: 'x/garden@0.1', hash: HASH }] } };
  expect(await bridge.getShippedProfiles()).toEqual([{ id: 'x/garden@0.1', hash: HASH }]);
});
it.each([
  ['no profile loaded', { status: 200, body: { profiles: [] } }],
  ['an MCP server without the route', { status: 404, body: { error: 'not found' } }],
  ['a failure', { status: 500, body: {} }],
  ['another shape', { status: 200, body: { ids: ['x/garden@0.1'] } }],
  ['ids without their hash', { status: 200, body: { profiles: ['x/garden@0.1'] } }],
  ['one bad entry among good ones', { status: 200, body: { profiles: [{ id: 'x/garden@0.1', hash: HASH }, { id: 'x/garden@0.2', hash: 'sha256:1' }] } }],
  ['a null entry', { status: 200, body: { profiles: [null] } }],
  ['not JSON', { status: 200, body: '<html>' }],
])('%s: an error, never a list, and never "still starting"', async (_what, a) => {
  answer = a;
  await expect(bridge.getShippedProfiles(1_000)).rejects.toMatchObject({ name: 'ShippedUnreadable', starting: false });
});

it('the page reads its own sentence, never the one for the AI, and never that a live mandate ended', async () => {
  const shown = async () => {
    const r = await fetch(`http://127.0.0.1:${port(page)}/change-preview?authorizationId=authz_${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`);
    const b = await r.json() as { code: string; message: string };
    return `${r.status} ${b.code}: ${b.message}`;
  };
  answer = { status: 409, body: { error: 'Blocked: this gateway is too old … Tell the person …', code: 'GATEWAY_OUTDATED', area: 'Setup', version: '0.7' } };
  expect(await shown()).toBe('422 gateway_outdated: This mandate uses Setup 0.7, which needs a newer gateway. Update the gateway, then try again.');
  answer = { status: 409, body: { error: 'This gateway\'s copy … Tell the person.', code: 'MANDATE_COPY_MISMATCH' } };
  expect(await shown()).toBe('422 mandate_not_readable: This gateway\'s copy of the mandate does not match what was signed, so it cannot be changed here. End it and give a new one.');
  by = 'administrator';
  expect(await shown()).toMatch(/cannot be changed here\. Ask your administrator to look at it\.$/);
  answer = { status: 409, body: { error: 'No active mandate here …', code: 'MANDATE_NOT_ACTIVE' } };
  expect(await shown()).toMatch(/^422 mandate_not_active/);
});

it('nobody listens: "still starting" only shortly after the start, and only while it never answered', async () => {
  await bridge.getShippedProfiles().catch(() => {}); // it has answered
  srv.closeAllConnections();
  await new Promise(r => srv.close(r));
  await bridge.getShippedProfiles().catch(() => {}); // the kept-alive connection notices the end
  await expect(bridge.getShippedProfiles(5_000)).rejects.toMatchObject({ name: 'ShippedUnreadable', starting: false });
  vi.resetModules(); // a control plane that was just started
  const fresh = await import('../lib/mcp-bridge');
  fresh.setInternalSecret(SECRET);
  await expect(fresh.getShippedProfiles(5_000)).rejects.toMatchObject({ name: 'ShippedUnreadable', starting: true });
  await expect(fresh.getShippedProfiles(3_600_000)).rejects.toMatchObject({ name: 'ShippedUnreadable', starting: false });
});
