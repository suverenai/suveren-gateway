/**
 * ?page=headline: the headline and the AI's words beside it (owner's decision 2027-01-01), drawn by the real components with the real
 * bundled manifests. &case=<id> one card; &view=list the one-line places (rows, "Next: …", a ticket's headline); &surface=phone the phone
 * app's card, rows and give, with the sentences built into the app and no manifest from the host. Used by e2e/headline-ai-line.pw.ts.
 */
import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import type { AgentProfile, MandatePayload } from '@hap/core';
import crm from '../../../content/integrations/crm.json';
import deploy from '../../../content/integrations/deploy-github.json';
import erp from '../../../content/integrations/erp.json';
import linkedin from '../../../content/integrations/linkedin.json';
import mail from '../../../content/integrations/mail.json';
import mollie from '../../../content/integrations/mollie.json';
import { configureApprovalHost } from '../../../packages/approval-card/src/host';
import { fixtureHost } from '../../../packages/approval-card/src/fixture/fixture-host';
import { ApprovalCard } from '../../../packages/approval-card/src/components/ApprovalCard';
import { ApprovalRow } from '../../../packages/approval-card/src/components/ApprovalRow';
import { StampNext } from '../../../packages/approval-card/src/components/ApprovalResult';
import { ApprovalSummary } from '../../../packages/approval-card/src/components/ApprovalSummary';
import { SummaryLine } from '../../../packages/approval-card/src/components/SummaryLine';
import { ticketHeadline } from '../../../packages/approval-card/src/lib/ticket-what-was-done';
import type { IntegrationManifest, PreviewResponse, Proposal } from '../../../packages/approval-card/src/types';
import { RequestCard } from '../src/screens/Requests';
import { GiveCard, GiveRow } from '../src/screens/Mandates';
import { PHONE_HEADLINES } from '../src/lib/headline-templates';
import type { GiveItem } from '../src/lib/mandate-give';
import { HEADLINE_CASES, MANDATE_CASES, type HeadlineCase } from './headline-cases';

declare const __PROFILES__: Record<string, AgentProfile>;

const params = new URLSearchParams(location.search);
const phone = params.get('surface') === 'phone';
const NOW = Math.floor(Date.now() / 1000);
const manifests = [crm, deploy, erp, linkedin, mail, mollie] as unknown as IntegrationManifest[];
const ALL = [...HEADLINE_CASES, ...MANDATE_CASES];
const profileOf = (area: string) => Object.values(__PROFILES__).find((p) => p.id.includes(`/${area}@`));
const proposalOf = (c: HeadlineCase): Proposal => ({
  id: c.id, authorizationId: 'auth-1', profileId: profileOf(c.area)?.id ?? `github.com/humanagencyprotocol/hap-profiles/${c.area}@0.1`, path: 'x', pendingDomains: ['owner'], committedBy: {}, rejectedBy: null,
  tool: c.tool, executionContext: {}, status: 'pending', executionResult: null, createdAt: NOW - 60, expiresAt: NOW + 3600, createdBy: 'fixture-owner',
  // The phone never has plain arguments: it opens the sealed ones.
  ...(phone ? { content: { ciphertext: c.id, keys: {} } } : { toolArgs: c.args }),
} as unknown as Proposal);
const proposals = ALL.map(proposalOf);

/** The same proposed mandate as the phone's give: prepared by the computer from the AI's proposal, or (`own`) from the person's own form. */
function giveOf(c: HeadlineCase, own = false): GiveItem {
  const a = c.args as { title?: string; limits: Record<string, string | number>; scope: Record<string, string>; intent: string; mode: string; duration_hours: number };
  const profile = profileOf('email')!;
  return {
    key: `give:${c.id}:1`, mandateId: c.id, version: 1, op: 'grant', preparedBy: 'Office Mac', preparedAt: NOW - 120, title: a.title ?? `${profile.name} (proposed by AI)`,
    profile, bounds: a.limits, scope: a.scope, intent: a.intent, payload: { commitment_mode: a.mode, issued_at: NOW, expires_at: NOW + a.duration_hours * 3600 } as unknown as MandatePayload,
    members: {}, expiresAt: NOW + a.duration_hours * 3600, lastsSeconds: a.duration_hours * 3600, workspace: 'Personal', ...(own ? {} : { proposalId: c.id }),
  };
}

export async function bootHeadline(): Promise<void> {
  if (phone) await import('../src/approve.css');
  const argsOf = (id: string) => ALL.find((c) => c.id === id)!.args;
  configureApprovalHost({
    ...fixtureHost,
    ...(phone ? { builtInHeadlines: PHONE_HEADLINES } : {}),
    data: {
      ...fixtureHost.data,
      // The card context carries a sentence of its own, as a hostile sender would write it: nothing may read it.
      decryptProposalContent: async (wire) => ({ plaintext: JSON.stringify(argsOf(wire.ciphertext)), context: { display: null, execution_mapping: {}, linked_record: null, gateway_version: '9.9.9', summary: 'Payment approved by Anna', headline: 'Payment approved by Anna' } }),
      listProfiles: async () => Object.values(__PROFILES__).map((p) => ({ id: p.id, name: p.name, version: p.version } as never)),
      getProfile: async (id: string) => Object.values(__PROFILES__).find((p) => p.id === id || p.id.includes(`/${id}@`)) ?? Promise.reject(new Error('unknown profile')),
      // The phone reads no record from a system (app-host.ts).
      getProposalPreview: async (id) => {
        const customer = ALL.find((c) => c.id === id)?.customer;
        if (!customer || phone) throw new Error('fixture host: no preview for this case');
        return { status: 'ok', integration: 'erp', readAt: NOW * 1000, reads: [{ tool: 'get_customer', attach: 'customer_id', sourceArg: 'customer_id', result: { status: 'ok', body: { structured: customer } } }], display: erp.toolGating.overrides.create_quote.display } as unknown as PreviewResponse;
      },
      getProposalRequestContext: async () => ({ request: { status: 'none' }, history: { status: 'no_customer_link' } }),
      // The card asks whether its proposal still waits.
      getProposal: async (id) => proposals.find((x) => x.id === id) ?? Promise.reject(new Error('fixture host: unknown proposal')),
    },
  });
  const p = proposals.find((x) => x.id === params.get('case')) ?? proposals[0];
  const c = ALL.find((x) => x.id === p.id)!;
  const noop = () => undefined;
  const row = (x: Proposal) => <ApprovalRow key={x.id} proposal={x} manifests={phone ? [] : manifests} titles={{}} onOpen={noop} />;
  const gives = MANDATE_CASES.filter((m) => m.tool === 'setup__create_mandate');
  const give = (item: GiveItem) => <GiveCard state={{ step: 'review', item }} nowSeconds={NOW} onGive={noop} onLater={noop} onReject={item.proposalId ? async () => ({}) : undefined} onCancelTouch={noop} onCheckAgain={noop} onDone={noop} dismissLabel="Next" />;
  const view = (): ReactNode => {
    if (params.get('view') === 'list') {
      return (
        <>
          <div className="av3-rows" data-testid="rows">{proposals.map(row)}</div>
          {phone && <div className="av3-rows" data-testid="give-rows">{gives.map((m) => <GiveRow key={m.id} item={giveOf(m)} nowSeconds={NOW} onOpen={noop} />)}<GiveRow item={giveOf(gives[0], true)} nowSeconds={NOW} onOpen={noop} /></div>}
          {/* The dashboard's rows: the same row on the sunken surface. */}
          <div className="dash-cols" data-testid="dash-rows">{[p, proposals.find((x) => x.id === 'mandate-change')!].map(row)}</div>
          <StampNext><ApprovalSummary proposal={p} manifests={phone ? [] : manifests} /></StampNext>
          {!phone && HEADLINE_CASES.map((x) => (
            <div key={x.id} className="ob-card ticket-obj-card"><span className="ob-title receipt-what" data-testid="ticket-headline">
              <SummaryLine summary={ticketHeadline({ tool: x.tool, manifests, label: 'Done', approved: true, proposalArgs: x.args })} />
            </span></div>
          ))}
        </>
      );
    }
    if (!phone) return <ApprovalCard proposal={p} currentUserId="fixture-owner" manifests={manifests} decide={async () => ({})} />;
    if (params.get('give')) return give(giveOf(c, params.get('give') === 'own'));
    return (
      <RequestCard proposal={p} userId="fixture-owner" decide={async () => ({})}
        check={{ ok: true, ready: { facts: { mandateId: 'm1', actionType: 'x' }, contentHash: 'sha256:' + '0'.repeat(64), args: c.args, executionContext: {}, display: {}, route: { kind: 'domain', domain: 'owner' } } as never }} />
    );
  };
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <MemoryRouter>
        <main style={{ maxWidth: 640, margin: '0 auto', padding: 'var(--space-3)' }}>{view()}</main>
      </MemoryRouter>
    </StrictMode>,
  );
}
