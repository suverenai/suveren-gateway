/**
 * A world for the app-level tests (app-flow.test.tsx): the real Home screen with the real drivers, over test-kit's FakeAs and its fake
 * passkey (the touch). One registered phone with an open session, a computer of the same person in its chain, one ordinary request the
 * phone can check (so its card has buttons), and helpers that add AI mandate proposals and the gives the computer prepares for them.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildMandateProjection, computeBoundsHash, computeExecutionContextHash, computeIntentHash, computeProfileHash, computeScopeHash, encryptProposalContent,
  type AgentProfile,
} from '@hap/core';
import { buildReceipt, grantHash, rootKeyFromRecoveryCode, signObject, type MandateGrant } from '@hap/core/device-keys';
import { PushControl, type PushPlatform } from './push';
import { PeerComputer, addWithRoot } from './test-kit';
import { cardWorld, PROPOSAL_ID } from './card-world';
import { bindPhoneHost, configurePhoneHost } from './app-host';

const profilesDir = process.env.SUVEREN_PROFILES_DIR ?? join(import.meta.dirname, '..', '..', '..', '..', '..', 'hap-profiles');
const SALES = JSON.parse(readFileSync(join(profilesDir, 'sales', '0.4.profile.json'), 'utf8')) as AgentProfile;
const LIMITS = { read_access: 'unlimited', value_max: 1000, discount_max: 10, order_value_daily_max: 5000, quote_daily_max: 10, send_daily_max: 10, order_daily_max: 0, setup_daily_max: 0 };
const BOUNDS: Record<string, string | number> = { profile: SALES.id, ...LIMITS };
const SCOPE = { currency: 'EUR' };
void buildMandateProjection;

export const REQUEST_ID = PROPOSAL_ID;

export async function appWorld(opts: { quickReceipts?: boolean } = {}) {
  const w = await cardWorld();
  const { as, rt, account, keys } = w;
  // The real clock, so a proposal's createdAt means what the app's own clock says.
  as.clock = Math.floor(Date.now() / 1000);
  for (const p of as.pending as Array<{ createdAt: number; expiresAt: number; content: { keys?: object } }>) { p.createdAt = as.clock - 60; p.expiresAt = as.clock + 86400; p.content.keys ??= {}; }
  const root = await rootKeyFromRecoveryCode(w.recoveryCode);
  const computer = await PeerComputer.create('Office Mac', false);
  await addWithRoot(as, root, computer);
  await rt.session.refreshChain();
  configurePhoneHost();
  bindPhoneHost({ api: rt.api, reader: rt.reader, keys: rt.keys, ownKeyId: account.key_id, userId: rt.session.current()!.user.id, bearer: () => rt.session.bearer(), session: rt.session, accounts: rt.accounts });

  // The real Authority Server lists a prepared give only while no grant is stored for it.
  const call = as.call.bind(as);
  as.call = async (m, p, o) => {
    if (m === 'GET' && p.split('?')[0] === '/api/mandates/prepared') {
      const r = await call(m, p, o);
      const rows = (r.body as { prepared: Array<{ mandate_id: string; mandate_version: number }> }).prepared;
      return { status: r.status, body: { prepared: rows.filter((x) => !(as.grants.get(x.mandate_id) ?? []).some((g) => (g as { mandate_version: number }).mandate_version === x.mandate_version)) } };
    }
    return call(m, p, o);
  };

  const platform: PushPlatform = { supported: () => false, permission: () => 'default', requestPermission: async () => 'default', getSubscription: async () => null, subscribe: async () => { throw new Error('no'); } };
  const push = new PushControl({ platform, api: rt.api, kv: rt.kv, now: rt.now });
  // `quickReceipts`: the phone gives up waiting for the computer's receipt at once ("not received"), instead of after a minute.
  const appRt = { ...rt, push, asUrl: rt.asUrl, rpId: rt.rpId, ...(opts.quickReceipts ? { receiptWait: { receiptPoll: { tries: 1, everyMs: 0 }, receiptLater: { tries: 0, everyMs: 0 } } } : {}) } as never;

  /** An AI-proposed mandate in the person's own (Personal) domain. */
  const addMandateProposal = (id: string, over: Record<string, unknown> = {}) => {
    const proposal = {
      id, authorizationId: 'authz_00000000-0000-4000-8000-0000000000bb', profileId: 'setup@0.1', path: 'setup', pendingDomains: ['owner'], committedBy: {}, rejectedBy: null,
      tool: 'setup__create_mandate', content: { v: 1, alg: 'x', ciphertext: '', keys: {}, device_keys: {}, hash: 'sha256:' + '0'.repeat(64), proposalContentHash: 'sha256:' + '0'.repeat(64) }, contentHash: 'sha256:' + '0'.repeat(64), executionContext: {}, status: 'pending', executionResult: null, createdAt: as.clock, expiresAt: as.clock + 86400, ...over,
    };
    as.byId.set(id, proposal);
    as.pending.push(proposal);
    return proposal;
  };
  const removeProposal = (id: string) => { as.pending = as.pending.filter((p) => (p as { id: string }).id !== id); };

  /** The give the computer prepares for a proposal (the gateway's `sendToPhone` shape), sealed to this phone. */
  const prepareGive = async (o: { mandateId: string; proposalId?: string; authz?: string }) => {
    const authz = o.authz ?? `authz_00000000-0000-4000-8000-${o.mandateId.replace(/\D/g, '').padStart(12, '0').slice(-12)}`;
    const payload: Record<string, unknown> = {
      mandate_id: o.mandateId, version: '0.8', profile_id: SALES.id, bounds_hash: computeBoundsHash(BOUNDS as never, SALES), scope_hash: computeScopeHash(SCOPE as never, SALES),
      execution_context_hash: computeExecutionContextHash(SALES), profile_hash: computeProfileHash(SALES), issuer: 'did:key:z',
      mandate_owners: [{ did: account.root_did }], gate_content_hashes: { intent: computeIntentHash('Why: quotes wait two days.') }, commitment_mode: 'review',
      issued_at: as.now(), expires_at: as.now() + 3600,
    };
    const content = {
      v: 2, mandate_id: o.mandateId, mandate_version: 1, scope: { ...SCOPE }, intent: 'Why: quotes wait two days.',
      give: { op: 'grant', profile: SALES, bounds: { ...BOUNDS }, payload, place: { authorization_id: authz, group_id: 'g_personal', replaces: null, chain_dids: [account.root_did] }, title: `Quotes ${o.mandateId}`, prepared_at: as.now(), ...(o.proposalId ? { proposal_id: o.proposalId } : {}) },
    };
    const sealed = await encryptProposalContent(content, [{ did: keys.keyId, publicKey: keys.readPub }]);
    as.prepared.push({ mandate_id: o.mandateId, mandate_version: 1, submitted_by_key_id: computer.keyId, ciphertext: sealed.content.ciphertext, device_key: sealed.content.encrypted_keys[keys.keyId], stored_at: as.now(), expires_at: as.now() + 7 * 86400 });
  };

  /** The computer received the grant the phone posted for this mandate and answers with its signed receipt. */
  const receipt = async (mandateId: string) => {
    const grant = (as.postedGrants.find((g) => (g as { grant: MandateGrant }).grant.mandate_id === mandateId) as { grant: MandateGrant }).grant;
    const state = await as.state();
    const r = buildReceipt({ mandate_id: grant.mandate_id, mandate_version: grant.mandate_version, grant_hash: await grantHash(grant), key_id: computer.keyId, chain_seq: state.head.seq, chain_head: state.head.hash, received_at: as.now() });
    as.receipts.set(grant.mandate_id, [{ receipt: r, sig: await signObject(r, computer.seed) }]);
  };

  return { ...w, appRt, computer, addMandateProposal, removeProposal, prepareGive, receipt };
}
export type AppWorld = Awaited<ReturnType<typeof appWorld>>;
