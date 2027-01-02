/**
 * The card-parity page: ?case=<id>&card=gateway|phone. The SAME proposal drawn by the gateway's approval card (ApprovalCard, with a host
 * that answers from memory) or by the phone app's give (GiveCard). Also ?page=tickets|mandates|approvals&surface=gateway|phone: the shared
 * pages through a memory PageHost (fixture/pages.tsx). Used by e2e/card-parity.spec.ts and to look at the real built UI.
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { AgentProfile, MandatePayload } from '@hap/core';
import '../../ui/src/styles/tokens.css';
import '../../ui/src/styles/design-system.css';
import { configureApprovalHost, type ApprovalHost } from '../../../packages/approval-card/src/host';
import { fixtureHost } from '../../../packages/approval-card/src/fixture/fixture-host';
import { FIXTURE_TOOL_ARGS } from '../../../packages/approval-card/src/fixture/fixture-proposal';
import { unreadableNoteLine } from '../../../packages/approval-card/src/lib/approval-flow';
import { ApprovalCard } from '../../../packages/approval-card/src/components/ApprovalCard';
import type { Proposal, PreviewResponse, RequestContextResponse } from '../../../packages/approval-card/src/types';
import { MemoryRouter } from 'react-router-dom';
import { GiveCard, OwnMandates } from '../src/screens/Mandates';
import { RequestPanel } from '../src/screens/RequestPanel';
import { PhoneTop } from '../src/screens/PhoneTop';
import { RequestCard } from '../src/screens/Requests';
import { AuthCard } from '../../../packages/approval-card/src/pages/mandates/MandatesPage';
import type { GiveItem } from '../src/lib/mandate-give';
import { CASES, type ParityCase } from './cases';

declare const __PROFILES__: Record<string, AgentProfile>;

const params = new URLSearchParams(location.search);
const c: ParityCase = CASES.find((x) => x.id === params.get('case')) ?? CASES[0];
const card = (['phone', 'list', 'phone-list', 'phone-panel', 'phone-top', 'action-gateway', 'action-phone'] as const).find((x) => x === params.get('card')) ?? 'gateway';
const profile = __PROFILES__[`${c.folder}@${c.version}`];
const NOW = Math.floor(Date.now() / 1000);

// ?unreadable=<Name>: the gateway's note could not be sealed for the person whose AI asked (the real line-maker, as approval-decision.ts calls it).
const unreadableName = params.get('unreadable');
const decideForFixture = async (a: { kind: string }) => {
  if (a.kind !== 'change' || !unreadableName) return {};
  const detail = unreadableNoteLine(['did:key:proposer', 'did:key:decider'], { self: ['fixture-owner', 'did:key:decider'], proposer: ['proposer-id', 'did:key:proposer'], owner: [], nameOf: (l) => (l === 'did:key:proposer' ? unreadableName : l) });
  return detail ? { detail, noteUnreadable: true } : {};
};

const none: RequestContextResponse = { request: { status: 'none' }, history: { status: 'no_customer_link' } };
const requestContext: RequestContextResponse = c.request ? {
  request: { status: 'ok', connector: 'email', kind: 'message', implicit: false, author: 'Maria Muster <maria@example.com>', at: new Date((NOW - 3600) * 1000).toISOString(), title: 'Question about the studio hours', body: 'Hello, are you open on Saturdays?', chain: [] },
  history: { status: 'no_customer_link' },
} : none;

const args = { profile: c.folder, profile_id: profile.id, limits: c.limits, scope: c.scope, intent: c.intent, mode: c.mode, duration_hours: c.durationHours, title: c.title };
const proposal: Proposal = {
  id: 'parity-proposal', authorizationId: 'auth-setup-1', profileId: 'github.com/humanagencyprotocol/hap-profiles/delegation@0.6', path: 'delegation/create',
  pendingDomains: ['owner'], committedBy: {}, rejectedBy: null, tool: 'setup__create_mandate', executionContext: {}, status: 'pending', executionResult: null,
  createdAt: NOW - 120, expiresAt: NOW + 3600, createdBy: 'fixture-owner', toolArgs: args,
};

const actionProposal: Proposal = {
  ...proposal, id: 'action-proposal', profileId: 'email@0.11', path: 'email/send', tool: 'records__create_record', toolArgs: undefined, content: { ciphertext: 'fixture-ciphertext', keys: {} },
  executionContext: {}, pendingDomains: ['owner'],
};

const preview: PreviewResponse = {
  status: 'ok', integration: 'setup', tool: 'describe_mandate_proposal', readAt: NOW * 1000, describesProposal: true,
  body: { structured: {
    proposal: `New mandate · ${profile.name}`, profile_version: `${c.folder} ${profile.version}`, workspace: 'Personal', mode: c.mode, title: c.title, intent: c.intent,
    checks: [`${profile.name} is allowed by your Setup mandate`, `${c.mode} — within the modes your Setup mandate allows`, 'Proposals today: 1 of 10'],
  } },
};

// ?evil=1: arguments the AI wrote that name pictures on the web (the card must draw none of them, security plan A4), and one inline picture.
// ?line=<text>: the card context of the sealed content carries this added line for the field `body` (security plan A5).
const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs=';
const EVIL_ARGS = {
  image_url: 'https://tracker.example/pixel.png?who=approver',
  photo: 'https://tracker.example/photo.jpg',
  banner: 'https://tracker.example/banner.webp',
  inline_image: PIXEL,
  _imagePreview: 'data:image/gif;base64,R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs=',
};
const sealedArgs = (): Record<string, unknown> => ({ ...FIXTURE_TOOL_ARGS, ...(params.get('evil') ? EVIL_ARGS : {}) });
const lineText = params.get('line');

const short = (id: string) => id.replace(/@.*$/, '').split('/').pop();
const host: ApprovalHost = {
  ...fixtureHost,
  data: {
    ...fixtureHost.data,
    decryptProposalContent: async (wire) => {
      if (wire.ciphertext !== 'fixture-ciphertext') throw new Error('fixture host: no key wrap for this payload');
      return {
        plaintext: JSON.stringify(sealedArgs()),
        ...(lineText ? { context: { display: null, execution_mapping: {}, linked_record: null, gateway_version: '0.0.0-test', added_line: { field: 'body', text: lineText } } } : {}),
      };
    },
    listProfiles: async () => Object.values(__PROFILES__).map((p) => ({ id: p.id, name: p.name ?? short(p.id), version: p.version } as never)),
    getProfile: async (id: string) => Object.values(__PROFILES__).find((p) => p.id === id) ?? Promise.reject(new Error('unknown profile')),
    getProposal: async () => proposal,
    // The action cards draw the sealed arguments themselves (no system read), as a card does when the preview read is not there.
    getProposalPreview: async (id: string) => (id === 'action-proposal' ? Promise.reject(new Error('fixture host: no preview for the action card')) : preview),
    getProposalRequestContext: async () => requestContext,
  },
};
configureApprovalHost(host);

const item: GiveItem = {
  key: 'give:parity:1', mandateId: 'parity', version: 1, op: 'grant', preparedBy: 'Office Mac', preparedAt: NOW - 120, title: c.title,
  profile, bounds: { profile: profile.id, ...c.limits }, scope: c.scope, intent: c.intent,
  payload: { commitment_mode: c.mode, issued_at: NOW, expires_at: NOW + c.durationHours * 3600 } as unknown as MandatePayload,
  members: {}, expiresAt: NOW + c.durationHours * 3600, lastsSeconds: c.durationHours * 3600, proposalId: 'parity-proposal', workspace: 'Personal',
  requestContext,
};

const noop = () => undefined;
const wrap = { maxWidth: params.get('max') ? Number(params.get('max')) : 640, margin: '0 auto', ...(params.get('h') ? { height: Number(params.get('h')), display: 'flex', flexDirection: 'column' as const } : {}) };

async function boot() {
  if (params.get('page') === 'colleague') { await (await import('./colleague')).bootColleague(); return; }
  if (params.get('page') === 'headline') { await (await import('./headline')).bootHeadline(); return; }
  if (params.get('page')) { await (await import('./pages')).bootPages(); return; }
  if (card === 'phone' || card === 'phone-list' || card === 'phone-panel' || card === 'phone-top' || card === 'action-phone') await import('../src/approve.css');
  const listItem = {
    authorization_id: 'auth-list-1', profile_id: profile.id, path: 'x', title: c.title, sp_status: 'active', frame: { profile: profile.id, ...c.limits },
    required_domains: ['owner'], attested_domains: ['owner'], missing_domains: [], deferred_commitment_domains: c.mode === 'review' ? ['owner'] : [],
    created_at: new Date((NOW - 20 * 86400) * 1000).toISOString(), earliest_expiry: new Date((NOW + 30 * 86400) * 1000).toISOString(), remaining_seconds: 30 * 86400,
    approvers_frozen: [], above_cap: false,
  } as never;
  const noop2 = () => undefined;
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <main style={wrap} data-testid={`parity-${card}`}>
        {card === 'list' ? (
          <MemoryRouter>
            <AuthCard
              item={listItem} revokedSet={new Set()} expandedHash={null} gateCache={{}} gateLoading={null} copiedHash={null} revokingHash={null} copyingHash={null}
              profileConfigCache={new Map()} area={profile.name ?? c.folder} mode="personal" activeDomain="owner" group={null} groupId={null}
              onExpand={noop2} onCopyHash={noop2} onCopy={noop2} onRevoke={noop2} onExtend={noop2} scope={c.scope}
            />
          </MemoryRouter>
        ) : card === 'phone-list' ? (
          <OwnMandates items={[{ authorizationId: 'a', mandateId: 'm', version: 1, title: c.title, expiresAt: NOW + 30 * 86400, mode: c.mode, fields: {}, givenOn: null, givenAt: null }]} nowSeconds={NOW} onEnd={noop2} />
        ) : card === 'action-gateway' ? (
          <ApprovalCard proposal={actionProposal} currentUserId="fixture-owner" decide={async () => ({})} />
        ) : card === 'action-phone' ? (
          <RequestCard proposal={actionProposal} userId="fixture-owner" decide={async () => ({})}
            check={{ ok: true, ready: { facts: { mandateId: 'm1', actionType: 'send' }, contentHash: 'sha256:' + '0'.repeat(64), args: sealedArgs(), executionContext: { title: 'Test C - approve this action on the phone' }, display: {}, route: { kind: 'domain', domain: 'owner' } } as never }} />
        ) : card === 'phone-top' ? (
          <div className="ap-shell"><PhoneTop /><h1 style={{ padding: '0 var(--space-3)' }}>Your mandates</h1></div>
        ) : card === 'phone-panel' ? (
          <RequestPanel position={{ index: 1 }} total={2} prevId={null} nextId="x" onMove={noop} onLater={noop} autoOpen onToggleAuto={noop} shown={null} other={{ key: 'give:parity:1', node: <GiveCard state={{ step: 'review', item }} nowSeconds={NOW} onGive={noop} onLater={noop} onReject={async () => ({})} onAskChanges={async () => ({})} onCancelTouch={noop} onCheckAgain={noop} onDone={noop} dismissLabel="Next" /> }} />
        ) : card === 'phone'
          ? <GiveCard state={{ step: 'review', item }} nowSeconds={NOW} onGive={noop} onLater={noop} onReject={async () => ({})} onAskChanges={async () => ({})} onCancelTouch={noop} onCheckAgain={noop} onDone={noop} dismissLabel="Next" />
          : <ApprovalCard proposal={proposal} currentUserId="fixture-owner" decide={decideForFixture} />}
      </main>
    </StrictMode>,
  );
}
void boot();
