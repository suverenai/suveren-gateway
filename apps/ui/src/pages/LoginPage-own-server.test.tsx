import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { setAsHost } from '@suveren/approval-card/lib/as-host';
import { AuthContext, type AuthContextValue } from '../contexts/AuthContext';
import { LoginPage } from './LoginPage';

// The top bar and the banners read localStorage and the network; the sign-in page's own words are what is under test.
vi.mock('../components/TopNav', () => ({ TopNav: () => <nav data-stub="top-nav" /> }));
vi.mock('../components/UpdateBanner', () => ({ UpdateBanner: () => null }));
vi.mock('../components/SimulationBanner', () => ({ SimulationBanner: () => null }));

const auth = (over: Partial<AuthContextValue> = {}): AuthContextValue => ({
  user: null, access: 'legacy', deviceKeysSwitch: false, passwordSet: false, pageSessionOpen: false, sessionEnd: null,
  refreshAccess: async () => ({ access: 'legacy', switchOn: false, passwordSet: false }), openPageSession: () => {}, adoptSessionUser: async () => true, clearSessionEnd: () => {},
  mode: 'personal', group: null, domain: '', groupId: null, activeTeam: null, activeMembership: null, pendingRequest: null,
  isLoading: false, error: '', login: async () => {}, logout: async () => {}, clearError: () => {}, handleSessionLocked: () => {},
  activeGroup: null, activeDomain: '', groups: [], setActiveContext: () => {}, refreshGroups: async () => {},
  ...over,
});
const html = (over?: Partial<AuthContextValue>): string =>
  renderToStaticMarkup(<MemoryRouter><AuthContext.Provider value={auth(over)}><LoginPage /></AuthContext.Provider></MemoryRouter>);
const text = (s: string): string => s.replace(/<br\/?>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

afterEach(() => setAsHost(undefined));

describe('the sign-in page (device keys off)', () => {
  it('on suveren.ai: exactly as before, before and after the texts learned its name', () => {
    // The link to create an account goes to the server this gateway uses (there is no default server).
    const before = html({ asUrl: 'https://www.suveren.ai' });
    setAsHost('https://www.suveren.ai');
    expect(html({ asHost: 'suveren.ai', asUrl: 'https://www.suveren.ai' })).toBe(before);
    expect(before).toContain('From your Suveren account.');
    expect(before).toContain('Create an account on Suveren,<br/>then come back to sign in.');
    expect(before.match(/href="https:\/\/www\.suveren\.ai\/get-started"/g)).toHaveLength(2);
    expect(before).toContain('Create Account');
    expect(before).not.toContain('administrator');
  });

  it('on a company\'s own server: its host, the administrator, no sign-up button and no link to suveren.ai', () => {
    setAsHost('https://as.example-company.com');
    const page = html({ asHost: 'as.example-company.com', asUrl: 'https://as.example-company.com' });
    const t = text(page);
    expect(t).toContain('From your account on as.example-company.com.');
    expect(t).toContain('New here? Ask your administrator for an account.');
    expect(t).toContain('1. Get an account from your administrator');
    expect(page).not.toContain('suveren.ai');
    expect(page).not.toContain('Create Account');
    expect(page).not.toContain('Create an account');
  });

  it('before the gateway said which server: no link to any server', () => {
    expect(html()).not.toMatch(/href="https?:/);
  });
});
