// @vitest-environment jsdom
/**
 * The start page's Setup code field (approved 2026-12-30): a page that came WITHOUT a code or an opener in its address
 * shows the field with where a person without a terminal gets a page that has one (the Start menu only where the GATEWAY
 * runs on Windows; elsewhere only who set it up, until the 1.1 .pkg); a page opened WITH a single-use opener
 * (`suveren-gateway open`, the Windows Start-menu shortcut, the start notification) shows no field at all; a wrong code
 * says so and points the same way, not to a terminal command. The real StartPage over a stand-in gateway client.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AuthContext, type AuthContextValue } from '../../contexts/AuthContext';

vi.hoisted(() => {
  const m = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, String(v)); }, removeItem: (k: string) => { m.delete(k); }, clear: () => m.clear(), key: (i: number) => [...m.keys()][i] ?? null, get length() { return m.size; } } });
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const addr = vi.hoisted(() => ({ claim: '', opener: null as string | null }));
vi.mock('../../lib/start-claim', () => ({
  carriedClaim: () => addr.claim,
  hasOpener: () => addr.opener !== null,
  takeOpener: () => { const o = addr.opener; addr.opener = null; return o; },
}));
vi.mock('../TopNav', () => ({ TopNav: () => <nav /> }));
vi.mock('../UpdateBanner', () => ({ UpdateBanner: () => null }));
vi.mock('../SimulationBanner', () => ({ SimulationBanner: () => null }));
vi.mock('../../lib/use-sp-url', () => ({ useSpUrl: () => null }));
const client = vi.hoisted(() => ({ startStatus: vi.fn(), startOpen: vi.fn(), startConnect: vi.fn(), startConnectStatus: vi.fn() }));
vi.mock('../../lib/device-client', () => ({ deviceClient: client }));

import { StartPage } from './StartScreens';

const WINDOWS = "Open Suveren again from your Start menu or your apps. If you can't find it, ask whoever set up Suveren on this computer.";
const OTHER = 'Ask whoever set up Suveren on this computer.';
const status = (platform?: string) => client.startStatus.mockResolvedValue(ok({ available: true, resume: false, ...(platform ? { platform } : {}) }));
const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });
const fail = (code: string) => ({ ok: false as const, status: 403, code, extra: {} });
const auth = { openPageSession: () => {}, refreshAccess: async () => ({}) } as unknown as AuthContextValue;
const show = () => render(<MemoryRouter initialEntries={['/start']}><AuthContext.Provider value={auth}><StartPage /></AuthContext.Provider></MemoryRouter>);

beforeEach(() => {
  addr.claim = ''; addr.opener = null;
  for (const f of Object.values(client)) f.mockReset();
});
afterEach(cleanup);

describe('the start page: the Setup code field', () => {
  it('Windows gateway, no code and no opener in the address: the field, with the Start-menu sentence under it', async () => {
    status('win32');
    const { container } = show();
    const field = await screen.findByLabelText('Setup code');
    await waitFor(() => expect(container.querySelector('#start-setup-code-hint')?.textContent).toBe(WINDOWS));
    const hint = container.querySelector('#start-setup-code-hint')!;
    expect(field.getAttribute('aria-describedby')).toBe('start-setup-code-hint');
    expect(field.parentElement?.contains(hint)).toBe(true);
    expect(container.textContent).not.toContain('suveren-gateway');
  });

  for (const platform of ['darwin', 'linux']) {
    it(`${platform} gateway: the field, with only "Ask whoever set up Suveren on this computer." (no Start menu, no apps)`, async () => {
      status(platform);
      const { container } = show();
      await screen.findByLabelText('Setup code');
      await waitFor(() => expect(container.querySelector('#start-setup-code-hint')?.textContent).toBe(OTHER));
      expect(container.textContent).not.toContain('Start menu');
      expect(container.textContent).not.toContain('suveren-gateway');
    });
  }

  it('the gateway named no computer: no sentence (never one guessed from the browser)', async () => {
    status(undefined);
    const { container } = show();
    await screen.findByLabelText('Setup code');
    await waitFor(() => expect(client.startStatus).toHaveBeenCalled());
    expect(container.querySelector('#start-setup-code-hint')).toBeNull();
  });

  it('opened with a single-use opener: no field and no sentence; the opener is used at once', async () => {
    status('win32');
    addr.opener = 'opener-token-1234567890';
    client.startOpen.mockResolvedValue(ok({ startToken: 'tok', resumed: false }));
    const { container } = show();
    await waitFor(() => expect(client.startOpen).toHaveBeenCalledWith(undefined, 'opener-token-1234567890'));
    await screen.findByRole('button', { name: 'Connect' });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Connect' }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByLabelText('Setup code')).toBeNull();
    expect(container.textContent).not.toContain(WINDOWS);
    expect(container.textContent).not.toContain(OTHER);
  });

  for (const [platform, sentence] of [['win32', WINDOWS], ['darwin', OTHER], ['linux', OTHER]] as const) {
    it(`${platform} gateway, a wrong code: "The code does not match." and that computer's sentence, once, never a terminal command`, async () => {
      status(platform);
      client.startOpen.mockResolvedValue(fail('claim_wrong'));
      const { container } = show();
      await waitFor(() => expect(container.querySelector('#start-setup-code-hint')).not.toBeNull());
      fireEvent.change(screen.getByLabelText('Setup code'), { target: { value: 'WRONG-1' } });
      fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
      await screen.findByText(`The code does not match. ${sentence}`);
      expect(client.startOpen).toHaveBeenCalledWith('WRONG-1');
      expect(container.textContent!.split(sentence)).toHaveLength(2);
      expect(container.textContent).not.toContain('suveren-gateway');
      expect(screen.getByLabelText('Setup code').getAttribute('aria-describedby')).toBeNull();
    });
  }

  it('an opener that no longer works: the field comes back, with the sentence', async () => {
    status('win32');
    addr.opener = 'opener-token-1234567890';
    client.startOpen.mockResolvedValue(fail('opener_invalid'));
    const { container } = show();
    await screen.findByLabelText('Setup code');
    expect(container.querySelector('#start-setup-code-hint')?.textContent).toBe(WINDOWS);
  });
});
