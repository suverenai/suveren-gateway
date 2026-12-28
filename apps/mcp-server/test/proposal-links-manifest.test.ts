import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { invalidProposalLinksReason, manifestRefusalReason, type IntegrationManifest } from '../src/lib/manifest-loader';

/**
 * Security review 2026-12, finding 5b: the AI chose where a button on the approval card pointed (deploy's
 * "Open this build" = `{deployment_url}`, an argument the AI fills freely). The loader now refuses a manifest whose
 * link template has no fixed origin, or fills a placeholder from an argument no tool maps into the ticket.
 */
const DIR = join(import.meta.dirname, '..', '..', '..', 'content', 'integrations');
const gating = { default: { category: 'disabled' }, overrides: { release: { category: 'write', executionMapping: { repo: 'allowed_repos' } } } };
const m = (proposalLinks: unknown) => ({ toolGating: gating, proposalLinks }) as unknown as Parameters<typeof invalidProposalLinksReason>[0];

describe('manifest proposalLinks', () => {
  it('accepts a fixed origin filled from a mapped argument', () => {
    expect(invalidProposalLinksReason(m([{ label: 'View repository', template: 'https://github.com/{repo}' }]))).toBeNull();
    expect(invalidProposalLinksReason(m([{ label: 'Search', template: 'https://h.example/s?q={repo}' }]))).toBeNull();
    expect(invalidProposalLinksReason(m(undefined))).toBeNull();
  });

  it('refuses a template whose origin is a placeholder or not written out', () => {
    for (const template of ['{deployment_url}', 'https://{host}/x', 'https://github.com:{port}/', 'https://a@github.com/', 'javascript:alert(1)', '//github.com/{repo}', 'https:///x']) {
      expect(invalidProposalLinksReason(m([{ label: 'x', template }]))).toMatch(/fixed http\(s\) origin/);
    }
  });

  it('refuses a placeholder no tool maps into the ticket', () => {
    expect(invalidProposalLinksReason(m([{ label: 'x', template: 'https://github.com/{deployment_url}' }]))).toMatch(/deployment_url.*executionMapping/);
  });

  it('refuses a malformed list', () => {
    expect(invalidProposalLinksReason(m({}))).toMatch(/must be a list/);
    expect(invalidProposalLinksReason(m([{ template: 'https://github.com/' }]))).toMatch(/label/);
  });

  it('the full manifest check runs it: the old deploy link is refused, every shipped manifest passes', () => {
    const deploy = JSON.parse(readFileSync(join(DIR, 'deploy-github.json'), 'utf-8')) as IntegrationManifest & { proposalLinks: unknown[] };
    expect(manifestRefusalReason(deploy, [])).toBeNull();
    const old = { ...deploy, proposalLinks: [{ label: 'Open this build', template: '{deployment_url}' }, ...deploy.proposalLinks] };
    expect(manifestRefusalReason(old as IntegrationManifest, [])).toMatch(/proposalLinks\[0\]\.template must start with a fixed/);
    for (const f of readdirSync(DIR).filter(n => n.endsWith('.json') && n !== 'index.json')) {
      const man = JSON.parse(readFileSync(join(DIR, f), 'utf-8')) as IntegrationManifest & { proposalLinks?: unknown };
      expect(invalidProposalLinksReason(man), f).toBeNull();
    }
  });
});
