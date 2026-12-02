/**
 * The phone remembers the highest grant version it verified per mandate and refuses a lower one (audit 2026-12-02, finding 5).
 * Real: hap-core's grant check, the signatures. Stood in: the server, which serves an older grant after a newer one.
 */
import { describe, it, expect } from 'vitest';
import type { MandatePayload } from '@hap/core';
import { cardWorld, signGrant, AUTHZ, MANDATE_ID, PROFILE_ID } from './card-world';
import { readOwnMandates } from './mandate-end';
import { checkGrantPinned } from './grant-check';

async function world() {
  const w = await cardWorld();
  const payload = w.payload as unknown as MandatePayload;
  const v1 = await signGrant(w.rt, payload, {}, 1);
  const v2 = await signGrant(w.rt, payload, { op: 'change' }, 2);
  w.as.mine = [{ authorization_id: AUTHZ, profileId: PROFILE_ID, title: 'Purchases', status: 'active' }];
  w.as.grants.set(MANDATE_ID, [v1, v2]);
  const deps = { keys: w.rt.keys, api: w.rt.api, accounts: w.rt.accounts, session: w.rt.session, now: w.as.now };
  return { ...w, deps, v1, v2, payload };
}

describe('the pinned grant version', () => {
  it('remembers the highest verified version, and refuses an older one the server serves later', async () => {
    const w = await world();
    expect(await readOwnMandates(w.deps)).toMatchObject({ ok: true, items: [{ version: 2 }] });
    expect(await w.rt.accounts.grantPin(MANDATE_ID)).toBe(2);
    // the server withholds the change: only version 1 is served; it still verifies, the phone does not honour it
    w.as.grants.set(MANDATE_ID, [w.v1]);
    const r = await readOwnMandates(w.deps);
    expect(r).toMatchObject({ ok: true, items: [], held: [{ authorizationId: AUTHZ, code: 'grant_invalid' }] });
    expect(await w.rt.accounts.grantPin(MANDATE_ID), 'the pin did not move down').toBe(2);
    // the newest again: honoured
    w.as.grants.set(MANDATE_ID, [w.v1, w.v2]);
    expect(await readOwnMandates(w.deps)).toMatchObject({ ok: true, items: [{ version: 2 }] });
  });

  it('an unpinned phone (first read, or app data cleared) takes the newest grant the server shows, once, then holds it', async () => {
    const w = await world();
    w.as.grants.set(MANDATE_ID, [w.v1]);
    expect(await readOwnMandates(w.deps)).toMatchObject({ ok: true, items: [{ version: 1 }] });
    expect(await w.rt.accounts.grantPin(MANDATE_ID)).toBe(1);
    w.as.grants.set(MANDATE_ID, [w.v1, w.v2]);
    expect(await readOwnMandates(w.deps)).toMatchObject({ items: [{ version: 2 }] });
    // forgetting the account clears the pins
    await w.rt.accounts.clear();
    expect(await w.rt.accounts.grantPin(MANDATE_ID)).toBe(0);
  });

  it('a pin never moves down, also when two checks finish out of order', async () => {
    const w = await world();
    await Promise.all([w.rt.accounts.notePin(MANDATE_ID, 3), w.rt.accounts.notePin(MANDATE_ID, 2), w.rt.accounts.notePin(MANDATE_ID, 1)]);
    expect(await w.rt.accounts.grantPin(MANDATE_ID)).toBe(3);
  });

  it('a grant that does not verify never raises the pin', async () => {
    const w = await world();
    const rows = [await signGrant(w.rt, w.payload, { noCheck: true }, 5)];
    const v = await checkGrantPinned(w.rt.accounts, { payload: w.payload, authorizationId: AUTHZ, chain: w.rt.session.current()!.chain, rows });
    expect(v.ok).toBe(false);
    expect(await w.rt.accounts.grantPin(MANDATE_ID)).toBe(0);
  });
});

describe('review F3 / F4', () => {
  it('two checks of one mandate that run at once: the older one cannot pass on the old floor', async () => {
    const w = await world();
    const chain = w.rt.session.current()!.chain;
    const base = { payload: w.payload, authorizationId: AUTHZ, chain };
    const [newest, older] = await Promise.all([
      checkGrantPinned(w.rt.accounts, { ...base, rows: [w.v1, w.v2] }),
      checkGrantPinned(w.rt.accounts, { ...base, rows: [w.v1] }),
    ]);
    expect(newest).toMatchObject({ ok: true, version: 2 });
    expect(older).toMatchObject({ ok: false, code: 'grant_invalid' });
    expect(await w.rt.accounts.grantPin(MANDATE_ID)).toBe(2);
  });

  it('a pin that cannot be read fails closed (not verified), it is not read as "no pin"', async () => {
    const w = await world();
    const orig = w.rt.accounts.grantPin.bind(w.rt.accounts);
    w.rt.accounts.grantPin = async () => { throw new Error('storage'); };
    expect(await readOwnMandates(w.deps)).toMatchObject({ ok: true, items: [], held: [{ code: 'grant_invalid' }] });
    w.rt.accounts.grantPin = orig;
    expect(await readOwnMandates(w.deps)).toMatchObject({ items: [{ version: 2 }] });
  });
});
