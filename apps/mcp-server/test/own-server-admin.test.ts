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
      expect(hosted).toContain('They should not sign in again: the gateway keeps refusing while the key is different.');
      setAsBaseUrl('https://as.example.com');
      expect(lockedNotice('run this', 'as-key-mismatch')).toContain('Their administrator, who runs the Authority Server, can check');
      expect(lockedNotice('run this', 'as-tls-mismatch')).not.toMatch(/operator/i);
    } finally { setAsBaseUrl('https://www.suveren.ai'); }
  });
});
