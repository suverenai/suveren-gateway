import { describe, it, expect, vi } from 'vitest';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { isHostedAs } from '@suveren/approval-card/lib/as-host';
import { T } from '../lib/device-texts';
import { TestServerNote } from './device/TestServerNote';
import { TestServerCardNote } from './AuthorityServerCard';
import { SetupScreen, type SetupScreenProps } from './device/SetupScreens';
import type { SetupState } from '../lib/setup-driver';

vi.mock('./TopNav', () => ({ TopNav: () => <nav data-stub="top-nav" /> }));
vi.mock('./UpdateBanner', () => ({ UpdateBanner: () => null }));
vi.mock('./SimulationBanner', () => ({ SimulationBanner: () => null }));

const text = (el: ReactElement): string =>
  renderToStaticMarkup(<MemoryRouter>{el}</MemoryRouter>).replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ');

const B1 = "This gateway uses Suveren's test server. It is for trying Suveren out, not for real work. For real work, your company runs its own server.";
const B2 = "This is Suveren's test server. It is for testing only. Your IT can set your company's own server instead.";

const HOSTED = ['https://www.suveren.ai', 'https://www.suveren.ai/', 'https://suveren.ai', 'https://WWW.Suveren.ai/dashboard'];
const OTHER = ['https://as.example-company.com', 'http://localhost:4100', 'http://www.suveren.ai', 'https://www.suveren.ai:8443',
  'https://staging.suveren.ai', 'https://suveren.ai.example.com', '', 'not a url'];

describe("the test-server note (approved 2026-12-10)", () => {
  it('has the approved words', () => {
    expect(T.testServerNote).toBe(B1);
    expect(T.testServerCardNote).toBe(B2);
  });

  it('isHostedAs: only the hosted server, compared by origin', () => {
    for (const u of HOSTED) expect(isHostedAs(u), u).toBe(true);
    for (const u of OTHER) expect(isHostedAs(u), u).toBe(false);
    expect(isHostedAs(undefined)).toBe(false);
    expect(isHostedAs(null)).toBe(false);
  });

  it('first screen and Connect screen: shown for the default Authority Server', () => {
    for (const u of HOSTED) expect(text(<TestServerNote asUrl={u} />)).toContain(B1);
  });

  it('first screen and Connect screen: nothing for any other Authority Server, or before the address is known', () => {
    for (const u of OTHER) expect(renderToStaticMarkup(<TestServerNote asUrl={u} />)).toBe('');
    expect(renderToStaticMarkup(<TestServerNote asUrl={undefined} />)).toBe('');
  });

  it('Settings card: shown for the default Authority Server, nothing for another', () => {
    expect(text(<TestServerCardNote asUrl="https://www.suveren.ai" />)).toContain(B2);
    for (const u of OTHER) expect(renderToStaticMarkup(<TestServerCardNote asUrl={u} />)).toBe('');
  });

  describe('the Connect screen of the set-up', () => {
    const noop = () => {};
    const props = (asUrl?: string): SetupScreenProps => ({
      state: { step: 'connect', busy: false } as SetupState, code: null, asUrl,
      onBegin: noop, onConnect: noop, onCancel: noop, onKept: noop, onFinish: noop, onRetrySignIn: noop, onDone: noop,
    });
    it('shows the note with the default Authority Server', () => {
      const t = text(<SetupScreen {...props('https://www.suveren.ai')} />);
      expect(t).toContain(T.connectHow);
      expect(t).toContain(B1);
    });
    it('does not with a company server', () => {
      const t = text(<SetupScreen {...props('https://as.example-company.com')} />);
      expect(t).toContain(T.connectHow);
      expect(t).not.toContain('test server');
    });
  });
});
