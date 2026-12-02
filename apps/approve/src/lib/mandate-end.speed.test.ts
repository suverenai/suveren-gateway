/**
 * The Mandates page reads and verifies every mandate of the person. The per-mandate work must run side by side (bounded), not one
 * mandate after another: with N mandates and a network that takes L per call, the page must not take N x (calls per mandate) x L.
 * A fake Authority Server counts the calls in flight and the longest chain of calls that had to wait for each other.
 */
import { describe, it, expect } from 'vitest';
import type { MandatePayload } from '@hap/core';
import { cardWorld, signGrant, PROFILE_ID, MANDATE_ID, AUTHZ } from './card-world';
import { readOwnMandates, mapLimit, READ_CONCURRENCY } from './mandate-end';

const LATENCY_MS = 15;
const N = 12;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function manyMandates() {
  const w = await cardWorld();
  const rows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < N; i++) {
    const authz = i === 0 ? AUTHZ : `authz_00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
    const mandateId = i === 0 ? MANDATE_ID : `mandate-${String(i + 1).padStart(4, '0')}`;
    const payload = { ...w.payload, mandate_id: mandateId };
    w.as.mandates.set(authz, { blobs: [await w.as.mandateBlob(payload)] });
    w.as.grants.set(mandateId, [await signGrant(w.rt, payload as unknown as MandatePayload, { authorizationId: authz })]);
    rows.push({ authorization_id: authz, profileId: PROFILE_ID, title: `Mandate ${i + 1}`, status: 'active', mandates: [{ domain: 'owner', expiresAt: payload.expires_at }] });
  }
  w.as.mine = rows;
  const deps = { keys: w.rt.keys, api: w.rt.api, accounts: w.rt.accounts, session: w.rt.session, now: w.as.now };
  let inflight = 0;
  let maxInflight = 0;
  let total = 0;
  const orig = w.as.call.bind(w.as);
  w.as.call = async (m, p, o) => {
    inflight++; total++; maxInflight = Math.max(maxInflight, inflight);
    try { await sleep(LATENCY_MS); return await orig(m, p, o); } finally { inflight--; }
  };
  return { ...w, deps, stats: () => ({ maxInflight, total }) };
}

describe('reading the person\'s mandates', () => {
  it('verifies the mandates side by side, within a bound, and gives the same list', async () => {
    const w = await manyMandates();
    const t0 = performance.now();
    const r = await readOwnMandates(w.deps);
    const ms = performance.now() - t0;
    if (!r.ok) throw new Error(r.code);
    const s = w.stats();
    // eslint-disable-next-line no-console
    console.log(`SPEED mandates=${N} calls=${s.total} maxInflight=${s.maxInflight} wall=${Math.round(ms)}ms (latency ${LATENCY_MS}ms/call, sequential would be ~${s.total * LATENCY_MS}ms)`);
    expect(r.items.map((m) => m.title)).toEqual(Array.from({ length: N }, (_, i) => `Mandate ${i + 1}`));
    expect(r.items.every((m) => m.version === 1)).toBe(true);
    expect(s.maxInflight, 'mandates are read in parallel').toBeGreaterThan(1);
    // each mandate asks its grants and its sealed body at the same time: two calls per worker
    expect(s.maxInflight, 'the parallelism is bounded').toBeLessThanOrEqual(READ_CONCURRENCY * 2);
  });

  it('the badge read (only: active) does not ask for the sealed bodies', async () => {
    const w = await manyMandates();
    const r = await readOwnMandates(w.deps, { only: 'active' });
    if (!r.ok) throw new Error(r.code);
    expect(r.items).toHaveLength(N);
    expect(w.as.calls.some((c) => c.path.endsWith('/body'))).toBe(false);
  });
});

describe('mapLimit', () => {
  it('keeps the order, runs at most `limit` at once, and rejects when one rejects', async () => {
    let live = 0;
    let max = 0;
    const out = await mapLimit([5, 1, 4, 2, 3, 6, 7], 3, async (n) => { live++; max = Math.max(max, live); await sleep(n); live--; return n * 2; });
    expect(out).toEqual([10, 2, 8, 4, 6, 12, 14]);
    expect(max).toBe(3);
    await expect(mapLimit([1, 2, 3], 2, async (n) => { if (n === 2) throw new Error('x'); return n; })).rejects.toThrow('x');
    expect(await mapLimit([], 4, async (n) => n)).toEqual([]);
  });
});
