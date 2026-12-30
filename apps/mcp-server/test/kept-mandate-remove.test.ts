/**
 * "Remove from this computer" (C4, owner 2026-12-30): the person removes a mandate this gateway keeps but does not use (recheck R4 F2,
 * gate-resync.ts). Runs the whole path: the control plane's REAL page-session guard and mandate router (device-rig.ts, real vault, real
 * page sessions), its REAL bridge (mcp-bridge.ts removeKeptMandate / getHeldBack, signed and sealed calls), and on the MCP side the REAL
 * internal-auth middleware with the handlers bin/http.ts mounts (lib/kept-gates.ts) over a REAL AttestationCache and GateStore on disk.
 * The kept entry is made by the real re-sync (resyncStoredGates) against an Authority Server stand-in that no longer knows the mandate.
 *
 * Not the whole MCP process (bin/http.ts starts its server on import): its `internalOnly` is stood in by the same signed-caller check
 * it uses (isInternalCallerAuthed), without its loopback and Host checks.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'node:http';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttestationCache } from '../src/lib/attestation-cache';
import { GateStore } from '../src/lib/gate-store';
import { resyncStoredGates, resyncGateRecord } from '../src/lib/gate-resync';
import { heldBackList, keptGateRemoveHandler, removeKeptGate } from '../src/lib/kept-gates';
import { gateContentHandler } from '../src/lib/gate-content-route';
import { hashGateContent } from '../src/lib/gate-content';
import { gateStoreHold } from '../src/lib/mandate-bodies';
import { decodeMandateBlob } from '@hap/core';
import { internalAuth, isInternalCallerAuthed, peerChallengeHandler, sealedBodyParser, PEER_CHALLENGE_PATH } from '../src/lib/internal-auth';
import { asKey, boundsProfile, signedBlob } from './helpers/signed-mandate';

const SECRET = 'kept-remove-secret';
const KEY = asKey();
const BOUNDS = { profile: 'kept-test@1' };
const PROFILE = boundsProfile('kept-test@1', BOUNDS);
const KEPT = 'authz_kept';
const GIVEN_AGAIN = 'the same mandate, given again';
const ACTIVE = 'authz_active';
const nowSec = () => Math.floor(Date.now() / 1000);
let GOOD = '';

const dir = mkdtempSync(join(tmpdir(), 'kept-remove-'));
const known = new Set([KEPT, ACTIVE]);
const asks = new Map<string, number>();
const sp = {
  getAttestations: async (id: string) => {
    asks.set(id, (asks.get(id) ?? 0) + 1);
    if (!known.has(id)) return { authorization_id: id, mandates: [], attestations: [], complete: false };
    return { authorization_id: id, profile_id: 'kept-test@1', bounds: BOUNDS, complete: true, revoked: false, attestations: [{ domain: 'owner', blob: GOOD, expires_at: nowSec() + 3600 }] };
  },
  getAuthorizationSummary: async () => null,
  getPublicKey: async () => KEY.publicKeyHex,
} as unknown as ConstructorParameters<typeof AttestationCache>[0];
// `let`: a test restarts the MCP server's memory (a fresh cache over the same data folder)
let cache = new AttestationCache(sp);
const gates = new GateStore(dir);
const refreshed: string[] = [];
// as bin/http.ts stores a re-synced gate (state.setGateContent with resyncGateRecord)
const resync = () => resyncStoredGates({
  cache, gates, log: () => {},
  setGateContent: (g, auth) => gates.set(g.authorizationId, { ...g, ...Object.fromEntries(Object.entries(resyncGateRecord(g, auth)).filter(([, v]) => v !== undefined)) }),
});
let rootDid = '';

let mcp: Server;
let mcpUrl = '';
// the control plane's side, imported once the MCP stand-in's address is set (mcp-bridge.ts reads it on import)
let cp: {
  gw: { port: number; unlock: () => Promise<{ token: string; cookie: string }>; close: () => Promise<void> };
  call: (port: number, method: string, path: string, o?: { headers?: Record<string, string>; body?: unknown }) => Promise<{ status: number; body: Record<string, unknown>; text: string }>;
  sessionHeaders: (s: { token: string; cookie: string }) => Record<string, string>;
  getHeldBack: () => Promise<Array<{ authorizationId: string; code: string; removable?: boolean }>>;
  pushGateContent: (d: { authorizationId: string; gateContent: { intent: string } }) => Promise<void>;
  as: { close: () => Promise<void> };
};

beforeAll(async () => {
  // The MCP server's internal side, as bin/http.ts wires it.
  const app = express();
  app.use(express.json());
  app.use(sealedBodyParser);
  app.use(internalAuth(() => SECRET, 'mcp'));
  const internalOnly = (req: Request, res: Response, next: NextFunction): void => {
    if (!isInternalCallerAuthed(req, SECRET)) { res.status(403).json({ error: 'Invalid internal secret' }); return; }
    next();
  };
  app.post(PEER_CHALLENGE_PATH, internalOnly, peerChallengeHandler(() => SECRET));
  app.get('/internal/held-back', internalOnly, (_req, res) => { res.json({ held: heldBackList(cache) }); });
  // the person's give on this computer (bin/http.ts mounts the same handler; setGateContent as SharedState stores it)
  app.post('/internal/gate-content', internalOnly, gateContentHandler({
    get cache() { return cache; },
    setGateContent: (path, authorizationId, profileId, content, opts) => gates.set(authorizationId, {
      authorizationId, path, profileId, gateContent: content, storedAt: new Date().toISOString(),
      ...Object.fromEntries(Object.entries(opts ?? {}).filter(([, v]) => v !== undefined)),
    }),
    onStored: () => {},
  }));
  app.post('/internal/kept-mandate/remove', internalOnly, keptGateRemoveHandler({ get cache() { return cache; }, gates, onRemoved: id => refreshed.push(id) }));
  mcp = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  mcpUrl = `http://127.0.0.1:${(mcp.address() as { port: number }).port}`;
  process.env.SUVEREN_MCP_INTERNAL_URL = mcpUrl;
  process.env.SUVEREN_AS_URL = 'https://www.suveren.ai';

  const bridge = await import('../../control-plane/src/lib/mcp-bridge');
  bridge.setInternalSecret(SECRET);
  const rig = await import('../../control-plane/src/__tests__/helpers/device-rig');
  const { StubAs } = await import('../../control-plane/src/__tests__/helpers/stub-as');
  const as = await new StubAs().listen();
  const gw = await rig.bootGateway({ as, mandate: { reads: { heldBack: bridge.getHeldBack, signedMandate: bridge.getSignedMandate }, kept: { remove: bridge.removeKeptMandate } } });
  cp = { gw, call: rig.call as never, sessionHeaders: rig.sessionHeaders, getHeldBack: bridge.getHeldBack as never, pushGateContent: bridge.pushGateContent as never, as };
  // this computer's device chain (the page's held-back list exists only with one); its root DID is the person's own
  const h = rig.sessionHeaders(await gw.unlock());
  const start = await rig.call(gw.port, 'POST', '/auth/device/setup/start', { headers: h, body: {} });
  expect(start.status, start.text).toBe(200);
  const fin = await rig.call(gw.port, 'POST', '/auth/device/setup/finish', { headers: h, body: { setupId: start.body.setupId, enrolmentCode: as.issueEnrolmentCode() } });
  expect(fin.status, fin.text).toBe(200);
  rootDid = String(start.body.rootDid);

  GOOD = await signedBlob(KEY, PROFILE, BOUNDS, { expires_at: nowSec() + 3600, mandate_owners: [{ did: rootDid }], gate_content_hashes: { intent: hashGateContent(GIVEN_AGAIN) } });
  for (const id of [KEPT, ACTIVE]) gates.set(id, { authorizationId: id, path: id, profileId: 'kept-test@1', gateContent: { intent: `intent of ${id}` }, storedAt: new Date().toISOString() });
}, 60_000);

afterAll(async () => {
  await cp?.gw.close();
  await cp?.as.close();
  await new Promise<void>(r => mcp.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
  delete process.env.SUVEREN_MCP_INTERNAL_URL;
});

describe('Remove from this computer (C4): page → control plane → signed internal channel → MCP server', () => {
  it('the kept entry is listed as removable; an active mandate is not listed', async () => {
    expect(await resync()).toMatchObject({ synced: 2 });
    known.delete(KEPT); // the Authority Server no longer knows it
    expect(await resync()).toMatchObject({ synced: 1, kept: 1 });
    expect(cache.withheldReason(KEPT)?.code).toBe('mandate_unknown_at_server');
    expect(cache.getAuthorization(ACTIVE)?.authorizationId).toBe(ACTIVE);
    // through the real bridge: signed call, signed answer
    expect(await cp.getHeldBack()).toEqual([expect.objectContaining({ authorizationId: KEPT, code: 'mandate_unknown_at_server', removable: true })]);
  });

  it('after a restart the page still knows it is the person\'s own (from the stored gate, not the server), so the card offers the action', async () => {
    cache = new AttestationCache(sp);   // the MCP server restarted: nothing in memory, the server still does not know it
    expect(await resync()).toMatchObject({ synced: 1, kept: 1 });
    const h = cp.sessionHeaders(await cp.gw.unlock());
    const r = await cp.call(cp.gw.port, 'GET', '/api/mandate/held-back', { headers: h });
    expect(r.status, r.text).toBe(200);
    expect(r.body.held).toEqual([expect.objectContaining({ authorizationId: KEPT, code: 'mandate_unknown_at_server', ownerIsYou: true, removable: true })]);
  });

  it('without a page session: refused, nothing removed', async () => {
    const r = await cp.call(cp.gw.port, 'POST', '/api/mandate/held-back/remove', { body: { authorizationId: KEPT } });
    expect(r.status).toBe(401);
    expect(gates.get(KEPT)).not.toBeNull();
    expect(cache.isNotServedHold(KEPT)).toBe(true);
  });

  it('the MCP route refuses an unsigned call (the AI\'s side cannot reach it)', async () => {
    const r = await fetch(`${mcpUrl}/internal/kept-mandate/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ authorizationId: KEPT }) });
    expect(r.status).toBe(403);
    expect(gates.get(KEPT)).not.toBeNull();
  });

  it('an active mandate: refused with 409, nothing removed, still honoured', async () => {
    const h = cp.sessionHeaders(await cp.gw.unlock());
    const r = await cp.call(cp.gw.port, 'POST', '/api/mandate/held-back/remove', { headers: h, body: { authorizationId: ACTIVE } });
    expect([r.status, r.body.code]).toEqual([409, 'not_kept']);
    expect(gates.get(ACTIVE)?.gateContent.intent).toBe(`intent of ${ACTIVE}`);
    expect(cache.getAuthorization(ACTIVE)?.authorizationId).toBe(ACTIVE);
    // an id this gateway does not hold at all: refused the same way
    const r2 = await cp.call(cp.gw.port, 'POST', '/api/mandate/held-back/remove', { headers: h, body: { authorizationId: 'authz_nothing' } });
    expect([r2.status, r2.body.code]).toEqual([409, 'not_kept']);
    expect(refreshed).toEqual([]);
  });

  it('the kept mandate: removed from disk and memory, no longer listed, and no longer asked about', async () => {
    const h = cp.sessionHeaders(await cp.gw.unlock());
    const r = await cp.call(cp.gw.port, 'POST', '/api/mandate/held-back/remove', { headers: h, body: { authorizationId: KEPT } });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toEqual({ ok: true });
    expect(refreshed).toEqual([KEPT]);
    // the kept copy is gone from disk (a fresh store reads the file again)
    expect(gates.get(KEPT)).toBeNull();
    const file = join(dir, 'gates.json');
    expect(existsSync(file) ? readFileSync(file, 'utf8') : '').not.toContain(KEPT);
    expect(new GateStore(dir).get(KEPT)).toBeNull();
    expect(new GateStore(dir).get(ACTIVE)).not.toBeNull();
    expect(cache.withheldReason(KEPT)).toBeUndefined();
    expect(await cp.getHeldBack()).toEqual([]);
    // the 5-minute re-check and the re-sync no longer ask the server about it
    const before = asks.get(KEPT) ?? 0;
    await cache.recheckAll();
    await resync();
    expect(asks.get(KEPT) ?? 0).toBe(before);
    // a second removal: nothing to remove
    const again = await cp.call(cp.gw.port, 'POST', '/api/mandate/held-back/remove', { headers: h, body: { authorizationId: KEPT } });
    expect([again.status, again.body.code]).toEqual([409, 'not_kept']);
  });

  it('the person gives (or renews) the same mandate again after removing it: accepted, stored, honoured (review M2)', async () => {
    known.add(KEPT);   // the server knows it again (a renewal keeps the id)
    await cp.pushGateContent({ authorizationId: KEPT, gateContent: { intent: GIVEN_AGAIN } });
    expect(new GateStore(dir).get(KEPT)?.gateContent.intent).toBe(GIVEN_AGAIN);
    expect(new GateStore(dir).get(KEPT)?.ownerDid).toBe(rootDid);
    expect(cache.getAuthorization(KEPT)?.authorizationId).toBe(KEPT);
    const before = asks.get(KEPT) ?? 0;
    await cache.recheckAll();
    expect(asks.get(KEPT) ?? 0).toBeGreaterThan(before);   // asked about again like any mandate
  });
});

describe('a removal wins against a sync already on its way (review L1) and finds a gate under any key (L2)', () => {
  const X = 'authz_race';
  function local() {
    const d = mkdtempSync(join(tmpdir(), 'kept-race-'));
    const knownHere = new Set<string>();
    let wait: Promise<void> | null = null;
    const asked = { n: 0 };
    const sp2 = {
      getAttestations: async (id: string) => {
        asked.n++;
        if (wait) await wait;
        if (!knownHere.has(id)) return { authorization_id: id, mandates: [], attestations: [], complete: false };
        return { authorization_id: id, profile_id: 'kept-test@1', bounds: BOUNDS, complete: true, revoked: false, attestations: [{ domain: 'owner', blob: GOOD, expires_at: nowSec() + 3600 }] };
      },
      getAuthorizationSummary: async () => null,
      getPublicKey: async () => KEY.publicKeyHex,
    } as unknown as ConstructorParameters<typeof AttestationCache>[0];
    const c = new AttestationCache(sp2);
    const g = new GateStore(d);
    const run = () => resyncStoredGates({ cache: c, gates: g, log: () => {}, setGateContent: (e, auth) => g.set(e.authorizationId, { ...e, ...Object.fromEntries(Object.entries(resyncGateRecord(e, auth)).filter(([, v]) => v !== undefined)) }) });
    const hold = () => { let release!: () => void; wait = new Promise<void>(r => { release = r; }); return () => { wait = null; release(); }; };
    return { d, knownHere, asked, c, g, run, hold };
  }
  const tick = () => new Promise(r => setTimeout(r, 20));

  it('a re-sync on its way: the server then knows it again, but the gate is not written back and nothing is honoured', async () => {
    const w = local();
    w.g.set(X, { authorizationId: X, path: X, profileId: 'kept-test@1', gateContent: { intent: 'i' }, storedAt: '' });
    await w.run();
    const release = w.hold();
    const p = w.run();
    await tick();
    expect(removeKeptGate({ cache: w.c, gates: w.g }, X).status).toBe(200);
    w.knownHere.add(X);
    release();
    await p;
    expect(new GateStore(w.d).get(X)).toBeNull();
    expect(w.c.getAuthorization(X)).toBeNull();
    expect(heldBackList(w.c)).toEqual([]);
    rmSync(w.d, { recursive: true, force: true });
  });

  it('the 5-minute re-check on its way: nothing cached, nothing held, and the next re-check does not ask again', async () => {
    const w = local();
    w.g.set(X, { authorizationId: X, path: X, profileId: 'kept-test@1', gateContent: { intent: 'i' }, storedAt: '' });
    await w.run();
    const release = w.hold();
    const p = w.c.recheckAll();
    await tick();
    expect(removeKeptGate({ cache: w.c, gates: w.g }, X).status).toBe(200);
    w.knownHere.add(X);
    release();
    await p;
    expect(w.c.getAuthorization(X)).toBeNull();
    expect(heldBackList(w.c)).toEqual([]);
    const before = w.asked.n;
    await w.c.recheckAll();
    await w.run();
    expect(w.asked.n).toBe(before);
    rmSync(w.d, { recursive: true, force: true });
  });

  it('a gate an older file keeps under another key: held as kept (not taken for removed), and removed under that key too', async () => {
    const w = local();
    w.g.set('legacy/path', { authorizationId: X, path: 'legacy/path', profileId: 'kept-test@1', gateContent: { intent: 'i' }, storedAt: '' });
    expect(await w.run()).toMatchObject({ kept: 1 });
    expect(heldBackList(w.c)).toEqual([expect.objectContaining({ authorizationId: X, removable: true })]);
    expect(removeKeptGate({ cache: w.c, gates: w.g }, X).status).toBe(200);
    expect(new GateStore(w.d).getAll()).toEqual([]);
    rmSync(w.d, { recursive: true, force: true });
  });
});

describe('a body kept from the Authority Server records whose mandate it is (review L7)', () => {
  it('keep() stores the owner and the mandate id from the payload it checked', () => {
    const d = mkdtempSync(join(tmpdir(), 'kept-body-'));
    const store = new GateStore(d);
    gateStoreHold(() => store).keep('authz_body', decodeMandateBlob(GOOD).payload, { scope: {}, intent: GIVEN_AGAIN });
    expect(new GateStore(d).get('authz_body')).toMatchObject({ ownerDid: rootDid, mandateId: 'mandate-test' });
    rmSync(d, { recursive: true, force: true });
  });
});
