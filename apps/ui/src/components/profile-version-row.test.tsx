// @vitest-environment jsdom
/** Where a call's arguments are listed (the ticket's "What was sent"), a profile version reads "Email 0.12", never as its id. */
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const NEWEST = { id: 'example.com/p/garden@0.3', name: 'Garden', version: '0.3', boundsSchema: { fields: {} } };
vi.mock('@suveren/approval-card/host', () => ({ hostData: () => ({ listProfiles: async () => [NEWEST], getProfile: async (id: string) => ({ ...NEWEST, id }), getIntegrationManifests: async () => ({ manifests: [] }), getLabelManifests: async () => [] }) }));
const { ProposalArgs } = await import('@suveren/approval-card/components/ProposalArgs');
afterEach(cleanup);

it('the area and its version in words; the newest version is not named as if it were the one meant', async () => {
  const display = { approvalView: { profile: { label: 'Profile', kind: 'profile' }, profile_id: { label: 'Version', kind: 'profile-version' } } } as never;
  render(<ProposalArgs args={{ profile: 'garden', profile_id: 'example.com/p/garden@0.2' }} display={display} />);
  expect((await screen.findByText('Garden 0.2')).textContent).toBe('Garden 0.2');
  expect(document.body.textContent).toContain('Version');
  expect(document.body.textContent).not.toMatch(/example\.com|@|0\.3/);
});
