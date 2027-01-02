// @vitest-environment jsdom
/**
 * The page offers and uses only profile versions this gateway ships (the split comes from the control plane, tested there and with real
 * servers in suveren-e2e), and says "update the gateway" where there is none, before anything can be signed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { pickerEntries } from '../lib/picker-entries';
import { mandateRight } from '../lib/mandate-rights';

const team = { current: { id: 'g', name: 'Sales Vienna', isPersonal: false } };
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1' }, group: team.current, groupId: 'g', domain: 'u1', activeMembership: null, activeTeam: null }) }));
vi.mock('../lib/use-sp-url', () => ({ useSpUrl: () => '', teamSettingsHref: () => '', ENABLE_IN_TEAM_SETTINGS: '' }));
vi.mock('@suveren/approval-card/lib/area-catalog', () => ({ useAreaCatalog: () => [] }));
const { spClient } = await import('../lib/sp-client');
const { AuthorizePicker } = await import('./AuthorizePicker');
const { ExtendAuthModal } = await import('./ExtendAuthModal');

const P = (v: string) => ({ id: `example.com/acme/profiles/garden@${v}`, name: 'Garden', version: v, description: '', paths: [] });
const MANIFEST = { id: 'plants', name: 'Plants', description: 'd', profile: P('0.9').id, toolGating: {} } as never;
const RUNNING = [{ id: 'plants', running: true }] as never;
const NO_COMMON = 'Garden needs a newer gateway. Update the gateway, then try again.';
const json = (status: number, body: unknown) => vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('the picker', () => {
  it('offers the newest shipped version, with 0.10 above 0.9', () => {
    const [e] = pickerEntries([P('0.9'), P('0.10')], [MANIFEST], RUNNING, [], [P('0.11')]);
    expect(e).toMatchObject({ profile: { version: '0.10' }, ready: true });
    expect(e.cannotGive).toBeUndefined();
  });
  it('keeps an area with no version in common, not ready, and says to update the gateway (connector and built-in)', () => {
    const entries = pickerEntries([], [MANIFEST], RUNNING, [{ id: 'b', name: 'B', description: '', profile: 'garden', available: true }] as never, [P('0.11')]);
    expect(entries.map(e => [e.ready, e.cannotGive])).toEqual([[false, NO_COMMON], [false, NO_COMMON]]);
  });
  it('an area the Authority Server does not list at all stays out of the list, as before', () => {
    expect(pickerEntries([], [MANIFEST], RUNNING, [], [])).toEqual([]);
  });

  const page = async (lists: { profiles: unknown[]; notShipped: unknown[]; updateBy?: string } | Error, enabled: string[]) => {
    vi.spyOn(spClient, 'listProfileVersions').mockImplementation(async () => { if (lists instanceof Error) throw lists; return { updateBy: 'person', ...lists } as never; });
    vi.spyOn(spClient, 'getIntegrationManifests').mockResolvedValue({ manifests: [MANIFEST] } as never);
    vi.spyOn(spClient, 'getMcpHealth').mockResolvedValue({ integrations: RUNNING, builtins: [] } as never);
    vi.spyOn(spClient, 'getTeamProfileConfig').mockImplementation(async (_g, id) => (enabled.includes(id) ? { approvers: [], grantors: 'all' } : null) as never);
    await act(async () => { render(<MemoryRouter><AuthorizePicker /></MemoryRouter>); });
  };
  it('shows the sentence and no working button', async () => {
    await page({ profiles: [], notShipped: [P('0.11')] }, [P('0.11').id]);
    expect(screen.getByTestId('gateway-outdated').textContent).toBe(NO_COMMON);
    expect((screen.getByRole('button', { name: 'Give a mandate' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('the team enabled only a version this gateway does not ship: update the gateway, not "ask an admin"', async () => {
    await page({ profiles: [P('0.10')], notShipped: [P('0.11')] }, [P('0.11').id]);
    expect(document.body.textContent).toContain('Your team uses Garden 0.11, which needs a newer gateway. Update the gateway, then try again.');
    expect(document.body.textContent).not.toContain('Ask an admin');
    expect((screen.getByRole('button', { name: 'Give a mandate' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('areas that could not be read are an error, not "no integrations"', async () => {
    await page(new Error('The gateway could not read which versions.'), []);
    expect(screen.getByTestId('picker-load-error').textContent).toBe('The gateway could not read which versions.');
    expect(document.body.textContent).not.toContain('No integrations');
    // the page can be open before the gateway's other half answers: the person tries again without a reload
    await page({ profiles: [P('0.10')], notShipped: [] }, [P('0.10').id]).catch(() => {});
    cleanup();
    let silent = true;
    vi.spyOn(spClient, 'listProfileVersions').mockImplementation(async () => { if (silent) throw new Error('The gateway is still starting. Try again in a moment.'); return { profiles: [P('0.10')], notShipped: [], updateBy: 'person' } as never; });
    await act(async () => { render(<MemoryRouter><AuthorizePicker /></MemoryRouter>); });
    silent = false;
    await act(async () => { screen.getByRole('button', { name: 'Try again' }).click(); });
    expect(screen.queryByTestId('picker-load-error')).toBeNull();
    expect((screen.getByRole('button', { name: 'Give a mandate' }) as HTMLButtonElement).disabled).toBe(false);
  });
  it('where IT manages the installation, it names the administrator', async () => {
    await page({ profiles: [], notShipped: [P('0.11')], updateBy: 'administrator' }, []);
    expect(screen.getByTestId('gateway-outdated').textContent).toBe('Garden needs a newer gateway. Ask your administrator to update the gateway.');
  });
});

describe('mandateRight', () => {
  it('a version the team enabled and the gateway ships is given, whatever else is enabled', () => {
    expect(mandateRight({ isPersonal: false, configLoaded: true, grantors: 'all', userId: 'u', profileName: 'Garden', enabledNotShipped: '0.11' })).toEqual({ can: true });
  });
});

describe('the version a mandate goes under (give again, edit, extend, the card)', () => {
  it('the newest shipped one; never an older one than the mandate has; never an unchecked list', async () => {
    json(200, { profiles: [P('0.9'), P('0.10')], notShipped: [P('0.11')] });
    expect((await spClient.profileToGive(P('0.9').id)).version).toBe('0.10');
    await expect(spClient.profileToGive(P('0.11').id)).rejects.toThrow('This mandate uses Garden 0.11, which needs a newer gateway. Update the gateway, then try again.');
    json(200, { profiles: [], notShipped: [P('0.11')] });
    await expect(spClient.profileToGive('garden')).rejects.toThrow(NO_COMMON);
    json(200, { profiles: [P('0.11')] });
    await expect(spClient.listProfiles()).rejects.toThrow('The gateway could not read its areas. Try again in a moment.');
  });

  it('Extend: the sentence in place of a duration that could not be signed', async () => {
    json(200, { profiles: [P('0.10')], notShipped: [P('0.11')] });
    const item = { profile_id: P('0.11').id, authorization_id: 'a', frame: {}, attested_domains: [], path: 'a', remaining_seconds: 10 } as never;
    const picked = vi.fn();
    await act(async () => { render(<ExtendAuthModal item={item} onClose={() => {}} onSuccess={() => {}} onPickDuration={picked} />); });
    expect((await screen.findByRole('alert')).textContent).toBe('This mandate uses Garden 0.11, which needs a newer gateway. Update the gateway, then try again.');
    expect((screen.getByRole('button', { name: 'Extend' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
