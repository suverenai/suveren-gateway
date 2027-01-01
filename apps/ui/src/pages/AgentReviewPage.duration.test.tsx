// @vitest-environment jsdom
/**
 * The give page's Duration (owner's live gateway 0.58.0, 2026-12-29): a Setup mandate (delegation@0.6, ttl.max 30 days) was
 * given with "365 days" typed by hand and was signed for 30 days without a word — the custom field cut every value to the
 * profile's maximum. The page must never offer more than the maximum, say the longest, refuse a longer typed value with the
 * reason (and not sign it), show a cut of a prefilled value (copied mandate, template, AI), and sign exactly what it shows.
 * Generic: driven by the profile's `ttl.max` only.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DAY = 86400;
const PROFILE_ID = 'github.com/humanagencyprotocol/hap-profiles/example@0.3';
const PROFILE = {
  id: PROFILE_ID, name: 'Example', version: '0.3',
  commitment_modes: ['review', 'automatic'],
  boundsSchema: { keyOrder: ['profile'], fields: { profile: { type: 'string', required: true } } },
  scopeSchema: { keyOrder: [], fields: {} },
  ttl: { default: DAY, max: 30 * DAY },
};

const signMandate = vi.fn(async (_req: { ttlSeconds: number }) => ({ authorizationId: 'auth-1' }));

vi.mock('../lib/sp-client', () => ({
  spClient: {
    getIdentityDisclosure: async () => ({ always: false }),
    getProfile: async () => PROFILE,
    getEnrichedAuthorizations: async () => [],
    getTeamProfileConfig: async () => null,
    getGroupById: async () => null,
    listUsers: async () => [],
    signMandate: (req: { ttlSeconds: number }) => signMandate(req),
  },
  effectiveGrantors: () => 'all',
  MandateSignError: class extends Error {},
}));
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u1', did: 'did:key:u1', name: 'Owner' }, activeMembership: null, activeTeam: null }),
}));
vi.mock('../lib/use-device-chain', () => ({ useDeviceChain: () => false }));
vi.mock('../lib/use-check-modes', () => ({ useCheckModes: () => null }));
vi.mock('../lib/use-sp-url', () => ({ useSpUrl: () => '', teamSettingsHref: () => '', ENABLE_IN_TEAM_SETTINGS: '' }));
vi.mock('../hooks/useSimulationMode', () => ({ useSimulationMode: () => ({ enabled: false, loading: false }) }));
vi.mock('@suveren/approval-card/lib/source-manifests', () => ({ useSourceManifests: () => [] }));
vi.mock('../components/StepIndicator', async (orig) => ({ ...(await orig<typeof import('../components/StepIndicator')>()), StepIndicator: () => null }));

const { AgentReviewPage } = await import('./AgentReviewPage');

function open(gate: Record<string, unknown> = {}) {
  sessionStorage.setItem('agentAuth', JSON.stringify({ profileId: PROFILE_ID, groupId: 'g-personal', domain: 'owner', isPersonal: true }));
  sessionStorage.setItem('agentGate', JSON.stringify({ bounds: { profile: PROFILE_ID }, context: {}, gateContent: { intent: 'Do the example work.' }, ttlConfig: PROFILE.ttl, ...gate }));
  render(<MemoryRouter><AgentReviewPage /></MemoryRouter>);
}

/**
 * The custom field once the page is open. Until the profile is loaded the whole form is in the document but not displayed
 * (LoadGate): a placeholder query finds the field there, a role query finds no button. So wait for the gate, not the field.
 */
async function customField(): Promise<HTMLInputElement> {
  await waitFor(() => expect(document.querySelector('[data-gate]')?.getAttribute('data-gate')).toBe('open'));
  return screen.getByPlaceholderText('Custom') as HTMLInputElement;
}

async function typeCustom(value: string, unit: 'hours' | 'days') {
  const input = await customField();
  // The unit is two buttons (owner decision 2026-12-30: no <select> a key press can change).
  fireEvent.click(screen.getByTestId(`duration-unit-${unit}`));
  fireEvent.change(input, { target: { value } });
}

const signButton = () => screen.getAllByRole('button').find(b => /sign|commit|give/i.test(b.textContent ?? '') && !/hour|day|year/.test(b.textContent ?? '')) as HTMLButtonElement;

beforeEach(() => { sessionStorage.clear(); signMandate.mockClear(); });
afterEach(() => cleanup());

describe('give page: duration never cut silently', () => {
  it('offers nothing above the maximum and says the longest possible', async () => {
    open();
    await customField();
    expect(screen.queryByRole('button', { name: '1 year' })).toBeNull();
    expect(screen.getByRole('button', { name: '30 days' })).toBeTruthy();
    expect(screen.getByTestId('duration-longest').textContent).toContain('30 days');
  });

  it('refuses 365 days typed by hand, with the reason, and does not sign it', async () => {
    open();
    await typeCustom('365', 'days');
    const refusal = await screen.findByTestId('duration-too-long');
    expect(refusal.textContent).toContain('365 days');
    expect(refusal.textContent).toContain('30 days');
    // The page does not claim a duration it will not sign.
    expect(screen.queryByTestId('give-end')).toBeNull();
    const sign = signButton();
    expect(sign.disabled).toBe(true);
    fireEvent.click(sign);
    expect(signMandate).not.toHaveBeenCalled();
  });

  it('the custom field is a text field for digits (a number field steps with the arrow keys); a letter typed changes nothing', async () => {
    // Owner walkthrough 2026-12-30: in a type="number" field the down arrow, pressed to scroll, turned 400 days into 372.
    open();
    const input = await customField();
    expect(input.type).toBe('text');
    expect(input.inputMode).toBe('numeric');
    expect(input.maxLength).toBe(6);
    await typeCustom('12', 'days');
    fireEvent.change(input, { target: { value: '12d' } });
    expect(input.value).toBe('12');
    expect((await screen.findByTestId('give-end')).textContent).toMatch(/^12 days \(until /);
  });

  it('the unit is two buttons, not a select', async () => {
    open();
    await customField();
    expect(document.querySelector('[data-testid="duration-field"] select')).toBeNull();
    expect(screen.getByTestId('duration-unit-hours').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByTestId('duration-unit-days'));
    expect(screen.getByTestId('duration-unit-days').getAttribute('aria-pressed')).toBe('true');
  });

  it('signs exactly the duration it shows', async () => {
    open();
    await typeCustom('20', 'days');
    expect((await screen.findByTestId('give-end')).textContent).toMatch(/^20 days \(until /);
    fireEvent.click(signButton());
    await waitFor(() => expect(signMandate).toHaveBeenCalledTimes(1));
    expect(signMandate.mock.calls[0][0].ttlSeconds).toBe(20 * DAY);
  });

  it('an emptied custom field is "not chosen": no stale duration is shown or signed', async () => {
    open();
    await typeCustom('20', 'days');
    expect((await screen.findByTestId('give-end')).textContent).toMatch(/^20 days/);
    await typeCustom('', 'days');
    expect(screen.queryByTestId('give-end')).toBeNull();
    expect(screen.queryByTestId('duration-too-long')).toBeNull();
    expect(signButton().disabled).toBe(true);
  });

  it('shows the cut of a prefilled duration above the maximum before signing', async () => {
    open({ templateTtl: 365 * DAY, templateMode: 'review' });
    await customField();
    const cut = await screen.findByTestId('duration-cut');
    expect(cut.textContent).toContain('365 days');
    expect(cut.textContent).toContain('30 days');
    expect(screen.getByTestId('give-end').textContent).toMatch(/^30 days \(until /);
    fireEvent.click(signButton());
    await waitFor(() => expect(signMandate).toHaveBeenCalledTimes(1));
    expect(signMandate.mock.calls[0][0].ttlSeconds).toBe(30 * DAY);
  });

  it('offers the maximum itself when it is not one of the usual buttons (generic, from ttl.max)', async () => {
    PROFILE.ttl = { default: DAY, max: 2 * DAY };
    try {
      open({ ttlConfig: { default: DAY, max: 2 * DAY } });
      expect(await screen.findByRole('button', { name: '2 days' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: '7 days' })).toBeNull();
    } finally {
      PROFILE.ttl = { default: DAY, max: 30 * DAY };
    }
  });
});

describe('item 77: Give again on the give page', () => {
  it('starts from the old title, says which carried limits were cut and why', async () => {
    open({ bounds: { profile: PROFILE_ID, read_max_age_days: 366 }, templateTitle: 'Board numbers (weekly)', templateMode: 'review', boundsCut: [{ field: 'read_max_age_days', from: 400, to: 366, why: 'maximum' }] });
    const title = await screen.findByDisplayValue('Board numbers (weekly)');
    expect(title).toBeTruthy();
    const cut = await screen.findByTestId('bounds-cut');
    expect(cut.textContent).toContain('400');
    expect(cut.textContent).toContain('at most 366');
    // the profile's auto title arrives later and does not replace it
    await waitFor(() => expect((screen.getByDisplayValue('Board numbers (weekly)') as HTMLInputElement).value).toBe('Board numbers (weekly)'));
  });
});
