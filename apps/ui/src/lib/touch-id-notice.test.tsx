import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { isMacBrowser, touchIdNoticeOf, TOUCH_ID_HELPER_MISSING, BROKEN_HELPER_REASONS } from './touch-id-notice';
import { SetupScreen, type SetupScreenProps } from '../components/device/SetupScreens';
import type { SetupState } from './setup-driver';

vi.mock('../components/TopNav', () => ({ TopNav: () => <nav data-stub="top-nav" /> }));
vi.mock('../components/UpdateBanner', () => ({ UpdateBanner: () => null }));
vi.mock('../components/SimulationBanner', () => ({ SimulationBanner: () => null }));

// Walkthrough 0.48: a Mac whose Touch ID program was missing set up without Touch ID, silently, and could not give mandates.
describe('the notice for a missing or damaged Touch ID program', () => {
  it('the text', () => {
    expect(TOUCH_ID_HELPER_MISSING).toBe('Touch ID is not available: the Suveren Touch ID program is missing or damaged. Reinstall the Suveren Gateway to use it.');
  });
  it('shown on a Mac for helper_not_installed, helper_modified, helper_failed', () => {
    expect([...BROKEN_HELPER_REASONS].sort()).toEqual(['helper_failed', 'helper_modified', 'helper_not_installed']);
    for (const reason of BROKEN_HELPER_REASONS) expect(touchIdNoticeOf({ available: false, reason }, true)).toBe(TOUCH_ID_HELPER_MISSING);
  });
  it('not shown where reinstalling would not help, when Touch ID works, off a Mac, or with no answer', () => {
    for (const reason of ['unsupported_arch', 'unsupported_platform', 'no_secure_hardware', 'caller_refused', undefined]) {
      expect(touchIdNoticeOf({ available: false, reason }, true)).toBeNull();
    }
    expect(touchIdNoticeOf({ available: true }, true)).toBeNull();
    expect(touchIdNoticeOf({ available: false, reason: 'helper_not_installed' }, false)).toBeNull();
    expect(touchIdNoticeOf(null, true)).toBeNull();
  });
  it('a Mac browser is told apart from Windows and Linux', () => {
    expect(isMacBrowser({ platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' })).toBe(true);
    expect(isMacBrowser({ platform: '', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' })).toBe(true);
    expect(isMacBrowser({ platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' })).toBe(false);
    expect(isMacBrowser({ platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' })).toBe(false);
    expect(isMacBrowser({})).toBe(false);
  });
});

describe('the set-up screens show the notice (not on the master code screen)', () => {
  const noop = () => {};
  const render = (state: SetupState, helperNotice?: string | null) => renderToStaticMarkup(
    <SetupScreen {...({ state, code: '1234-5678', onBegin: noop, onConnect: noop, onCancel: noop, onKept: noop, onFinish: noop, onRetrySignIn: noop, onDone: noop, helperNotice } satisfies SetupScreenProps)} />,
  );
  it('start, Connect and the done screen', () => {
    for (const st of [
      { step: 'start', busy: false },
      { step: 'connect', busy: false, setupId: 's' },
      { step: 'connected', account: { name: 'A', email: 'a@example.com' }, signedIn: true, busy: false },
    ] as SetupState[]) {
      expect(render(st, TOUCH_ID_HELPER_MISSING)).toContain(TOUCH_ID_HELPER_MISSING);
      expect(render(st, null)).not.toContain(TOUCH_ID_HELPER_MISSING);
    }
  });
});
