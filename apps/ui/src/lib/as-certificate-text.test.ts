import { describe, it, expect, afterEach } from 'vitest';
import { setAsHost } from '@suveren/approval-card/lib/as-host';
import { textForCode } from './device-texts';

afterEach(() => setAsHost(undefined));

describe('Connect, when the Authority Server certificate is not trusted', () => {
  it('names the certificate and both fixes, and the server the gateway reports', () => {
    setAsHost('https://as.example-company.com');
    const t = textForCode('as_certificate', { screen: 'connect' });
    expect(t).toBe('Cannot reach as.example-company.com: this computer does not trust its certificate. Add your company certificate with suveren-gateway config set ca-file, or ask your IT to set CaFile in the gateway policy. Then try again.');
    expect(t).not.toContain('internet connection');
  });
  it('names no server before the gateway reports one', () => {
    setAsHost(null);
    expect(textForCode('as_certificate')).toContain('Cannot reach your Authority Server:');
  });
});
