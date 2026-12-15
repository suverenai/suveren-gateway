import { describe, it, expect, afterEach } from 'vitest';
import { setAsHost } from '@suveren/approval-card/lib/as-host';
import { textForCode } from './device-texts';

afterEach(() => setAsHost(undefined));

describe('Connect, when the Authority Server certificate is not trusted', () => {
  it('names the certificate and both fixes, and the server the gateway reports', () => {
    setAsHost('https://as.example-company.com');
    const t = textForCode('as_certificate', { screen: 'connect' });
    expect(t).toBe('Cannot reach as.example-company.com: this computer does not trust its certificate. Ask your IT to add the company certificate to the gateway, then try again.');
    expect(t).not.toContain('internet connection');
  });
  it('reads the same on the sign-in and unlock pages', () => {
    setAsHost('https://as.example-company.com');
    for (const screen of ['signin', 'unlock', 'connect'] as const) {
      expect(textForCode('as_certificate', { screen })).toBe('Cannot reach as.example-company.com: this computer does not trust its certificate. Ask your IT to add the company certificate to the gateway, then try again.');
    }
    expect(textForCode('as_unreachable', { screen: 'signin' })).toContain('Check your internet connection');
  });
  it('names no server before the gateway reports one', () => {
    setAsHost(null);
    expect(textForCode('as_certificate')).toContain('Cannot reach your Authority Server:');
  });
});
