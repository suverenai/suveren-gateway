/**
 * ?page=headline: the approval card's headline and the AI's words beside it (owner's decision 2027-01-01), drawn by the real
 * components with the real bundled manifests. &case=<id> one card; &view=list the one-line places (rows, "Next: …", a ticket's
 * headline); &surface=phone the phone app's card. Used by e2e/headline-ai-line.pw.ts.
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import crm from '../../../content/integrations/crm.json';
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
import { HEADLINE_CASES } from './headline-cases';

const params = new URLSearchParams(location.search);
const NOW = Math.floor(Date.now() / 1000);
const manifests = [crm, erp, linkedin, mail, mollie] as unknown as IntegrationManifest[];
const proposals: Proposal[] = HEADLINE_CASES.map((c) => ({
  id: c.id, authorizationId: 'auth-1', profileId: `github.com/humanagencyprotocol/hap-profiles/${c.area}@0.1`, path: 'x', pendingDomains: ['owner'], committedBy: {}, rejectedBy: null,
  tool: c.tool, executionContext: {}, status: 'pending', executionResult: null, createdAt: NOW - 60, expiresAt: NOW + 3600, createdBy: 'fixture-owner', toolArgs: c.args,
} as unknown as Proposal));

export async function bootHeadline(): Promise<void> {
  const phone = params.get('surface') === 'phone';
  if (phone) await import('../src/approve.css');
  configureApprovalHost({
    ...fixtureHost,
    data: {
      ...fixtureHost.data,
      // The phone opens sealed content only, never the server's plain arguments.
      decryptProposalContent: async (wire) => ({ plaintext: JSON.stringify(HEADLINE_CASES.find((c) => c.id === wire.ciphertext)!.args) }),
      getProposalPreview: async (id) => {
        const customer = HEADLINE_CASES.find((c) => c.id === id)?.customer;
        if (!customer) throw new Error('fixture host: no preview for this case');
        return { status: 'ok', integration: 'erp', readAt: NOW * 1000, reads: [{ tool: 'get_customer', attach: 'customer_id', sourceArg: 'customer_id', result: { status: 'ok', body: { structured: customer } } }], display: erp.toolGating.overrides.create_quote.display } as unknown as PreviewResponse;
      },
      getProposalRequestContext: async () => ({ request: { status: 'none' }, history: { status: 'no_customer_link' } }),
      // The card asks whether its proposal still waits.
      getProposal: async (id) => proposals.find((x) => x.id === id) ?? Promise.reject(new Error('fixture host: unknown proposal')),
    },
  });
  const p = proposals.find((x) => x.id === params.get('case')) ?? proposals[0];
  const noop = () => undefined;
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <MemoryRouter>
        <main style={{ maxWidth: 640, margin: '0 auto', padding: 'var(--space-3)' }}>
          {params.get('view') === 'list' ? (
            <>
              <div className="av3-rows">{proposals.map((x) => <ApprovalRow key={x.id} proposal={x} manifests={manifests} titles={{}} onOpen={noop} />)}</div>
              {/* The dashboard's rows: the same row on the sunken surface. */}
              <div className="dash-cols" data-testid="dash-rows"><ApprovalRow proposal={p} manifests={manifests} titles={{}} onOpen={noop} /></div>
              <StampNext><ApprovalSummary proposal={p} manifests={manifests} /></StampNext>
              {proposals.map((x) => (
                <div key={x.id} className="ob-card ticket-obj-card"><span className="ob-title receipt-what" data-testid="ticket-headline">
                  <SummaryLine summary={ticketHeadline({ tool: x.tool, manifests, label: 'Done', approved: true, proposalArgs: x.toolArgs })} />
                </span></div>
              ))}
            </>
          ) : phone ? (
            <RequestCard proposal={{ ...p, toolArgs: undefined, content: { ciphertext: p.id, keys: {} } as never }} userId="fixture-owner" decide={async () => ({})}
              check={{ ok: true, ready: { facts: { mandateId: 'm1', actionType: 'x' }, contentHash: 'sha256:' + '0'.repeat(64), args: p.toolArgs, executionContext: {}, display: {}, route: { kind: 'domain', domain: 'owner' } } as never }} />
          ) : (
            <ApprovalCard proposal={p} currentUserId="fixture-owner" manifests={manifests} decide={async () => ({})} />
          )}
        </main>
      </MemoryRouter>
    </StrictMode>,
  );
}
