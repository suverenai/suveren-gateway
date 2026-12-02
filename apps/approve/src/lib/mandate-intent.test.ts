/**
 * The intent of a mandate on the phone (mandate-intent.ts): the sealed body is opened with the phone's own key and shown only when its
 * hash equals the intent hash of the mandate the person signed. Real: hap-core sealing, the grant check, the hash. Stood in: the server.
 */
import { describe, it, expect } from 'vitest';
import { computeIntentHash, encryptProposalContent } from '@hap/core';
import { cardWorld, AUTHZ, MANDATE_ID } from './card-world';
import { readMandateIntent, openMandateBody } from './mandate-intent';
import type { MandatePayload } from '@hap/core/browser';

const INTENT = 'Why: quotes wait two days.';

async function world(o: { signedIntent?: string; body?: Record<string, unknown> | null; version?: number } = {}) {
  const w = await cardWorld({ mandate: { gate_content_hashes: { intent: computeIntentHash(o.signedIntent ?? INTENT) } } });
  const sealed = o.body === null ? null : await encryptProposalContent(
    { v: 1, mandate_id: MANDATE_ID, mandate_version: o.version ?? 1, scope: { currency: 'EUR' }, intent: INTENT, ...(o.body ?? {}) },
    [{ did: w.keys.keyId, publicKey: w.keys.readPub }],
  );
  const orig = w.as.call.bind(w.as);
  let asked = 0;
  w.as.call = async (m, p, opts) => {
    if (m === 'GET' && p === `/api/mandates/${MANDATE_ID}/body`) {
      asked++;
      return { status: 200, body: { bodies: sealed ? [{ mandate_id: MANDATE_ID, mandate_version: o.version ?? 1, ciphertext: sealed.content.ciphertext, device_key: sealed.content.encrypted_keys[w.keys.keyId], granted: true }] : [] } };
    }
    return orig(m, p, opts);
  };
  const deps = { api: w.rt.api, session: w.rt.session, accounts: w.rt.accounts, keys: w.rt.keys, now: w.as.now };
  return { ...w, deps, asked: () => asked };
}

describe('the intent of a mandate on the phone', () => {
  it('shows the intent when the body opens and its hash is the signed one', async () => {
    const w = await world();
    expect(await readMandateIntent(w.deps, AUTHZ)).toBe(INTENT);
  });

  it('shows nothing when the body does not match the signed intent hash', async () => {
    const w = await world({ signedIntent: 'Something else that was signed.' });
    expect(await readMandateIntent(w.deps, AUTHZ)).toBeNull();
    expect(w.asked(), 'the body was read, then refused').toBe(1);
  });

  it('shows nothing when there is no body (a mandate given before device keys)', async () => {
    expect(await readMandateIntent((await world({ body: null })).deps, AUTHZ)).toBeNull();
  });

  it('shows nothing when the body names another mandate or version', async () => {
    expect(await readMandateIntent((await world({ body: { mandate_id: 'mandate-other' } })).deps, AUTHZ)).toBeNull();
    expect(await readMandateIntent((await world({ version: 2 })).deps, AUTHZ)).toBeNull();
  });

  it('shows nothing for a mandate that is not this person\'s, or has no grant that verifies', async () => {
    const other = await cardWorld({ ownerDid: 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK', mandate: { gate_content_hashes: { intent: computeIntentHash(INTENT) } } });
    expect(await readMandateIntent({ api: other.rt.api, session: other.rt.session, accounts: other.rt.accounts, keys: other.rt.keys, now: other.as.now }, AUTHZ)).toBeNull();
    const none = await cardWorld({ grant: { none: true }, mandate: { gate_content_hashes: { intent: computeIntentHash(INTENT) } } });
    expect(await readMandateIntent({ api: none.rt.api, session: none.rt.session, accounts: none.rt.accounts, keys: none.rt.keys, now: none.as.now }, AUTHZ)).toBeNull();
  });
});

describe('the opened body: title and extra members (0.51.2)', () => {
  const open = (w: Awaited<ReturnType<typeof world>>) => openMandateBody(w.deps, w.rt.session.bearer()!, w.payload as unknown as MandatePayload, 1);

  it('returns the sealed title with the intent and the scope', async () => {
    const w = await world({ body: { title: '  Weekly supplier orders ' } });
    expect(await open(w)).toEqual({ intent: INTENT, scope: { currency: 'EUR' }, title: 'Weekly supplier orders' });
  });

  it('accepts a body without a title, and members it does not know', async () => {
    expect(await open(await world())).toEqual({ intent: INTENT, scope: { currency: 'EUR' } });
    expect(await open(await world({ body: { future_member: { a: 1 } } }))).toMatchObject({ intent: INTENT });
  });

  it('drops a title that is not a string, empty, or longer than 200 characters; the intent still shows', async () => {
    for (const title of [42, '', '   ', 'x'.repeat(201), { a: 1 }]) {
      const b = await open(await world({ body: { title } }));
      expect(b).toEqual({ intent: INTENT, scope: { currency: 'EUR' } });
    }
    expect((await open(await world({ body: { title: 'x'.repeat(200) } })))?.title).toHaveLength(200);
  });

  it('shows no title when the body does not match the signed intent hash', async () => {
    expect(await open(await world({ signedIntent: 'Something else.', body: { title: 'Forged' } }))).toBeNull();
  });
});
