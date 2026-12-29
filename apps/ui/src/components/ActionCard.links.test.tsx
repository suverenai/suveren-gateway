// @vitest-environment jsdom
/**
 * Security review 2026-12, finding 5b: the AI chose the target of the deploy card's "Open this build" button
 * (`{deployment_url}`, an argument the AI fills freely). The card now shows only links whose origin the manifest writes out,
 * filled from arguments the manifest maps into the ticket. Rendered with the shipped deploy manifest.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Proposal } from '@suveren/approval-card/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const AI_URL = 'https://evil.example/sign-in';
vi.mock('../lib/sp-client', () => ({ spClient: { getProposalOutcome: async () => ({ state: 'done', at: 1 }) } }));
vi.mock('../lib/use-outcome-round', () => ({ useOutcomeRound: () => 0 }));
vi.mock('./TicketWhatWasDone', () => ({ TicketWhatWasDone: () => null }));
vi.mock('./TicketWhatYouSaw', () => ({ TicketWhatYouSaw: () => null }));
vi.mock('./ProfileRail', () => ({ ProfileRail: () => null }));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ domain: '' }) }));
vi.mock('../lib/approval-decision', () => ({ decideInQueue: async () => ({}) }));
vi.mock('../lib/approval-team-info', () => ({ useApprovalTeamInfo: () => ({ nameOf: () => undefined, noteNames: {} }) }));
vi.mock('../lib/use-archived-proposal-args', () => ({
  useArchivedProposalArgs: () => ({ repo: 'acme/site', environment: 'production', workflow: 'deploy.yml', commit: 'a'.repeat(40), deployment_url: 'https://evil.example/sign-in' }),
}));
vi.mock('@suveren/approval-card/lib/use-proposal-content', () => ({
  useProposalContent: () => ({ toolArgs: undefined }),
  useDecryptedNote: () => null,
}));

import { ActionCard } from './ActionCard';
import type { ThreadItem } from '../lib/thread-aggregator';

const MANIFEST = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', '..', 'content', 'integrations', 'deploy-github.json'), 'utf-8'));
const release = MANIFEST.toolGating.overrides.release;
// What getToolDisplay() hands the page for this tool (integration-manager.ts).
const toolDisplay = { inputSchema: {}, nonContentArgs: release.nonContentArgs, executionMapping: release.executionMapping };

const item = (): ThreadItem => {
  const proposal = { id: 'p1', tool: 'deploy-github__release', profileId: 'deploy@0.13', status: 'executed', createdAt: Math.floor(Date.now() / 1000) } as Proposal;
  return { kind: 'proposal', id: proposal.id, sortTimestamp: proposal.createdAt, commitmentMode: 'review', profileId: proposal.profileId, proposal };
};

afterEach(cleanup);

describe('deploy card links (5b)', () => {
  it('shows no button to the address the AI passed, only the repository link the manifest points', () => {
    const { container } = render(<ActionCard item={item()} manifests={[MANIFEST]} proposalLinks={MANIFEST.proposalLinks} toolDisplay={toolDisplay as never} />);
    const hrefs = [...container.querySelectorAll('a[href]')].map(a => a.getAttribute('href'));
    expect(hrefs).not.toContain(AI_URL);
    expect(hrefs.some(h => h?.startsWith('https://evil.example'))).toBe(false);
    expect(hrefs).toContain('https://github.com/acme/site');
  });

  it('the old AI-pointed template gives no link even if a manifest still declares it', () => {
    const links = [{ label: 'Open this build', template: '{deployment_url}' }, ...MANIFEST.proposalLinks];
    const { container } = render(<ActionCard item={item()} manifests={[MANIFEST]} proposalLinks={links} toolDisplay={toolDisplay as never} />);
    const hrefs = [...container.querySelectorAll('a[href]')].map(a => a.getAttribute('href'));
    expect(hrefs).not.toContain(AI_URL);
    expect(container.textContent).not.toContain('Open this build');
  });
});
