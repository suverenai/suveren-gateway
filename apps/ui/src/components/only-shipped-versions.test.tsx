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
const member = { current: null as { role: string } | null };
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1' }, group: team.current, groupId: 'g', domain: 'u1', activeMembership: member.current, activeTeam: null }) }));
vi.mock('../lib/use-sp-url', () => ({ useSpUrl: () => '', teamSettingsHref: () => 'https://as.example/settings', ENABLE_IN_TEAM_SETTINGS: 'Enable' }));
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

  const TEAM_TEXT = 'Your team uses Garden 0.11, which needs a newer gateway. Update the gateway, then try again.';
  const page = async (lists: { profiles: unknown[]; notShipped: unknown[]; updateBy?: string } | Error, garden: Record<string, unknown> | Error = {}, who: { personal?: boolean; admin?: boolean } = {}) => {
    team.current = { id: 'g', name: 'Sales Vienna', isPersonal: !!who.personal };
    member.current = who.admin ? { role: 'admin' } : null;
    vi.spyOn(spClient, 'listProfileVersions').mockImplementation(async () => { if (lists instanceof Error) throw lists; return { updateBy: 'person', ...lists } as never; });
    vi.spyOn(spClient, 'getIntegrationManifests').mockResolvedValue({ manifests: [MANIFEST] } as never);
    vi.spyOn(spClient, 'getMcpHealth').mockResolvedValue({ integrations: RUNNING, builtins: [] } as never);
    const asked = vi.spyOn(spClient, 'teamVersions').mockImplementation(async () => { if (garden instanceof Error) throw garden; return { garden } as never; });
    await act(async () => { render(<MemoryRouter><AuthorizePicker /></MemoryRouter>); });
    return asked;
  };
  const button = () => screen.getByRole('button', { name: 'Give a mandate' }) as HTMLButtonElement;
  it('no version in common: the sentence and no working button', async () => {
    await page({ profiles: [], notShipped: [P('0.11')] }, { code: 'gateway_outdated', message: NO_COMMON });
    expect(screen.getByTestId('gateway-outdated').textContent).toBe(NO_COMMON);
    expect(button().disabled).toBe(true);
  });
  it('the team uses a version this gateway does not ship: update the gateway, not "ask an admin"', async () => {
    await page({ profiles: [P('0.10')], notShipped: [P('0.11')] }, { code: 'gateway_outdated', message: TEAM_TEXT });
    expect(document.body.textContent).toContain(TEAM_TEXT);
    expect(document.body.textContent).not.toContain('Ask an admin');
    expect(button().disabled).toBe(true);
  });
  it('a newer version waits for the admin: the older one is given, the line says so, and the form opens with that very version', async () => {
    const waits = { version: '0.10', text: 'Garden 0.10 is available. An admin of "Sales Vienna" has to enable it first.' };
    const asked = await page({ profiles: [P('0.9'), P('0.10')], notShipped: [] }, { profileId: P('0.9').id, waits });
    expect(asked).toHaveBeenCalledWith('g', ['garden']);
    expect(screen.getByTestId('newer-waits').textContent).toBe(waits.text);
    expect(screen.queryByTestId('enable-in-team-settings')).toBeNull();
    await act(async () => { button().click(); });
    expect(JSON.parse(sessionStorage.getItem('agentAuth')!).profileId).toBe(P('0.9').id);
    cleanup();
    await page({ profiles: [P('0.9'), P('0.10')], notShipped: [] }, { profileId: P('0.9').id, waits }, { admin: true });
    expect(screen.getByTestId('enable-in-team-settings')).toBeTruthy();
  });
  it('an older version that must not stand in: what the admin does, no button', async () => {
    await page({ profiles: [P('0.9'), P('0.10')], notShipped: [] }, { code: 'profile_not_enabled', message: 'x', version: '0.10', enabledVersion: '0.9' });
    expect(document.body.textContent).toContain('copy its settings from 0.9 to the new version');
    expect(button().disabled).toBe(true);
  });
  it('the team settings could not be read: an error with Try again, nothing offered', async () => {
    await page({ profiles: [P('0.10')], notShipped: [] }, new Error('The gateway could not read its areas. Try again in a moment.'));
    expect(screen.getByTestId('picker-load-error')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Give a mandate' })).toBeNull();
    cleanup();
    await page({ profiles: [P('0.10')], notShipped: [] }, { code: 'team_settings_unreadable', message: 'The team settings could not be read.' });
    expect(button().disabled).toBe(true);
  });
  it('a personal account takes the newest, and the team question is never asked', async () => {
    const asked = await page({ profiles: [P('0.9'), P('0.10')], notShipped: [] }, {}, { personal: true });
    await act(async () => { button().click(); });
    expect(JSON.parse(sessionStorage.getItem('agentAuth')!).profileId).toBe(P('0.10').id);
    expect(asked).not.toHaveBeenCalled();
  });
  it('areas that could not be read are an error, not "no integrations", and the person tries again without a reload', async () => {
    await page(new Error('The gateway is still starting. Try again in a moment.'), {}, { personal: true });
    expect(screen.getByTestId('picker-load-error').textContent).toBe('The gateway is still starting. Try again in a moment.');
    expect(document.body.textContent).not.toContain('No integrations');
    vi.spyOn(spClient, 'listProfileVersions').mockResolvedValue({ profiles: [P('0.10')], notShipped: [], updateBy: 'person' } as never);
    await act(async () => { screen.getByRole('button', { name: 'Try again' }).click(); });
    expect(screen.queryByTestId('picker-load-error')).toBeNull();
    expect(button().disabled).toBe(false);
  });
  it('where IT manages the installation, it names the administrator', async () => {
    await page({ profiles: [], notShipped: [P('0.11')], updateBy: 'administrator' }, {}, { personal: true });
    expect(screen.getByTestId('gateway-outdated').textContent).toBe('Garden needs a newer gateway. Ask your administrator to update the gateway.');
  });
});

describe('mandateRight', () => {
  it('a version the team enabled and the gateway ships is given, whatever else is enabled', () => {
    expect(mandateRight({ isPersonal: false, configLoaded: true, grantors: 'all', userId: 'u', profileName: 'Garden' })).toEqual({ can: true });
  });
});

describe('in a team the page asks the control plane, with the version of the mandate it is for', () => {
  it('takes its answer and hands on its refusal', async () => {
    const spy = json(200, { areas: { garden: { profileId: P('0.9').id, waits: { version: '0.10', text: 'waits' } } } });
    expect(await spClient.profileToGive(P('0.9').id, 'g_team')).toEqual({ id: P('0.9').id, waits: 'waits' });
    expect(String(spy.mock.calls[0][0])).toBe(`/api/mandate/versions?team=g_team&areas=garden&held=${encodeURIComponent(P('0.9').id)}`);
    json(200, { areas: { garden: { code: 'profile_not_enabled', message: 'Ask an admin.' } } });
    await expect(spClient.profileToGive('garden', 'g_team')).rejects.toThrow('Ask an admin.');
    for (const [status, body] of [[500, {}], [200, {}], [200, { areas: {} }]] as const) { json(status, body); await expect(spClient.profileToGive('garden', 'g_team')).rejects.toThrow('could not read'); }
  });
  it('Extend offers only what the team\'s version allows, and says that a newer one waits', async () => {
    team.current = { id: 'g', name: 'Sales Vienna', isPersonal: false };
    vi.spyOn(spClient, 'profileToGive').mockResolvedValue({ id: P('0.9').id, waits: 'Garden 0.10 is available. An admin of "Sales Vienna" has to enable it first.' });
    vi.spyOn(spClient, 'getProfile').mockImplementation(async (id) => ({ id, ttl: { default: 1, max: id === P('0.9').id ? 30 * 86400 : 365 * 86400 } }) as never);
    const item = { profile_id: P('0.9').id, authorization_id: 'a', frame: {}, attested_domains: [], path: 'a', remaining_seconds: 10 } as never;
    await act(async () => { render(<ExtendAuthModal item={item} onClose={() => {}} onSuccess={() => {}} onPickDuration={() => {}} />); });
    expect((await screen.findByTestId('newer-waits')).textContent).toContain('0.10 is available');
    expect(screen.queryByRole('button', { name: '1y' })).toBeNull();
    expect(screen.getByRole('button', { name: '30d' })).toBeTruthy();
  });
});

describe('Extend without device keys in a team', () => {
  const item = { profile_id: P('0.9').id, authorization_id: 'a', frame: {}, attested_domains: [], path: 'a', remaining_seconds: 10 } as never;
  const WHY = 'Your team uses Garden 0.10 now, and this mandate is on 0.9. Nothing was extended. Choose Edit on the mandate to move it to 0.10.';
  const open = async (v: object, more: object = {}) => {
    team.current = { id: 'g', name: 'Sales Vienna', isPersonal: false };
    vi.spyOn(spClient, 'profileToGive').mockResolvedValue(v as never);
    vi.spyOn(spClient, 'getProfile').mockImplementation(async (id) => ({ id, ttl: { default: 1, max: id === P('0.9').id ? 30 * 86400 : 365 * 86400 } }) as never);
    const edit = vi.fn();
    await act(async () => { render(<ExtendAuthModal item={item} onClose={() => {}} onSuccess={() => {}} onEdit={edit} {...more} />); });
    return edit;
  };
  it('a stricter version is used now: the reason at once, and Edit in place of Extend', async () => {
    const edit = await open({ id: P('0.10').id, editFirst: WHY });
    expect((await screen.findByRole('alert')).textContent).toBe(WHY);
    expect(screen.queryByRole('button', { name: 'Extend' })).toBeNull();
    screen.getByRole('button', { name: 'Edit' }).click();
    expect(edit).toHaveBeenCalledOnce();
  });
  it('otherwise Extend stays, with the longest duration of the mandate\'s OWN version', async () => {
    await open({ id: P('0.10').id });
    expect((screen.getByRole('button', { name: 'Extend' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: '1y' })).toBeNull();
  });
  it('with device keys an extension is a change that moves by itself: no Edit', async () => {
    await open({ id: P('0.10').id, editFirst: WHY }, { onPickDuration: () => {} });
    expect(screen.getByRole('button', { name: 'Extend' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('the version a mandate goes under (give again, edit, extend, the card)', () => {
  it('the newest shipped one; never an older one than the mandate has; never an unchecked list', async () => {
    json(200, { profiles: [P('0.9'), P('0.10')], notShipped: [P('0.11')] });
    expect((await spClient.profileToGive(P('0.9').id)).id).toBe(P('0.10').id);
    await expect(spClient.profileToGive(P('0.11').id)).rejects.toThrow('This mandate uses Garden 0.11, which needs a newer gateway. Update the gateway, then try again.');
    json(200, { profiles: [], notShipped: [P('0.11')] });
    await expect(spClient.profileToGive('garden')).rejects.toThrow(NO_COMMON);
    json(200, { profiles: [P('0.11')] });
    await expect(spClient.listProfiles()).rejects.toThrow('The gateway could not read its areas. Try again in a moment.');
  });

  it('Extend: the sentence in place of a duration that could not be signed', async () => {
    team.current = { id: 'g', name: 'Anna', isPersonal: true };
    json(200, { profiles: [P('0.10')], notShipped: [P('0.11')] });
    const item = { profile_id: P('0.11').id, authorization_id: 'a', frame: {}, attested_domains: [], path: 'a', remaining_seconds: 10 } as never;
    const picked = vi.fn();
    await act(async () => { render(<ExtendAuthModal item={item} onClose={() => {}} onSuccess={() => {}} onPickDuration={picked} />); });
    expect((await screen.findByRole('alert')).textContent).toBe('This mandate uses Garden 0.11, which needs a newer gateway. Update the gateway, then try again.');
    expect((screen.getByRole('button', { name: 'Extend' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
