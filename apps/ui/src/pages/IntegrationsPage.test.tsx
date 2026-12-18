import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { IntegrationsPage, ConnectorCards, CompanyRefusals } from './IntegrationsPage';
import { manifestsFields } from '../contexts/IntegrationStatusContext';
import type { PolicyFileNotice } from '../lib/sp-client';

// The page reads its state from the connector-status context; the test feeds it what that context would hold.
const status: { notice: PolicyFileNotice | null; entries: IntegrationEntry[] } = { notice: null, entries: [] };
vi.mock('@suveren/approval-card/components/LoadGate', async (orig) => {
  const real = await orig<typeof import('@suveren/approval-card/components/LoadGate')>();
  return { ...real, useNetworkSettled: () => true, LoadGate: ({ children }: { children: React.ReactNode }) => <>{children}</>, Gated: ({ children }: { children: React.ReactNode }) => <>{children}</> };
});
vi.mock('../hooks/useSimulationMode', () => ({ useSimulationMode: () => false }));
vi.mock('../contexts/IntegrationStatusContext', async (orig) => {
  const real = await orig<typeof import('../contexts/IntegrationStatusContext')>();
  return {
    ...real,
    useIntegrationStatus: () => ({ loading: false, mcpServerUp: true, manifestsError: false, entries: status.entries, companyConnectors: null, policyFileNotice: status.notice, attentionCount: 0, activeSessions: 0, refresh: async () => {} }),
  };
});
import type { IntegrationEntry } from '../contexts/IntegrationStatusContext';

// A multi-area connector shaped like content/integrations/erp.json: manifest area `sales`, tool-level
// areas `invoicing` and `master-data`. The bug: it was drawn once per area.
function entry(id: string, name: string, profile: string, overrideProfiles: string[] = []): IntegrationEntry {
  return {
    id,
    state: 'running',
    manifest: {
      id, name, profile, credentials: { fields: [] }, simulation: null,
      toolGating: { overrides: Object.fromEntries(overrideProfiles.map((p, i) => [`t${i}`, { profile: p }])) },
    } as unknown as IntegrationEntry['manifest'],
    integration: { id, name, running: true, toolCount: 3 } as unknown as IntegrationEntry['integration'],
  };
}

describe('ConnectorCards — one card per connector', () => {
  const entries = [
    entry('a', 'Alpha', 'sales', ['invoicing', 'master-data']),
    entry('b', 'Beta', 'records'),
  ];
  const html = renderToStaticMarkup(
    <MemoryRouter><ConnectorCards entries={entries} catalog={[]} refresh={() => {}} onSuccess={() => {}} /></MemoryRouter>,
  );

  it('draws a multi-area connector once, not once per area', () => {
    expect(html.match(/class="card-title ob-title"/g)).toHaveLength(2);
    expect(html.match(/>Alpha</g)).toHaveLength(1);
  });

  it('shows every area of the connector as a chip, and only its own', () => {
    const alpha = html.slice(0, html.indexOf('Beta'));
    expect(alpha.match(/class="int-area"/g)).toHaveLength(3);
    for (const a of ['sales', 'invoicing', 'master-data']) expect(alpha).toContain(`data-area="${a}"`);
    expect(html.match(/class="int-area"/g)).toHaveLength(4);
  });

  it('shows the Live pill for a connector that is not simulated', () => {
    expect(html.match(/>Live</g)).toHaveLength(2);
  });
});

describe('company connectors on the connectors page', () => {
  const company = entry('acme-erp', 'Acme ERP', 'master-data');
  (company.manifest as unknown as { addedByCompany: boolean }).addedByCompany = true;
  (company.manifest as unknown as { toolGating: unknown }).toolGating = {
    overrides: {
      preview_delete: { category: 'read', readReason: 'Shows what a delete would remove; it changes nothing.' },
      list_orders: { category: 'read' },
      create_order: { executionMapping: {}, staticExecution: { action_type: 'write' } },
    },
  };

  it('marks a loaded company connector "Added by your company" and shows the reason for a read-marked change', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter><ConnectorCards entries={[company, entry('b', 'Beta', 'records')]} catalog={[]} refresh={() => {}} onSuccess={() => {}} /></MemoryRouter>,
    );
    expect(html.match(/data-testid="added-by-company"/g)).toHaveLength(1);
    expect(html).toContain('Added by your company');
    expect(html).toContain('Shows what a delete would remove; it changes nothing.');
    expect(html).toContain('preview_delete');
    // Every read is listed, with or without a stated reason; a tool that changes something is not.
    expect(html).toContain('list_orders</b>');
    expect(html).not.toContain('create_order</b>');
  });

  it('lists a refused company connector with the reason the gateway gave', () => {
    const html = renderToStaticMarkup(
      <CompanyRefusals info={{ dir: '/x', folderReason: null, refused: [{ id: 'acme-erp', name: 'Acme ERP', folder: '/x/acme-erp', reason: 'the tool "delete_order" is marked as read, but its name says "delete".' }] }} />,
    );
    expect(html).toContain('data-testid="company-refusals"');
    expect(html).toContain('Acme ERP');
    expect(html).toContain('was not loaded: the tool &quot;delete_order&quot; is marked as read');
  });

  it('shows a refused folder once, and nothing where there is no folder or nothing was refused', () => {
    const folder = renderToStaticMarkup(<CompanyRefusals info={{ dir: '/x', folderReason: 'this computer\'s gateway user can add files to the folder "/x".', refused: [] }} />);
    expect(folder).toContain('data-testid="company-folder-refused"');
    expect(renderToStaticMarkup(<CompanyRefusals info={null} />)).toBe('');
    expect(renderToStaticMarkup(<CompanyRefusals info={{ dir: '/x', folderReason: null, refused: [] }} />)).toBe('');
  });
});

const NOTICE: PolicyFileNotice = { reason: 'the file is not owned by root', ignoredKeys: ['ConnectorsDir'], path: '/etc/suveren/gateway-policy.json' };
const BODY = "This gateway did not load your company&#x27;s connectors. The file with IT&#x27;s settings on this computer is not protected the way this version needs. Your AI cannot use them until IT fixes it.";

describe('IT policy file notice', () => {
  it('shows heading, the full decided body, and the For-IT line with path and reason; one heading with refusals', () => {
    const html = renderToStaticMarkup(<CompanyRefusals info={null} notice={NOTICE} />);
    expect(html).toContain('data-testid="policy-file-notice"');
    expect(html).toContain("Not loaded<small>your company&#x27;s connectors</small>");
    expect(html).toContain(BODY);
    expect(html).toContain("For IT: /etc/suveren/gateway-policy.json does not count as IT&#x27;s: the file is not owned by root.");
    expect(renderToStaticMarkup(<CompanyRefusals info={null} notice={null} />)).toBe('');
    const both = renderToStaticMarkup(<CompanyRefusals notice={NOTICE} info={{ dir: '/x', folderReason: null, refused: [{ id: 'a', folder: '/x/a', reason: 'no fingerprint' }] }} />);
    expect(both.match(/Not loaded</g)).toHaveLength(1);
    expect(both).toContain('data-testid="policy-file-notice"');
    expect(both).toContain('data-testid="company-refused-connector"');
  });

  it('the page renders the notice from the status context, and not without it', () => {
    status.notice = NOTICE;
    const shown = renderToStaticMarkup(<MemoryRouter><IntegrationsPage /></MemoryRouter>);
    status.notice = null;
    const none = renderToStaticMarkup(<MemoryRouter><IntegrationsPage /></MemoryRouter>);
    expect(none).not.toContain('policy-file-notice');
    expect(shown).toContain('policy-file-notice');
    expect(shown).toContain(BODY);
  });

  it('the page shows the block at the top, above the connector list', () => {
    status.notice = NOTICE;
    status.entries = [entry('a', 'Alpha', 'sales'), entry('b', 'Beta', 'records')];
    const html = renderToStaticMarkup(<MemoryRouter><IntegrationsPage /></MemoryRouter>);
    status.notice = null;
    status.entries = [];
    const block = html.indexOf('data-testid="company-refusals"');
    expect(block).toBeGreaterThan(-1);
    expect(html.indexOf('class="card-title ob-title"')).toBeGreaterThan(block);
    expect(html.indexOf('>Alpha<')).toBeGreaterThan(block);
  });

  it('the context takes the field from the manifests answer', () => {
    expect(manifestsFields({ manifests: [], policyFileNotice: NOTICE }).policyFileNotice).toEqual(NOTICE);
    expect(manifestsFields({ manifests: [] }).policyFileNotice).toBeNull();
  });
});
