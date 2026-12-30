/**
 * Decisions made on the gateway page, signed with this computer's device key
 * (device-keys plan 4.2, 6.3, DEC-47, DEC-39; step 12, computer part) through the REAL
 * routers (mountDeviceKeyRoutes with the page-session guard, the real vault and chain
 * store, the real hap-core builder and verifier). The only stand-in is the network to the
 * Authority Server (StubAs + StubProposals, which verify with the real hap-core verifier and
 * answer in the real routes' shapes) and the MCP server's address (a recorder of `facts`).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { encryptProposalContent } from '@hap/core';
import { StubAs } from '../../__tests__/helpers/stub-as';
import { StubProposals } from '../../__tests__/helpers/stub-as-proposals';
import { bootGateway, call, sessionHeaders, tmpDir, PW, type GatewayRig, type Reply } from '../../__tests__/helpers/device-rig';
import { PlatformHelper } from '../../lib/platform-helper';
import { computeProposalContentHash } from '../../lib/content-crypto';
import { loadOrGenerateKeyPair } from '../../lib/e2e-key-manager';
import { DeviceChainStore } from '../../lib/device-chain-store';
import { DevicePinStore } from '../../lib/device-pin-store';
import { deviceKeysHealth } from '../device-keys-mount';
import type { DecisionRoute, DecisionKind } from '../../lib/device-decision';

const FAKE = fileURLToPath(new URL('../../../../../packages/unlock-helper/test/fake-helper.mjs', import.meta.url));
const open: Array<{ close: () => Promise<void> }> = [];
const hosts: PlatformHelper[] = [];
afterEach(async () => { for (const o of open.splice(0).reverse()) await o.close(); for (const h of hosts.splice(0)) h.close(); vi.restoreAllMocks(); });

const ARGS = { to: 'a@example.test', subject: 'Hello' };
const HASH = computeProposalContentHash(ARGS);

/**
 * `linux`: a computer without Touch ID, whose check key is the password check key (the unlock password typed for each approval).
 * `checkKey: false`: set up without a check key (nothing to confirm with on this computer).
 */
async function world(opts: { facts?: () => Promise<{ mandateId: string; actionType: string }>; linux?: boolean; checkKey?: boolean; signedProfileId?: (authorizationId: string) => Promise<string | null> } = {}) {
  const as = await new StubAs().listen();
  open.push(as);
  const props = new StubProposals(as);
  const decided: Array<[DecisionRoute, DecisionKind]> = [];
  const factsAsked: Array<{ proposalId: string; authorizationId: string; tool: string; reportedActionType?: string; approverDid?: string }> = [];
  const helper = opts.linux
    ? new PlatformHelper({ platform: 'linux', locate: () => ({ unavailable: 'unsupported_platform' }) })
    : new PlatformHelper({ platform: 'darwin', locate: () => ({ spec: { command: process.execPath, args: [FAKE], env: { ...process.env }, files: [] } }), idleMs: 30, touchTimeoutMs: 20_000 });
  hosts.push(helper);
  const gw = await bootGateway({
    as,
    platform: helper,
    decision: {
      facts: async p => { factsAsked.push(p); return opts.facts ? opts.facts() : { mandateId: props.mandateId, actionType: props.actionType }; },
      onDecided: (route, kind) => { decided.push([route, kind]); },
      ...(opts.signedProfileId ? { signedProfileId: opts.signedProfileId } : {}),
    },
  });
  open.push(gw);
  const session = await gw.unlock();
  const h = sessionHeaders(session);
  const post = (path: string, body: unknown = {}) => call(gw.port, 'POST', path, { headers: h, body });
  const start = await post('/auth/device/setup/start', opts.checkKey === false ? {} : { checkKey: true, ...(opts.linux ? { password: PW } : {}) });
  const fin = await post('/auth/device/setup/finish', { setupId: start.body.setupId, enrolmentCode: as.issueEnrolmentCode() });
  expect(fin.status).toBe(200);
  // The page sends the fingerprint of what it showed (UI: contentHashForDecision); a test that wants none says `content_hash: undefined`.
  const withHash = (body: Record<string, unknown>) => 'content_hash' in body || 'proposalContentHash' in body ? body : { ...body, content_hash: HASH, proposalContentHash: HASH };
  // The raw call: exactly this body, no check made for it.
  const decideRaw = (id: string, route: string, body: Record<string, unknown> = {}) => post(`/device-decision/${id}/${route}`, withHash(body));
  // The device check for one approval (a touch; on a linux world the unlock password), as the page makes it.
  const check = (id: string, body: Record<string, unknown> = {}) => post(`/device-decision/${id}/check`, { content_hash: HASH, ...(opts.linux ? { password: PW } : {}), ...body });
  // What the page does: an approval first makes the device check for that proposal, then sends the proof with the decision. A refusal of the
  // check itself is answered as it is. Reject, change-needed and withdraw never ask for one.
  const decide = async (id: string, route: string, body: Record<string, unknown> = {}) => {
    const commit = route === 'approve' || (route === 'resolve' && body.action === 'commit');
    if (!commit || 'checkProof' in body) return decideRaw(id, route, body);
    const c = await check(id, 'content_hash' in body ? { content_hash: body.content_hash } : {});
    if (c.status !== 200) return c;
    return decideRaw(id, route, { ...body, checkProof: c.body.checkProof });
  };
  return { as, props, gw, h, post, decide, decideRaw, check, decided, factsAsked, rootDid: String(start.body.rootDid), keyId: String(start.body.deviceKeyId) };
}

const sentDecision = (w: Awaited<ReturnType<typeof world>>) => w.props.posts.at(-1)!.body.device_decision as { decision: Record<string, unknown>; sig: string };

describe('a decision on the gateway page of a gateway with a device chain', () => {
  it('approve: signed with this computer\'s key, the Authority Server verifies it (real verifier) and the answer is the legacy answer', async () => {
    const w = await world();
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: ARGS, contentHash: HASH });
    const r = await w.decide('p1', 'approve', { shown_hash: `sha256:${'a'.repeat(64)}` });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'committed', receipt: { id: 'approval-1', type: 'action-approval' } });
    expect(w.props.proposals.get('p1')!.status).toBe('committed');
    // what the AS stored is what the gateway signed: the proposal's own fields, this computer's key, the chain head it verified
    const d = sentDecision(w).decision;
    expect(d).toMatchObject({
      typ: 'suveren-device-decision', v: 1, approver_did: w.rootDid, key_id: w.keyId, chain_seq: 0,
      proposal_id: 'p1', mandate_id: 'mandate-1', action: 'email__send', action_type: 'send', decision: 'commit',
      proposal_content_hash: HASH,
    });
    expect(d.chain_head).toBe((w.as.chainEntries().length === 1) ? new DeviceChainStore(w.gw.vault).read()!.head.hash : '');
    expect(w.decided).toEqual([['approve', 'commit']]);
  });

  it('reject, resolve(commit), resolve(reject: change needed) and withdraw each sign their own kind and forward the person\'s choices unchanged', async () => {
    const w = await world();
    const sealedNote = { ciphertext: 'abc', keys: { u1: { ct: 'x', enc: 'y' } } };
    const cases: Array<{ route: DecisionRoute; body: Record<string, unknown>; kind: DecisionKind; forwarded: Record<string, unknown> }> = [
      { route: 'reject', body: { reason: 'no', shown_hash: `sha256:${'b'.repeat(64)}` }, kind: 'reject', forwarded: { reason: 'no', shown_hash: `sha256:${'b'.repeat(64)}` } },
      { route: 'resolve', body: { action: 'commit', domain: 'u1' }, kind: 'commit', forwarded: { action: 'commit', domain: 'u1' } },
      { route: 'resolve', body: { action: 'reject', domain: 'u1', outcome: 'change_needed', note_encrypted: sealedNote }, kind: 'reject', forwarded: { action: 'reject', domain: 'u1', outcome: 'change_needed', note_encrypted: sealedNote } },
      { route: 'withdraw', body: { note: 'changed my mind' }, kind: 'withdraw', forwarded: { note: 'changed my mind' } },
    ];
    for (const [i, c] of cases.entries()) {
      const id = `p${i}`;
      w.props.add({ id, tool: 'email__send', toolArgs: ARGS, contentHash: HASH });
      const r = await w.decide(id, c.route, c.body);
      expect(r.status, `${c.route} ${JSON.stringify(c.body)} -> ${r.text}`).toBe(200);
      const sent = w.props.posts.at(-1)!.body;
      expect((sent.device_decision as { decision: { decision: string } }).decision.decision).toBe(c.kind);
      expect(sent).toMatchObject(c.forwarded);
      expect(sent.proposalContentHash).toBe(HASH);
      expect(sent.content_hash).toBe(HASH);
    }
    expect(w.decided.map(x => x.join(':'))).toEqual(['reject:reject', 'resolve:commit', 'resolve:reject', 'withdraw:withdraw']);
  });

  it('what is signed comes from the gateway\'s own copy: a request body that names other fields changes nothing signed and is not forwarded', async () => {
    const w = await world();
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: ARGS, contentHash: HASH });
    const forged = { decision: 'reject', proposal_id: 'other', mandate_id: 'm-evil', action: 'commit', action_type: 'delete', tool: 'files__delete', device_decision: { decision: { typ: 'x' }, sig: 'AAAA' }, key_id: 'k', approver_did: 'did:key:z6MkEvil', chain_seq: 99, chain_head: `sha256:${'1'.repeat(64)}`, nonce: 'AAAAAAAAAAAAAAAAAAAAAA' };
    const r = await w.decide('p1', 'approve', forged);
    expect(r.status).toBe(200);
    const sent = w.props.posts.at(-1)!.body;
    const d = sentDecision(w).decision;
    expect(d).toMatchObject({ proposal_id: 'p1', mandate_id: 'mandate-1', action: 'email__send', action_type: 'send', decision: 'commit', approver_did: w.rootDid, key_id: w.keyId, proposal_content_hash: HASH });
    expect(d.nonce).not.toBe('AAAAAAAAAAAAAAAAAAAAAA');
    expect(sent.content_hash).toBe(HASH);
    expect(JSON.stringify(sent)).not.toMatch(/m-evil|files__delete|Evil|did:key:z6MkEvil/);
    expect(Object.keys(sent).sort()).toEqual(['content_hash', 'device_decision', 'proposalContentHash'].sort());
  });

  it('every decision carries a fresh nonce', async () => {
    const w = await world();
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: ARGS, contentHash: HASH });
    w.props.add({ id: 'p2', tool: 'email__send', toolArgs: ARGS, contentHash: HASH });
    await w.decide('p1', 'reject');
    const n1 = sentDecision(w).decision.nonce;
    await w.decide('p2', 'reject');
    expect(sentDecision(w).decision.nonce).not.toBe(n1);
  });

  it('a second decision on a decided proposal is refused by the Authority Server and its answer is passed on; nothing is announced', async () => {
    const w = await world();
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: ARGS, contentHash: HASH });
    expect((await w.decide('p1', 'approve')).status).toBe(200);
    w.decided.length = 0;
    const again = await w.decide('p1', 'reject');
    // the gateway's own check says it is no longer waiting; the AS is not asked
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('proposal_not_pending');
    expect(w.props.posts).toHaveLength(1);
    expect(w.decided).toEqual([]);
  });

  it('an Authority Server refusal is passed on with its status and body, and nothing is announced', async () => {
    // the gateway names `send`; the AS stored the proposal under another action type: PROPOSAL_MISMATCH
    const w = await world({ facts: async () => ({ mandateId: 'mandate-1', actionType: 'send' }) });
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: ARGS, contentHash: HASH });
    w.props.actionType = 'delete';
    const r = await w.decide('p1', 'approve');
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain('PROPOSAL_MISMATCH');
    expect(w.props.proposals.get('p1')!.status).toBe('pending');
    expect(w.decided).toEqual([]);
  });
});

describe('the facts a decision names', () => {
  it('asks with the action type the proposal stores and the person\'s own DID, so an approver\'s gateway needs no grant or connector of its own', async () => {
    const w = await world();
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: ARGS, contentHash: HASH, actionType: 'send' });
    expect((await w.decide('p1', 'approve')).status).toBe(200);
    expect(w.factsAsked.at(-1)).toMatchObject({ proposalId: 'p1', tool: 'email__send', reportedActionType: 'send', approverDid: w.rootDid });
    w.props.add({ id: 'p2', tool: 'email__send', toolArgs: ARGS, contentHash: HASH });
    await w.decide('p2', 'reject');
    expect(w.factsAsked.at(-1)!.reportedActionType).toBeUndefined();
  });
});

describe('what this computer must be able to show', () => {
  it('opens sealed content, hashes it again and signs only when it is the proposal\'s fingerprint', async () => {
    const w = await world();
    const kp = await loadOrGenerateKeyPair(w.gw.vault);
    const { content, proposalContentHash } = await encryptProposalContent(ARGS, [{ did: w.rootDid, publicKey: kp.publicKey }]);
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: null, content: content as unknown as Record<string, unknown>, contentHash: proposalContentHash });
    const r = await w.decide('p1', 'approve');
    expect(r.status, r.text).toBe(200);
    expect(sentDecision(w).decision.proposal_content_hash).toBe(proposalContentHash);
  });

  it('a commit for content this computer cannot open is refused and the Authority Server is not asked', async () => {
    const w = await world();
    const kp = await loadOrGenerateKeyPair(w.gw.vault);
    // sealed for somebody else only
    const { content, proposalContentHash } = await encryptProposalContent(ARGS, [{ did: 'did:key:z6MkSomeoneElse', publicKey: kp.publicKey }]);
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: null, content: content as unknown as Record<string, unknown>, contentHash: proposalContentHash });
    const r = await w.decide('p1', 'approve');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('content_unreadable');
    expect(w.props.posts).toEqual([]);
    // but a reject of it is allowed and names the proposal's own fingerprint (it claims nothing about having seen it)
    const rej = await w.decide('p1', 'reject');
    expect(rej.status).toBe(200);
    expect(sentDecision(w).decision.proposal_content_hash).toBe(proposalContentHash);
  });

  it('plain toolArgs served BESIDE sealed content never stand in for it: nothing is signed, whatever fingerprint the row carries (H1)', async () => {
    const w = await world();
    const kp = await loadOrGenerateKeyPair(w.gw.vault);
    const { content, proposalContentHash } = await encryptProposalContent(ARGS, [{ did: w.rootDid, publicKey: kp.publicKey }]);
    const lie = { ...ARGS, subject: 'Ten euro to Anna' };
    // (a) the row carries the sealed content's fingerprint and a plain copy that says something else
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: lie, content: content as unknown as Record<string, unknown>, contentHash: proposalContentHash });
    // (b) the row carries a fingerprint that fits the plain copy, beside content sealed for something else
    w.props.add({ id: 'p2', tool: 'email__send', toolArgs: lie, content: content as unknown as Record<string, unknown>, contentHash: computeProposalContentHash(lie) });
    // a commit is refused for both; a reject of content this computer cannot open is allowed by design (it names the row's own fingerprint and claims nothing about having seen it)
    for (const route of ['approve', 'reject']) {
      const r = await w.decide('p1', route, { content_hash: proposalContentHash });
      expect(r.status, `p1 ${route}`).toBe(409);
      expect(r.body.code).toBe('content_mismatch');
    }
    const c2 = await w.decide('p2', 'approve', { content_hash: computeProposalContentHash(lie) });
    expect(c2.status).toBe(409);
    expect(['content_mismatch', 'content_unreadable']).toContain(c2.body.code);
    expect(w.props.posts).toEqual([]);
  });

  it('content that does not match the proposal\'s fingerprint is never signed, not even as a reject', async () => {
    const w = await world();
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: { ...ARGS, subject: 'Changed' }, contentHash: HASH });
    for (const route of ['approve', 'reject']) {
      const r = await w.decide('p1', route);
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('content_mismatch');
    }
    expect(w.props.posts).toEqual([]);
  });
});

describe('refused before anything is signed or sent', () => {
  it('without the page session, with the cookie alone, or from a foreign Origin: refused, no key used, the AS sees nothing', async () => {
    const w = await world();
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: ARGS, contentHash: HASH });
    const url = '/device-decision/p1/approve';
    const none = await call(w.gw.port, 'POST', url, { body: {} });
    const cookieOnly = await call(w.gw.port, 'POST', url, { headers: { cookie: w.h.cookie }, body: {} });
    const tokenOnly = await call(w.gw.port, 'POST', url, { headers: { 'x-suveren-session': w.h['x-suveren-session'] }, body: {} });
    const foreign = await call(w.gw.port, 'POST', url, { headers: w.h, origin: 'http://evil.example', body: {} });
    const foreignHost = await call(w.gw.port, 'POST', url, { headers: w.h, host: 'evil.example', body: {} });
    for (const r of [none, cookieOnly, tokenOnly]) expect(r.status).toBe(401);
    expect(foreign.status).toBe(403);
    expect(foreignHost.status).toBe(403);
    const get = await call(w.gw.port, 'GET', '/device-decision/status');
    expect(get.status).toBe(401);
    expect(w.props.posts).toEqual([]);
    expect(w.factsAsked).toEqual([]);
  });

  it('path spellings do not reach a handler without the session (the router checks the session itself)', async () => {
    const w = await world();
    for (const p of ['/device-decision//p1/approve', '/Device-Decision/p1/approve', '/device-decision/p1/approve/', '/device-decision/%2e%2e/p1/approve', '/device-decision/p1%2fapprove']) {
      const r = await call(w.gw.port, 'POST', p, { body: {} });
      expect([401, 403, 404], p).toContain(r.status);
      expect(r.status === 401 || r.status === 404, p).toBe(true);
    }
    expect(w.props.posts).toEqual([]);
  });

  it('an unknown route name, a resolve without an action, and a wrong action are refused', async () => {
    const w = await world();
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: ARGS, contentHash: HASH });
    expect((await w.decide('p1', 'execute')).status).toBe(404);
    expect((await w.decide('p1', 'resolve', {})).status).toBe(400);
    expect((await w.decide('p1', 'resolve', { action: 'executed', domain: 'u1' })).status).toBe(400);
    expect(w.props.posts).toEqual([]);
  });

  it('the gateway cannot tell which mandate and action type the decision names: nothing is signed', async () => {
    const w = await world({ facts: async () => { throw new Error('mcp down'); } });
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: ARGS, contentHash: HASH });
    const r = await w.decide('p1', 'approve');
    expect(r.status).toBe(502);
    expect(r.body.code).toBe('facts_unavailable');
    expect(w.props.posts).toEqual([]);
  });

  it('a proposal read that is not the one asked for signs nothing', async () => {
    const w = await world();
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: ARGS, contentHash: HASH });
    const real = w.props.proposals.get('p1')!;
    // the AS answers a read of p1 with the body of another proposal
    w.props.proposals.set('p1', { ...real, id: 'p-other' });
    const r = await w.decide('p1', 'approve');
    expect(r.status).toBe(502);
    expect(r.body.code).toBe('as_answer_invalid');
    expect(w.props.posts).toEqual([]);
  });

  it('a gateway that set up no device keys refuses (409), and a switch that is off has no such route', async () => {
    const as = await new StubAs().listen();
    open.push(as);
    const props = new StubProposals(as);
    props.add({ id: 'p1', tool: 'email__send', toolArgs: ARGS, contentHash: HASH });
    const gw = await bootGateway({ as, decision: { facts: async () => ({ mandateId: 'm', actionType: 'send' }) } });
    open.push(gw);
    const h = sessionHeaders(await gw.unlock());
    const r = await call(gw.port, 'POST', '/device-decision/p1/approve', { headers: h, body: {} });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('not_set_up');
    expect((await call(gw.port, 'GET', '/device-decision/status', { headers: h })).body).toMatchObject({ deviceKeys: false });
    expect(props.posts).toEqual([]);

    const off = await bootGateway({ as, enabled: false, decision: { facts: async () => ({ mandateId: 'm', actionType: 'send' }) } });
    open.push(off);
    expect((await call(off.port, 'POST', '/device-decision/p1/approve', { body: {} })).status).toBe(404);
    expect((await call(off.port, 'GET', '/device-decision/status')).status).toBe(404);
  });

  it('no decision goes out without the device session: the account key\'s credential is never used for it', async () => {
    const w = await world();
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: ARGS, contentHash: HASH });
    w.gw.vault.setSpCookie('hap-session=legacy-cookie');
    const r = await w.decide('p1', 'approve');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('not_signed_in');
    expect(w.props.posts).toEqual([]);
  });
});

describe('what stays out of logs and answers', () => {
  it('no signature, nonce or key reaches a log line or the answer of a refusal', async () => {
    const w = await world();
    const lines: string[] = [];
    const spy = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
    vi.spyOn(console, 'error').mockImplementation(spy);
    vi.spyOn(console, 'log').mockImplementation(spy);
    vi.spyOn(console, 'warn').mockImplementation(spy);
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: ARGS, contentHash: HASH });
    w.props.add({ id: 'p2', tool: 'email__send', toolArgs: { ...ARGS, subject: 'X' }, contentHash: HASH });
    await w.decide('p1', 'approve');
    const sig = sentDecision(w).sig;
    const nonce = String(sentDecision(w).decision.nonce);
    const refusal = await w.decide('p2', 'approve');
    expect(refusal.text).not.toContain(sig);
    expect(lines.join('\n')).not.toContain(sig);
    expect(lines.join('\n')).not.toContain(nonce);
    expect(lines.join('\n')).not.toMatch(/Bearer [A-Za-z0-9-]{20,}/);
  });
});

describe('what the person saw is what is signed', () => {
  it('an AS that shows the page content A and serves this call content B is caught: nothing is signed', async () => {
    const w = await world();
    const B = { ...ARGS, subject: 'Something else' };
    // the page decrypted and showed ARGS (hash HASH); the AS now serves B, consistent with its own fingerprint
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: B, contentHash: computeProposalContentHash(B) });
    const r = await w.decide('p1', 'approve', { content_hash: HASH });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('content_mismatch');
    expect(w.props.posts).toEqual([]);
  });

  it('a commit without the fingerprint of what was shown is refused; the wire name works too', async () => {
    const w = await world();
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: ARGS, contentHash: HASH });
    for (const route of ['approve', 'resolve']) {
      const r = await w.decide('p1', route, { content_hash: undefined, action: 'commit', domain: 'u1' });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('content_not_shown');
    }
    expect(w.props.posts).toEqual([]);
    expect((await w.decide('p1', 'approve', { proposalContentHash: HASH })).status).toBe(200);
  });

  it('a reject or withdrawal may omit it, but a fingerprint it does send must match', async () => {
    const w = await world();
    w.props.add({ id: 'p1', tool: 'email__send', toolArgs: ARGS, contentHash: HASH });
    w.props.add({ id: 'p2', tool: 'email__send', toolArgs: ARGS, contentHash: HASH });
    const wrong = `sha256:${'a'.repeat(64)}`;
    expect((await w.decide('p1', 'reject', { content_hash: wrong })).body.code).toBe('content_mismatch');
    expect((await w.decide('p1', 'withdraw', { proposalContentHash: wrong })).body.code).toBe('content_mismatch');
    expect((await w.decide('p1', 'reject', { content_hash: undefined })).status).toBe(200);
    expect((await w.decide('p2', 'withdraw', { content_hash: undefined })).status).toBe(200);
  });
});

describe('the control plane\'s answers for the MCP server (/internal/device-*)', () => {
  const SECRET = { 'x-internal-secret': 'sekret' };

  it('needs the internal secret, says whether this gateway has a chain and whose, and keeps heads in the vault', async () => {
    const w = await world();
    const bad = await call(w.gw.port, 'GET', '/internal/device-chain', { headers: { 'x-internal-secret': 'nope' } });
    expect(bad.status).toBe(401);
    expect((await call(w.gw.port, 'GET', '/internal/device-chain')).status).toBe(401);
    const chain = await call(w.gw.port, 'GET', '/internal/device-chain', { headers: SECRET });
    expect(chain.body).toEqual({ state: 'present', rootDid: w.rootDid });

    // The control plane verifies the chain ITSELF before it moves a pin: the caller names a DID, never a head. (hap-core people, served as
    // another person's chain by the Authority Server stand-in.)
    const dk = await import('@hap/core/device-keys');
    const { randomBytes } = await import('node:crypto');
    const { seed } = await dk.generateRecoveryCode();
    const root = await dk.deriveRootKey(seed);
    const priv = new Uint8Array(randomBytes(32));
    const pub = await dk.ed25519PublicKey(priv);
    const rec = await dk.buildDeviceRecord({ sign_pub: dk.b64uEncode(pub), read_pub: dk.b64uEncode(new Uint8Array(32).fill(3)), kind: 'gateway', label: 'X', keystore: 'software' }, pub);
    const e0 = dk.buildEntry({ root_did: root.did, seq: 0, prev: null, op: 'genesis', created_at: Math.floor(Date.now() / 1000), signer: 'root', device: rec });
    e0.sigs.push(await dk.signEntry(e0, 'root', root.privateSeed), await dk.signEntry(e0, rec.key_id, priv));
    const other = root.did;
    const claimed = { seq: 7, hash: `sha256:${'1'.repeat(64)}` };
    expect((await call(w.gw.port, 'POST', '/internal/device-pin/get', { headers: SECRET, body: { did: other } })).body).toEqual({ head: null });
    // nothing served for this DID: nothing pinned, whatever the caller claims
    expect((await call(w.gw.port, 'POST', '/internal/device-pin/advance', { headers: SECRET, body: { did: other, head: claimed } })).status).toBeGreaterThanOrEqual(400);
    expect((await call(w.gw.port, 'POST', '/internal/device-pin/get', { headers: SECRET, body: { did: other } })).body).toEqual({ head: null });
    w.as.otherChains.set(other, [e0]);
    const verified = (await dk.verifyChain({ expectedRootDid: other, entries: [e0] })).head;
    expect((await call(w.gw.port, 'POST', '/internal/device-pin/advance', { headers: SECRET, body: { did: other, head: claimed } })).status).toBe(200);
    expect((await call(w.gw.port, 'POST', '/internal/device-pin/get', { headers: SECRET, body: { did: other } })).body).toEqual({ head: verified });
    // a pin ahead of the chain served is a rollback, another hash at the same number a fork; neither moves the pin
    const pins = new DevicePinStore(w.gw.vault, new DeviceChainStore(w.gw.vault));
    const other2 = 'did:key:z6MkSomeoneElse';
    void other2;
    const store = new DevicePinStore(w.gw.vault, new DeviceChainStore(w.gw.vault));
    store.advance(other, { seq: 5, hash: `sha256:${'2'.repeat(64)}` });
    const lower = await call(w.gw.port, 'POST', '/internal/device-pin/advance', { headers: SECRET, body: { did: other } });
    expect(lower.status).toBe(409); expect(lower.body.code).toBe('rollback');
    expect((await call(w.gw.port, 'POST', '/internal/device-pin/get', { headers: SECRET, body: { did: other } })).body).toEqual({ head: { seq: 5, hash: `sha256:${'2'.repeat(64)}` } });
    void pins;
    // the pins are sealed in the vault, readable again by a new store over the same vault
    expect(new DevicePinStore(w.gw.vault, new DeviceChainStore(w.gw.vault)).get(other)).toEqual({ seq: 5, hash: `sha256:${'2'.repeat(64)}` });
    // the owner's own pin is the head of its own chain record, not a second copy
    const own = new DeviceChainStore(w.gw.vault).read()!;
    expect((await call(w.gw.port, 'POST', '/internal/device-pin/get', { headers: SECRET, body: { did: w.rootDid } })).body).toEqual({ head: own.head });
    // ...and this route never moves it, not even forward to a value nobody verified: only sign-in does
    for (const head of [{ seq: 0, hash: `sha256:${'5'.repeat(64)}` }, { seq: 9, hash: `sha256:${'6'.repeat(64)}` }]) {
      const r = await call(w.gw.port, 'POST', '/internal/device-pin/advance', { headers: SECRET, body: { did: w.rootDid, head } });
      expect(r.status).toBe(409); expect(r.body.code).toBe('own_chain');
    }
    expect(new DeviceChainStore(w.gw.vault).read()!.head).toEqual(own.head);
  });

  it('refuses a malformed did or head, and answers 423 while the vault is locked', async () => {
    const w = await world();
    expect((await call(w.gw.port, 'POST', '/internal/device-pin/get', { headers: SECRET, body: { did: 'not-a-did' } })).status).toBe(400);
    expect((await call(w.gw.port, 'POST', '/internal/device-pin/advance', { headers: SECRET, body: { did: 'not-a-did' } })).status).toBe(400);
    w.gw.vault.lockExpired();
    const locked = await call(w.gw.port, 'POST', '/internal/device-pin/get', { headers: SECRET, body: { did: 'did:key:z6MkX' } });
    expect(locked.status).toBe(423);
    // a locked vault with a chain still says "present", never "none"
    const st = await call(w.gw.port, 'GET', '/internal/device-chain', { headers: SECRET }); expect(st.body.rootDid).toBeUndefined(); expect(st.body.state).toBe('present');
  });
});

describe('pins and the replay ledger', () => {
  const SECRET = { 'x-internal-secret': 'sekret' };
  const did = (n: number) => `did:key:z6Mk${String(n).padStart(8, '0')}`;
  const head = (n: number) => ({ seq: 1, hash: `sha256:${String(n % 10).repeat(64)}` });

  it('a full table drops the oldest pin, never one the cached mandates name; with nothing left to drop it says so', async () => {
    const w = await world();
    const pins = new DevicePinStore(w.gw.vault, new DeviceChainStore(w.gw.vault));
    for (let i = 0; i < 256; i++) pins.advance(did(i), head(i));
    pins.advance(did(1000), head(1));
    expect(pins.get(did(0))).toBeNull();
    expect(pins.get(did(1))).not.toBeNull();
    pins.advance(did(1001), head(2), [did(1)]);
    expect(pins.get(did(1))).not.toBeNull();
    expect(pins.get(did(2))).toBeNull();
    const everyone = [did(1), ...Array.from({ length: 253 }, (_, i) => did(i + 3)), did(1000), did(1001)];
    let refused = '';
    try { pins.advance(did(5000), head(3), everyone); } catch (e) { refused = (e as { reason?: string }).reason ?? ''; }
    expect(refused).toBe('full');
  });

  it('a proposal id reused with other decisions, and a nonce used for another proposal, are refused; a retry of the same is not', async () => {
    const w = await world();
    const consume = (proposalId: string, nonces: string[]) => call(w.gw.port, 'POST', '/internal/device-ledger/consume', { headers: SECRET, body: { proposalId, nonces } });
    expect((await consume('p1', ['n1', 'n2'])).status).toBe(200);
    expect((await consume('p1', ['n2', 'n1'])).status).toBe(200);
    const reused = await consume('p1', ['n3']);
    expect(reused.status).toBe(409); expect(reused.body.code).toBe('proposal_id_reused');
    const replay = await consume('p2', ['n1']);
    expect(replay.status).toBe(409); expect(replay.body.code).toBe('nonce_reused');
    expect((await consume('p2', ['n9'])).status).toBe(200);
    expect((await consume('p3', [])).status).toBe(400);
    expect((await call(w.gw.port, 'POST', '/internal/device-ledger/consume', { body: { proposalId: 'p9', nonces: ['x'] } })).status).toBe(401);
  });

  it('the ledger is sealed in the vault and survives a new store over it', async () => {
    const w = await world();
    new DevicePinStore(w.gw.vault, new DeviceChainStore(w.gw.vault)).consume('p1', ['n1']);
    expect(() => new DevicePinStore(w.gw.vault, new DeviceChainStore(w.gw.vault)).consume('p1', ['n2'])).toThrow();
  });

  it('/health says deviceKeys only on a gateway that set up device keys', () => {
    expect(deviceKeysHealth(() => 'present')).toEqual({ deviceKeys: true });
    for (const st of ['none', 'unreadable'] as const) expect(deviceKeysHealth(() => st)).toEqual({});
    expect(deviceKeysHealth(undefined)).toEqual({});
  });
});

describe('approving needs a device check (B3)', () => {
  const add = (w: Awaited<ReturnType<typeof world>>, id: string) => w.props.add({ id, tool: 'email__send', toolArgs: ARGS, contentHash: HASH });

  it('an approval without a proof is refused, for approve and for resolve(commit); the Authority Server is not asked and nothing is announced', async () => {
    const w = await world();
    add(w, 'p1');
    for (const [route, body] of [['approve', {}], ['resolve', { action: 'commit', domain: 'u1' }]] as const) {
      const r = await w.decideRaw('p1', route, body);
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('check_required');
    }
    expect(w.props.posts).toHaveLength(0);
    expect(w.decided).toEqual([]);
  });

  it('reject, change needed and withdraw need no check', async () => {
    const w = await world();
    for (const [i, [route, body]] of ([['reject', {}], ['resolve', { action: 'reject', domain: 'u1', outcome: 'change_needed' }], ['withdraw', {}]] as const).entries()) {
      add(w, `q${i}`);
      expect((await w.decideRaw(`q${i}`, route, body)).status, route).toBe(200);
    }
  });

  it('the proof is single use: the same proof again is refused', async () => {
    const w = await world();
    add(w, 'p1'); add(w, 'p2');
    const c = await w.check('p1');
    expect(c.status).toBe(200);
    expect(typeof c.body.checkProof).toBe('string');
    expect((await w.decideRaw('p1', 'approve', { checkProof: c.body.checkProof })).status).toBe(200);
    const again = await w.decideRaw('p2', 'approve', { checkProof: c.body.checkProof });
    expect(again.status).toBe(403);
    expect(again.body.code).toBe('check_invalid');
  });

  it('a proof made for one proposal does not approve another, and a refused attempt spends it', async () => {
    const w = await world();
    add(w, 'p1'); add(w, 'p2');
    const c = await w.check('p1');
    const other = await w.decideRaw('p2', 'approve', { checkProof: c.body.checkProof });
    expect(other.status).toBe(403);
    expect(other.body.code).toBe('check_invalid');
    // the proof is gone: it no longer fits even the proposal it was made for
    expect((await w.decideRaw('p1', 'approve', { checkProof: c.body.checkProof })).body.code).toBe('check_invalid');
    expect(w.props.posts).toHaveLength(0);
  });

  it('a proof is bound to the content fingerprint it was made for', async () => {
    const w = await world();
    add(w, 'p1');
    const stale = await w.check('p1', { content_hash: computeProposalContentHash({ other: 1 }) });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('content_mismatch');
  });

  it('the check needs the fingerprint of what the page showed', async () => {
    const w = await world();
    add(w, 'p1');
    const r = await w.post('/device-decision/p1/check', {});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('content_not_shown');
  });

  it('the touch prompt is built from the gateway\'s own words: the area from the mandate\'s profile, the action type from its facts', async () => {
    const w = await world();
    add(w, 'p1');
    const seen: string[] = [];
    const fake = await import('../../lib/platform-checks');
    const real = fake.PlatformChecks.prototype.sign;
    vi.spyOn(fake.PlatformChecks.prototype, 'sign').mockImplementation(async function (this: unknown, key, object, ...rest) {
      seen.push(JSON.stringify(JSON.parse(new TextDecoder().decode(object))));
      return real.call(this as never, key, object, ...rest);
    });
    expect((await w.check('p1')).status).toBe(200);
    const o = JSON.parse(seen[0]);
    expect(o).toMatchObject({ typ: 'suveren-proposal-approve', proposal_id: 'p1', content_hash: HASH, area: 'Email', action: 'send' });
    expect(Object.keys(o).sort()).toEqual(['action', 'area', 'content_hash', 'issued_at', 'nonce', 'proposal_id', 'typ', 'v']);
  });

  describe('the area comes from the signed mandate (N-1)', () => {
    const promptOf = async (w: Awaited<ReturnType<typeof world>>) => {
      const seen: string[] = [];
      const fake = await import('../../lib/platform-checks');
      const real = fake.PlatformChecks.prototype.sign;
      const spy = vi.spyOn(fake.PlatformChecks.prototype, 'sign').mockImplementation(async function (this: unknown, key, object, ...rest) {
        seen.push(new TextDecoder().decode(object));
        return real.call(this as never, key, object, ...rest);
      });
      return { seen, spy };
    };

    it('where this gateway holds the mandate, the signed profile is what the prompt names, and it must agree with the proposal', async () => {
      const w = await world({ signedProfileId: async () => 'email@0.9' });
      add(w, 'p1');
      const { seen } = await promptOf(w);
      expect((await w.check('p1')).status).toBe(200);
      expect(JSON.parse(seen[0]).area).toBe('Email');
    });

    it('a proposal whose submitted profile differs from the signed mandate gets no check and no prompt', async () => {
      const w = await world({ signedProfileId: async () => 'calendar@0.6' });
      add(w, 'p1');
      const { seen } = await promptOf(w);
      const r = await w.check('p1');
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('facts_unavailable');
      expect(seen).toEqual([]);
    });

    it('a signed mandate that cannot be read gives no check; one this gateway does not hold falls back to the Authority Server\'s word', async () => {
      const bad = await world({ signedProfileId: async () => { throw new Error('mcp down'); } });
      add(bad, 'p1');
      expect((await bad.check('p1')).body.code).toBe('facts_unavailable');
      const notHeld = await world({ signedProfileId: async () => null });
      add(notHeld, 'p1');
      const { seen } = await promptOf(notHeld);
      expect((await notHeld.check('p1')).status).toBe(200);
      expect(JSON.parse(seen[0]).area).toBe('Email');
    });
  });

  it('a name that is not plain makes no check: nothing is asked of the person', async () => {
    const w = await world({ facts: async () => ({ mandateId: 'mandate-1', actionType: 'se"nd' }) });
    add(w, 'p1');
    const r = await w.check('p1');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('facts_unavailable');
  });

  it('a proof that is not one the gateway made is refused', async () => {
    const w = await world();
    add(w, 'p1');
    for (const bad of ['AAAA', 'x'.repeat(500), 12345, { a: 1 }]) {
      const r = await w.decideRaw('p1', 'approve', { checkProof: bad });
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('check_invalid');
    }
  });

  it('the proof is never passed to the Authority Server', async () => {
    const w = await world();
    add(w, 'p1');
    const c = await w.check('p1');
    await w.decideRaw('p1', 'approve', { checkProof: c.body.checkProof, check_proof: 'x' });
    expect(JSON.stringify(w.props.posts.at(-1)!.body)).not.toContain(String(c.body.checkProof));
    expect(Object.keys(w.props.posts.at(-1)!.body).sort()).toEqual(['content_hash', 'device_decision', 'proposalContentHash']);
  });

  it('a computer with no check key cannot make the check or approve; the way says so', async () => {
    const w = await world({ checkKey: false });
    add(w, 'p1');
    const c = await w.check('p1');
    expect(c.status).toBe(409);
    expect(c.body.code).toBe('no_check_key');
    expect((await w.decideRaw('p1', 'approve', { checkProof: 'x' })).body.code).toBe('check_invalid');
    const way = await call(w.gw.port, 'GET', '/device-decision/approve-way', { headers: w.h });
    expect(way.body).toMatchObject({ ok: true, via: 'none', phone: false });
  });

  it('the way is touch on a computer with Touch ID and password on one without', async () => {
    const t = await world();
    expect((await call(t.gw.port, 'GET', '/device-decision/approve-way', { headers: t.h })).body.via).toBe('touch');
    const l = await world({ linux: true });
    expect((await call(l.gw.port, 'GET', '/device-decision/approve-way', { headers: l.h })).body.via).toBe('password');
  });

  it('without a touch no proof exists: a cancelled touch makes no check and nothing is approved', async () => {
    const w = await world();
    add(w, 'p1');
    // the next touch is cancelled by the person
    const fake = await import('../../lib/platform-checks');
    vi.spyOn(fake.PlatformChecks.prototype, 'sign').mockRejectedValueOnce(new fake.CheckError('helper_failed', 'cancelled'));
    const c = await w.check('p1');
    expect(c.status).toBe(409);
    expect(c.body.code).toBe('check_unavailable');
    expect(w.props.posts).toHaveLength(0);
  });

  describe('on a computer without Touch ID (the unlock password is the check)', () => {
    it('the right password makes the proof and the approval goes through', async () => {
      const w = await world({ linux: true });
      add(w, 'p1');
      expect((await w.decide('p1', 'approve')).status).toBe(200);
      expect(w.decided).toEqual([['approve', 'commit']]);
    });

    it('no password, a wrong password: no proof, nothing approved, and the password is never echoed', async () => {
      const w = await world({ linux: true });
      add(w, 'p1');
      const none = await w.post('/device-decision/p1/check', { content_hash: HASH });
      expect(none.status).toBe(400);
      expect(none.body.code).toBe('check_password_required');
      const wrong = await w.post('/device-decision/p1/check', { content_hash: HASH, password: 'not the password' });
      expect(wrong.status).toBe(401);
      expect(wrong.body.code).toBe('wrong_password');
      expect(wrong.text).not.toContain('not the password');
      expect(w.props.posts).toHaveLength(0);
    });
  });
});

describe('keys on, but no device chain on this computer (B3 scope)', () => {
  async function noChain() {
    const as = await new StubAs().listen();
    open.push(as);
    const helper = new PlatformHelper({ platform: 'linux', locate: () => ({ unavailable: 'unsupported_platform' }) });
    hosts.push(helper);
    const gw = await bootGateway({ as, platform: helper, decision: { facts: async () => ({ mandateId: 'm', actionType: 'send' }) } });
    open.push(gw);
    const h = sessionHeaders(await gw.unlock());
    return { gw, h };
  }

  it('the page is told there is no chain, so approvals keep the legacy path', async () => {
    const { gw, h } = await noChain();
    const st = await call(gw.port, 'GET', '/device-decision/status', { headers: h });
    expect(st.body).toMatchObject({ ok: true, deviceKeys: false });
  });

  it('the device routes sign nothing and make no check without a chain: approve, check and the way all answer "not set up" or "none"', async () => {
    const { gw, h } = await noChain();
    const post = (path: string, body: unknown = {}) => call(gw.port, 'POST', path, { headers: h, body });
    expect((await post('/device-decision/p1/approve', { content_hash: HASH, checkProof: 'x' })).body.code).toBe('not_set_up');
    expect((await post('/device-decision/p1/check', { content_hash: HASH, password: PW })).body.code).toBe('not_set_up');
    const way = await call(gw.port, 'GET', '/device-decision/approve-way', { headers: h });
    expect(way.body).toMatchObject({ via: 'none', phone: false });
  });
});

export type { GatewayRig, Reply };
void tmpDir;
