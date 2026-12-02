/**
 * Ending a mandate on the phone (mandate-end.ts), against the card world: a mandate signed by the fake Authority Server under the pinned
 * key, granted by this phone with its check; FakeAs stores a posted revoke only when hap-core verifies it against the newest grant.
 */
import { describe, it, expect } from 'vitest';
import { verifyGrant, buildGrant, signedBytes, b64uEncode, randomBytes, rootKeyFromRecoveryCode, buildReceipt, grantHash, signObject, type MandateGrant } from '@hap/core/device-keys';
import { GRANT_FIXED_MEMBERS } from '@hap/core/mandate-grant';
import { PeerComputer, addWithRoot } from './test-kit';
import { computeProfileHash } from '@hap/core';
import { cardWorld, PROFILE, AUTHZ, MANDATE_ID, PROFILE_ID } from './card-world';
import { readOwnMandates, EndDriver } from './mandate-end';

async function world(o: Parameters<typeof cardWorld>[0] = {}) {
  const w = await cardWorld(o);
  w.as.mine = [{ authorization_id: AUTHZ, profileId: PROFILE_ID, title: 'Purchases', status: 'active', mandates: [{ domain: 'owner', expiresAt: w.payload.expires_at }] }];
  const deps = { keys: w.rt.keys, api: w.rt.api, accounts: w.rt.accounts, session: w.rt.session, now: w.as.now };
  return { ...w, deps };
}

describe('ending a mandate on the phone', () => {
  it('lists this person\'s granted mandate with its newest verified version', async () => {
    const w = await world();
    const r = await readOwnMandates(w.deps);
    expect(r).toMatchObject({ ok: true, items: [{ authorizationId: AUTHZ, mandateId: MANDATE_ID, version: 1, title: 'Purchases' }] });
  });

  it('does not offer a mandate without a grant that verifies, nor someone else\'s, nor a revoked one', async () => {
    expect(await readOwnMandates((await world({ grant: { none: true } })).deps)).toMatchObject({ ok: true, items: [] });
    expect(await readOwnMandates((await world({ ownerDid: 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK' })).deps)).toMatchObject({ ok: true, items: [] });
    expect(await readOwnMandates((await world({ grant: { noCheck: true } })).deps)).toMatchObject({ ok: true, items: [] });
    const w = await world();
    w.as.mine[0].status = 'revoked';
    expect(await readOwnMandates(w.deps)).toMatchObject({ ok: true, items: [] });
  });

  it('the revoke is signed by this phone, without a touch, over the members of the newest grant; it verifies and is final', async () => {
    const w = await world();
    const r = await readOwnMandates(w.deps);
    if (!r.ok) throw new Error(r.code);
    const before = w.rt.check.proved.length;
    const d = new EndDriver(w.deps);
    d.open(r.items[0]);
    await d.end();
    expect(d.get()).toMatchObject({ step: 'done' });
    expect(w.rt.check.proved.length, 'no touch').toBe(before);
    const posted = w.as.postedGrants.at(-1)!;
    expect(posted.op).toBe('revoke');
    expect(posted.check).toBeNull();
    const g = posted.grant as MandateGrant;
    expect(g.key_id).toBe(w.account.key_id);
    await verifyGrant({ grant: g, sig: posted.sig }, { chain: await w.as.state(), mandateFields: r.items[0].fields, expect: { ops: ['revoke'], mandate_id: MANDATE_ID, mandate_version: 1 } });
    // once revoked it is not offered again
    expect(await readOwnMandates(w.deps)).toMatchObject({ ok: true, items: [] });
  });

  it('a refusal by the Authority Server is said; the mandate still runs', async () => {
    const w = await world();
    const r = await readOwnMandates(w.deps);
    if (!r.ok) throw new Error(r.code);
    const orig = w.as.call.bind(w.as);
    w.as.call = async (m, p, o) => (m === 'POST' && p.endsWith('/grants') ? { status: 409, body: { approved: false, errors: [{ code: 'MANDATE_REVOKED', message: 'x' }] } } : orig(m, p, o));
    const d = new EndDriver(w.deps);
    d.open(r.items[0]);
    await d.end();
    expect(d.get()).toMatchObject({ step: 'failed', error: expect.stringContaining('still runs') });
  });
});

describe('ended mandates (Revoked tab): what the phone verified of the end', () => {
  /** Another computer of this person ends the mandate: a revoke signed with its device key over the newest grant's members. */
  async function endedOnComputer(tamper = false, otherAuthorization = false) {
    const w = await world();
    const root = await rootKeyFromRecoveryCode(w.recoveryCode);
    const computer = await PeerComputer.create('Office Mac');
    await addWithRoot(w.as, root, computer);
    await w.rt.session.open();
    const state = await w.as.state();
    const top = w.as.grants.get(MANDATE_ID)![0];
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(top.grant as Record<string, unknown>)) if (!(GRANT_FIXED_MEMBERS as readonly string[]).includes(k)) fields[k] = v;
    if (otherAuthorization) fields.authorization_id = 'authz_00000000-0000-4000-8000-0000000000ff';
    const g = buildGrant({ op: 'revoke', owner_did: w.account.root_did, key_id: computer.keyId, chain_seq: state.head.seq, chain_head: state.head.hash, mandate_id: MANDATE_ID, mandate_version: 1, granted_at: w.as.now(), nonce: b64uEncode(randomBytes(16)) }, fields);
    let sig = b64uEncode(await computer.sign(signedBytes(g)));
    if (tamper) sig = sig.slice(0, -4) + 'AAAA';
    w.as.grants.set(MANDATE_ID, [...w.as.grants.get(MANDATE_ID)!, { mandate_version: 1, op: 'revoke', grant: g, sig, check: null }]);
    w.as.mine[0].status = 'revoked';
    return w;
  }

  it('a revoke that verifies on the chain names the computer that ended it', async () => {
    const w = await endedOnComputer();
    expect(await readOwnMandates(w.deps)).toMatchObject({ ok: true, items: [], ended: [{ title: 'Purchases', end: { by: 'Office Mac' } }] });
  });

  it('a revoke that names another authorization of the mandate does not end this one: no device named, the end is only reported', async () => {
    const w = await endedOnComputer(false, true);
    expect(await readOwnMandates(w.deps)).toMatchObject({ ok: true, ended: [{ title: 'Purchases', end: null }] });
  });

  it('a revoke row that does not verify names no device: the end is only the Authority Server\'s word, the verified grant is what is listed', async () => {
    const w = await endedOnComputer(true);
    const r = await readOwnMandates(w.deps);
    expect(r).toMatchObject({ ok: true, items: [], ended: [{ title: 'Purchases', end: null }] });
  });

  it('a row the Authority Server calls revoked with no verified grant of this person is not listed', async () => {
    const w = await endedOnComputer(true);
    w.as.grants.set(MANDATE_ID, []);
    expect(await readOwnMandates(w.deps)).toMatchObject({ ok: true, items: [], ended: [] });
  });

  it('an ended mandate carries what the signed mandate says, not the list\'s', async () => {
    const w = await endedOnComputer();
    w.as.mine[0].deferredCommitmentDomains = [];
    const r = await readOwnMandates(w.deps);
    expect(r).toMatchObject({ ok: true, ended: [{ mode: 'review', expiresAt: w.as.now() + 86400 }] });
  });

  it('a revoke made on this phone is listed as ended on this phone', async () => {
    const w = await world();
    const r = await readOwnMandates(w.deps);
    if (!r.ok) throw new Error(r.code);
    const d = new EndDriver(w.deps);
    d.open(r.items[0]);
    await d.end();
    w.as.mine[0].status = 'revoked';
    expect(await readOwnMandates(w.deps)).toMatchObject({ ok: true, items: [], ended: [{ title: 'Purchases', end: { by: 'My iPhone' } }] });
  });
});

// On-hold mockup v2 (maintainer 2026-11-24, DEC-109/110/111): what the phone's own check holds back, and a give no computer took in.
describe('on hold on the phone (mockup v2)', () => {
  it('a mandate without any grant is held back as "given without your touch"; one with a grant that does not verify, by its check code', async () => {
    const none = await readOwnMandates((await world({ grant: { none: true } })).deps);
    expect(none).toMatchObject({ ok: true, items: [], held: [{ authorizationId: AUTHZ, title: 'Purchases', code: 'mandate_not_granted' }] });
    const noCheck = await readOwnMandates((await world({ grant: { noCheck: true } })).deps);
    expect(noCheck.ok && noCheck.held.length).toBe(1);
    expect(noCheck.ok && noCheck.held[0].code).toBeTruthy();
  });

  it('given here, no computer receipt after 10 minutes: names the computer; before 10 minutes or with nothing to name: nothing', async () => {
    const w = await world();
    const root = await rootKeyFromRecoveryCode(w.recoveryCode);
    await addWithRoot(w.as, root, await PeerComputer.create('Office Mac'));
    await w.rt.session.open();
    const top = w.as.grants.get(MANDATE_ID)![0];
    const at = (top.grant as { granted_at: number }).granted_at;
    const early = await readOwnMandates({ ...w.deps, now: () => at + 60 });
    expect(early.ok && early.items[0].notReceivedBy).toBeNull();
    const late = await readOwnMandates({ ...w.deps, now: () => at + 12 * 60 });
    expect(late).toMatchObject({ ok: true, items: [{ notReceivedBy: 'Office Mac', givenHereAt: at }] });
    const day = await readOwnMandates({ ...w.deps, now: () => at + 2 * 86400 });
    expect(day.ok && day.items.length ? day.items[0].notReceivedBy : null).toBeFalsy();
  });

  it('a computer receipt that verifies: no note', async () => {
    const w = await world();
    const root = await rootKeyFromRecoveryCode(w.recoveryCode);
    const computer = await PeerComputer.create('Office Mac');
    await addWithRoot(w.as, root, computer);
    await w.rt.session.open();
    const state = await w.as.state();
    const top = w.as.grants.get(MANDATE_ID)![0];
    const g = top.grant as unknown as MandateGrant;
    const r = buildReceipt({ mandate_id: MANDATE_ID, mandate_version: 1, grant_hash: await grantHash(g), key_id: computer.keyId, chain_seq: state.head.seq, chain_head: state.head.hash, received_at: w.as.now() });
    w.as.receipts.set(MANDATE_ID, [{ receipt: r, sig: await signObject(r, computer.seed) }]);
    const late = await readOwnMandates({ ...w.deps, now: () => g.granted_at + 12 * 60 });
    expect(late.ok && late.items[0].notReceivedBy).toBeNull();
  });
});

describe('expired mandates (Expired tab): what the phone verified', () => {
  async function expiredWorld(o: { signedEnd?: number; grant?: boolean } = {}) {
    const w = await world({ mandate: { issued_at: 999_000_000, expires_at: o.signedEnd ?? 1_000_000_000 }, ...(o.grant === false ? { grant: { none: true } } : {}) });
    w.as.mine[0].status = 'expired';
    return w;
  }
  const NOW = () => Math.floor(Date.now() / 1000);

  it('lists an expired mandate whose signed end has passed and whose grant verifies', async () => {
    const w = await expiredWorld();
    const r = await readOwnMandates({ ...w.deps, now: NOW });
    expect(r).toMatchObject({ ok: true, items: [], expired: [{ authorizationId: AUTHZ, profileId: PROFILE_ID, expiresAt: 1_000_000_000 }] });
  });

  it('does not list it when the signed end has NOT passed (the list\'s word "expired" is not evidence), has no verified grant, or is another person\'s', async () => {
    expect(await readOwnMandates({ ...(await expiredWorld({ signedEnd: NOW() + 3600 })).deps, now: NOW })).toMatchObject({ expired: [] });
    expect(await readOwnMandates({ ...(await expiredWorld({ grant: false })).deps, now: NOW })).toMatchObject({ expired: [] });
    const other = await world({ ownerDid: 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK', mandate: { issued_at: 999_000_000, expires_at: 1_000_000_000 } });
    other.as.mine[0].status = 'expired';
    expect(await readOwnMandates({ ...other.deps, now: NOW })).toMatchObject({ expired: [] });
  });

  it('names a team mandate only from its signed approvers', async () => {
    const approver = 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK';
    const team = await world({
      grant: { chainDids: [approver] },
      mandate: { commitment_mode: 'review_above_cap', above_cap_caps: { amount_max: 10 }, above_cap_approvers: [approver], above_cap_approvals: 1, intent_disclosure_hash: 'sha256:' + 'd'.repeat(64), disclose_fields: [] },
    });
    expect(await readOwnMandates(team.deps)).toMatchObject({ items: [{ team: true }] });
    expect(await readOwnMandates((await world()).deps)).toMatchObject({ items: [{ team: false }] });
  });
});

describe('a revoke counts only for the signed mandate it was made for (review F1)', () => {
  it('after a real revoke the server shows another signed mandate under the same id: it is not listed as revoked by a device, and its area is not taken as checked', async () => {
    const w = await world();
    const r = await readOwnMandates(w.deps);
    if (!r.ok) throw new Error(r.code);
    const d = new EndDriver(w.deps); d.open(r.items[0]); await d.end();
    expect(d.get()).toMatchObject({ step: 'done' });
    // the genuine mandate is listed as ended by this phone
    w.as.mine[0].status = 'revoked';
    expect(await readOwnMandates(w.deps)).toMatchObject({ ended: [{ profileId: PROFILE_ID, end: { by: expect.any(String) } }] });
    // the server now serves a payload it signed itself: same mandate id and owner, its own area, hashes and dates
    const forgedProfile = { ...(PROFILE as object), name: 'FORGED AREA NAME' };
    const forged = { ...w.payload, profile_id: 'evil/area@9.9', profile_hash: computeProfileHash(forgedProfile as never), bounds_hash: 'sha256:' + 'f'.repeat(64), expires_at: w.as.now() + 999999 };
    w.as.mandates.set(AUTHZ, { blobs: [await w.as.mandateBlob(forged)] });
    const after = await readOwnMandates(w.deps);
    expect(after).toMatchObject({ ok: true, ended: [] });
  });
});
