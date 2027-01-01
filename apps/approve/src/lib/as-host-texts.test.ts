import { describe, it, expect, vi, afterEach } from 'vitest';

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

describe('the server named in the phone app texts', () => {
  it('a build that names no server refuses to start: there is no default', async () => {
    vi.stubEnv('VITE_AS_URL', '');
    await expect(import('./config')).rejects.toThrow(/VITE_AS_URL is not set/);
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

  it('on suveren.ai a text ends by who reads: no one known yet, alone, the admin, a member with and without a name', async () => {
    vi.stubEnv('VITE_AS_URL', 'https://www.suveren.ai');
    await import('./config');
    const { errorText, P, ERROR_CODES, BLOCKED_REASONS, blockedText } = await import('../texts');
    const { setReader } = await import('@suveren/approval-card/lib/tell-admin');
    expect(errorText('signin_refused')).toBe('suveren.ai did not let this phone in. You can try again. In a company, tell your administrator.');
    expect(errorText('account_suspended')).toBe('This account is suspended. Nothing was changed.');
    expect(errorText('push_endpoint_not_allowed')).toBe('suveren.ai could not turn on notifications for this phone. Open the app now and then to see what waits for you.');
    expect(P.noticeRotated('Ann')).toBe('Ann replaced your master code. The old code no longer works. If you did not do this, someone else has the new code. Then do not approve anything until you know who replaced it. In a company, tell your administrator.');
    setReader({ kind: 'personal' });
    expect(errorText('signin_refused')).toBe('suveren.ai did not let this phone in. You can try again.');
    expect(errorText('fork')).toBe('Your list of devices does not match what suveren.ai holds. Nothing was decided.');
    expect(blockedText('content_mismatch')).toBe('What this phone reads in this request is not what suveren.ai says your AI asked. Do not approve it.');
    setReader({ kind: 'admin' });
    expect(errorText('as_unverified')).toBe('The server that answered is not the suveren.ai this app expects. Nothing was sent. Do not go on.');
    setReader({ kind: 'member' });
    expect(errorText('chain_fork')).toBe('The list of your devices from the server does not match what this phone remembers. This phone did not accept the list. Do not approve anything on this phone. Tell your team admin.');
    setReader({ kind: 'member', adminName: 'Berta Huber' });
    expect(blockedText('context_mismatch')).toBe('The details suveren.ai holds for this request do not match what your AI asked. Do not approve it. Tell Berta Huber, your team admin.');
    expect(errorText('aud_mismatch')).toBe('The server that answered is not the suveren.ai this app expects. Nothing was sent. Do not go on. Tell Berta Huber, your team admin.');
    for (const reader of [{ kind: 'unknown' }, { kind: 'personal' }, { kind: 'admin' }, { kind: 'member', adminName: 'Berta Huber' }] as const) {
      setReader(reader);
      const all = [...ERROR_CODES.map(c => errorText(c)), ...BLOCKED_REASONS.map(r => blockedText(r)), P.noticeRotated('Ann')];
      expect(all.filter(t => /support|\{\{/i.test(t))).toEqual([]);
    }
    setReader({ kind: 'unknown' });
  });

  it('on a company\'s own server every ending is "Contact your administrator." whoever reads', async () => {
    vi.stubEnv('VITE_AS_URL', 'https://as.example-company.com');
    await import('./config');
    const { errorText, P, BLOCKED_REASONS, blockedText } = await import('../texts');
    const { setReader } = await import('@suveren/approval-card/lib/tell-admin');
    for (const reader of [{ kind: 'unknown' }, { kind: 'personal' }, { kind: 'admin' }, { kind: 'member', adminName: 'Berta Huber' }] as const) {
      setReader(reader);
      expect(errorText('signin_refused')).toBe('as.example-company.com did not let this phone in. You can try again. Contact your administrator.');
      expect(errorText('account_suspended')).toBe('This account is suspended. Nothing was changed. Contact your administrator.');
      expect(errorText('fork')).toBe('Your list of devices does not match what as.example-company.com holds. Nothing was decided. Contact your administrator.');
      expect(blockedText('content_mismatch')).toBe('What this phone reads in this request is not what as.example-company.com says your AI asked. Do not approve it. Contact your administrator.');
      expect(P.noticeRotated('Ann')).toBe('Ann replaced your master code. The old code no longer works. If you did not do this, someone else has the new code. Then do not approve anything until you know who replaced it. Contact your administrator.');
      expect(BLOCKED_REASONS.map(r => blockedText(r)).join(' ')).not.toMatch(/team admin/);
    }
    setReader({ kind: 'unknown' });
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
