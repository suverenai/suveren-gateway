/**
 * No default Authority Server (decided 2026-12-11): a gateway with none set starts, and every tool tells the AI that no
 * Authority Server is set — never a lock, never a server's name, never the page's address. The ticket line cannot be
 * made without a server, and a host the notice does not know is named with neutral words.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { lockedNotice, asHostOf, NEUTRAL_AS_NAME } from '../src/lib/locked-notice';
import { lockedNoticeNow, setAsConfigured } from '../src/lib/locked-notice-now';
import { setAsBaseUrl, addedLineText } from '../src/lib/receipt-footer';

afterEach(() => {
  setAsConfigured(true);
  setAsBaseUrl('https://www.suveren.ai'); // vitest.setup.ts's value
});

describe('no Authority Server set', () => {
  it('every tool gets the not-configured notice, whatever the lock reason', async () => {
    setAsConfigured(false);
    for (const reason of ['restart', 'expired', 'locked', 'reconnecting'] as const) {
      const text = await lockedNoticeNow('list authorizations', reason, 'https://as-not-configured.invalid', async () => {});
      expect(text).toBe(lockedNotice('list authorizations', 'as-not-configured'));
    }
  });

  it('says what is missing and what the person does, with no address and no server name', () => {
    const text = lockedNotice('use x', 'as-not-configured');
    expect(text).toContain('no Authority Server set');
    expect(text).toContain('Nothing ran');
    expect(text).toContain('TELL THE USER');
    expect(text).not.toMatch(/suveren\.ai|localhost|https?:\/\/|\b3400\b|invalid/);
  });

  it('a configured gateway keeps its notices', async () => {
    const text = await lockedNoticeNow('x', 'as-key-mismatch', 'https://as.example.com', async () => {});
    expect(text).not.toContain('no Authority Server set');
  });

  it('the ticket line refuses without a server; never a link to one nobody set', () => {
    setAsBaseUrl(undefined);
    expect(() => addedLineText('T1', 'Sent')).toThrow(/No Authority Server is set/);
    setAsBaseUrl('https://as.example.com/');
    expect(addedLineText('T1', 'Sent')).toContain('Ticket: https://as.example.com/t/T1');
  });
});

describe('asHostOf without an address', () => {
  it('neutral words, never suveren.ai', () => {
    expect(asHostOf(undefined)).toBe(NEUTRAL_AS_NAME);
    expect(asHostOf('not a url')).toBe(NEUTRAL_AS_NAME);
    expect(asHostOf('https://www.suveren.ai')).toBe('suveren.ai'); // chosen explicitly: named
    expect(asHostOf('https://as.example.com')).toBe('as.example.com');
  });

  it('a sentence that starts with the neutral words starts with a capital', () => {
    expect(lockedNotice(undefined, 'device-refused', { SUVEREN_DEVICE_KEYS: 'on' }, true, {})).toMatch(/^The Authority Server no longer accepts/);
  });
});
