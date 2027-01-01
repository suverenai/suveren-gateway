import { describe, it, expect } from 'vitest';
import { isOwnServer, onOwnServer } from '../src/lib/own-server-admin';
import { lockedNotice } from '../src/lib/locked-notice';
import { setAsBaseUrl } from '../src/lib/receipt-footer';

describe('the administrator is named only on a company\'s own server (no support, 2027-01-01)', () => {
  it('suveren.ai and an unknown server: no sentence; an own server: the sentence', () => {
    expect(isOwnServer('https://www.suveren.ai')).toBe(false);
    expect(isOwnServer('https://suveren.ai/x')).toBe(false);
    expect(isOwnServer(undefined)).toBe(false);
    expect(isOwnServer('https://as.example.com')).toBe(true);
    expect(onOwnServer('X.', 'https://as.example.com')).toBe(' X.');
    expect(onOwnServer('X.', 'https://suveren.ai')).toBe('');
  });
  it('the key-mismatch notice: no operator, the administrator only on an own server', () => {
    setAsBaseUrl('https://www.suveren.ai');
    try {
      const hosted = lockedNotice('run this', 'as-key-mismatch');
      expect(hosted).not.toMatch(/operator|administrator|support/i);
      expect(hosted).toContain('something else is answering at that address');
      expect(hosted).toContain('They should not sign in again. Nothing was signed in, and no credentials were sent.');
      setAsBaseUrl('https://as.example.com');
      const own = lockedNotice('run this', 'as-key-mismatch');
      expect(own).toContain('Their administrator, who runs the Authority Server, confirms whether the key changed on purpose. Only then is the old pairing cleared on this computer, and they sign in again.');
      expect(own).not.toContain('They should not sign in again.');
      expect(lockedNotice('run this', 'as-tls-mismatch')).not.toMatch(/operator/i);
    } finally { setAsBaseUrl('https://www.suveren.ai'); }
  });
});
