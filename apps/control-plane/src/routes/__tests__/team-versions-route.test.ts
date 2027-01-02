/** GET /api/mandate/versions: what the picker, the card, Edit and Extend ask. The choice itself is tested in team-version.test.ts. */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { computeProfileHash } from '@hap/core';
import { createMandateRouter } from '../mandate';

const p = (area: string, v: string, max = 600) => ({ id: `x/${area}@${v}`, name: area, version: v, boundsSchema: { keyOrder: [], fields: {} }, scopeSchema: { keyOrder: [], fields: {} }, requiredGates: [], ttl: { default: 60, max } });
const LISTED = [p('garden', '0.1'), p('garden', '0.2', 1200), p('shed', '0.1')];
const calls: string[] = [];
let srv: Server;
beforeAll(async () => {
  const as = async (_m: string, path: string) => {
    calls.push(path);
    if (path === '/api/groups') return { status: 200, body: { groups: [{ id: 'g', name: 'T' }] } };
    if (path === '/api/profiles') return { status: 200, body: { profiles: LISTED } };
    if (path.startsWith('/api/profiles/')) return { status: 200, body: LISTED.find(x => x.id === decodeURIComponent(path.slice(14))) };
    return decodeURIComponent(path).endsWith('garden@0.1') ? { status: 200, body: { config: { approvers: [], grantors: 'all' }, inheritedFrom: null } } : { status: 404, body: {} };
  };
  const app = express();
  app.use(createMandateRouter(() => ({ as, user: { id: 'u', did: 'd' }, shippedProfiles: vi.fn(async () => LISTED.map(x => ({ id: x.id, hash: computeProfileHash(x as never) }))) }) as never));
  await new Promise<void>(r => { srv = app.listen(0, '127.0.0.1', () => r()); });
});
afterAll(() => { srv.close(); });
const get = async (q: string) => { const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/versions?${q}`); return { status: r.status, body: await r.json() as any }; };

it('answers every area for itself, and asks the Authority Server for each thing once', async () => {
  const r = await get('team=g&areas=garden,shed,nowhere');
  expect(r.status).toBe(200);
  expect(r.body.areas.garden).toEqual({ profileId: 'x/garden@0.1', waits: { version: '0.2', text: 'garden 0.2 is available. An admin of "T" has to enable it first.' } });
  expect(r.body.areas.shed).toMatchObject({ code: 'profile_not_enabled', version: '0.1' });
  expect(r.body.areas.nowhere).toMatchObject({ code: 'refused' });
  expect(calls.length).toBe(new Set(calls).size);
});
it('a mandate on a version the team does not have enabled is refused', async () => {
  expect((await get(`team=g&areas=garden&held=${encodeURIComponent('x/garden@0.2')}`)).body.areas.garden).toMatchObject({ code: 'profile_not_enabled' });
  expect((await get(`team=g&areas=garden&held=${encodeURIComponent('x/garden@0.1')}`)).body.areas.garden).toMatchObject({ profileId: 'x/garden@0.1' });
});
it.each(['', 'team=g', 'team=g&areas=', 'areas=garden', 'team=g&areas=a/../b', 'team=g&areas=garden&held=a&held=b', `team=g&areas=${Array.from({ length: 61 }, (_x, i) => `a${i}`).join(',')}`])('refuses "%s"', async (q) => {
  expect((await get(q)).status).toBe(400);
});
