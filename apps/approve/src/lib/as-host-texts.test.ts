import { describe, it, expect, vi, afterEach } from 'vitest';

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

describe('the server named in the phone app texts', () => {
  it('is suveren.ai by default (production)', async () => {
    const { errorText, P } = await import('../texts');
    expect(errorText('as_unreachable')).toBe('Cannot reach suveren.ai. Check your internet connection and try again.');
    expect(P.setupChecking).toContain('suveren.ai');
  });

  it('is the host of the Authority Server this build was made for', async () => {
    vi.stubEnv('VITE_AS_URL', 'https://as.example-company.com');
    await import('./config'); // the app's start: it learns its server here
    const { errorText, blockedText, P, BLOCKED_REASONS } = await import('../texts');
    expect(errorText('as_unreachable')).toBe('Cannot reach as.example-company.com. Check your internet connection and try again.');
    expect(P.setupChecking).toBe('Checking as.example-company.com...');
    expect(P.giveRefusedAs).toContain('as.example-company.com');
    for (const r of BLOCKED_REASONS) expect(blockedText(r)).not.toContain('suveren.ai');
    expect(errorText('mailbox_refused')).not.toContain('suveren.ai'); // a shared sentence, from the approval-card package
  });

  it('www.suveren.ai is the hosted server: nothing is rewritten', async () => {
    vi.stubEnv('VITE_AS_URL', 'https://www.suveren.ai');
    await import('./config');
    const { errorText } = await import('../texts');
    expect(errorText('as_unreachable')).toBe('Cannot reach suveren.ai. Check your internet connection and try again.');
  });

  it('keeps the port of a local Authority Server', async () => {
    vi.stubEnv('VITE_AS_URL', 'http://localhost:4100');
    await import('./config');
    const { errorText } = await import('../texts');
    expect(errorText('as_unreachable')).toContain('localhost:4100');
  });

  it('on suveren.ai every text stays exactly as written: "support" too', async () => {
    vi.stubEnv('VITE_AS_URL', 'https://www.suveren.ai');
    await import('./config');
    const { errorText, P, ERROR_CODES } = await import('../texts');
    expect(errorText('signin_refused')).toBe('suveren.ai did not let this phone in. Try again; if it repeats, tell support.');
    expect(errorText('account_suspended')).toBe('This account is suspended. Contact support.');
    expect(errorText('push_endpoint_not_allowed')).toBe('suveren.ai did not accept this phone\'s notification service. Nothing changed. Tell support.');
    expect(P.noticeRotated('Ann')).toBe('Ann replaced your master code. The old code no longer works. If this was not you, contact support.');
    expect(ERROR_CODES.map(c => errorText(c)).join(' ')).not.toContain('administrator');
  });

  it('on a company\'s own server no text sends the person to support: they contact their administrator', async () => {
    vi.stubEnv('VITE_AS_URL', 'https://as.example-company.com');
    await import('./config');
    const { errorText, P, ERROR_CODES, BLOCKED_REASONS, blockedText } = await import('../texts');
    const all = [...ERROR_CODES.map(c => errorText(c)), ...BLOCKED_REASONS.map(r => blockedText(r)), P.noticeRotated('Ann')];
    expect(all.filter(t => /\b(tell|contact) support\b/i.test(t))).toEqual([]);
    expect(errorText('signin_refused')).toBe('as.example-company.com did not let this phone in. Try again; if it repeats, contact your administrator.');
    expect(errorText('account_suspended')).toBe('This account is suspended. Contact your administrator.');
    expect(errorText('push_endpoint_not_allowed')).toBe('as.example-company.com did not accept this phone\'s notification service. Nothing changed. Contact your administrator.');
    expect(errorText('fork')).toBe('Your list of devices does not match what as.example-company.com holds. Nothing was decided. Contact your administrator.');
    expect(P.noticeRotated('Ann')).toBe('Ann replaced your master code. The old code no longer works. If this was not you, contact your administrator.');
  });

  it('a code from another server: on suveren.ai as before; on an own server it names this app\'s server', async () => {
    vi.stubEnv('VITE_AS_URL', 'https://www.suveren.ai');
    await import('./config');
    expect((await import('../texts')).errorText('qr_other_server')).toBe('This code is for another suveren.ai than this app uses. Nothing changed.');
    vi.resetModules();
    vi.stubEnv('VITE_AS_URL', 'https://as.example-company.com');
    await import('./config');
    expect((await import('../texts')).errorText('qr_other_server')).toBe('This code is for another server, not as.example-company.com. Nothing changed.');
  });
});
