/**
 * The server's name in the texts. There is no default server: with no address known the texts say "your Authority
 * Server" (approved, 2026-12-11), fitted to the words around it; suveren.ai is named only when it is the server in use.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { setAsHost, hostText, asHostOf, liveTexts } from './as-host';

afterEach(() => setAsHost('https://www.suveren.ai'));

describe('asHostOf', () => {
  it('no address, or one that does not parse: none (never suveren.ai)', () => {
    expect(asHostOf(undefined)).toBeNull();
    expect(asHostOf(null)).toBeNull();
    expect(asHostOf('')).toBeNull();
    expect(asHostOf('not a url')).toBeNull();
  });
  it('the hosted server however it is written; any other host as it is', () => {
    expect(asHostOf('https://www.suveren.ai')).toBe('suveren.ai');
    expect(asHostOf('https://suveren.ai/')).toBe('suveren.ai');
    expect(asHostOf('https://as.example.com')).toBe('as.example.com');
  });
});

describe('hostText with no server known', () => {
  it('fits the neutral words to the sentence', () => {
    setAsHost(null);
    expect(hostText('Cannot reach suveren.ai. Check your connection.')).toBe('Cannot reach your Authority Server. Check your connection.');
    expect(hostText('suveren.ai did not accept the mandate.')).toBe('Your Authority Server did not accept the mandate.');
    expect(hostText('Nothing changed. suveren.ai refused this.')).toBe('Nothing changed. Your Authority Server refused this.');
    expect(hostText('not the suveren.ai this gateway was set up with')).toBe('not the Authority Server this gateway was set up with');
    expect(hostText('for another suveren.ai than this app uses')).toBe('for another Authority Server than this app uses');
    expect(hostText('your suveren.ai dashboard')).toBe('your Authority Server dashboard');
    expect(hostText('Code from suveren.ai')).toBe('Code from your Authority Server');
  });
  it('is idempotent and leaves arguments alone', () => {
    setAsHost(undefined);
    const once = hostText('Cannot reach suveren.ai.');
    expect(hostText(once)).toBe(once);
    const T = liveTexts({ who: (email: string) => `Signed in as ${email} on suveren.ai.` });
    expect(T.who('ann@suveren.ai')).toBe('Signed in as ann@suveren.ai on your Authority Server.');
  });
  it('a server in use is named; suveren.ai only when it is the one', () => {
    setAsHost('https://as.example.com');
    expect(hostText('Cannot reach suveren.ai.')).toBe('Cannot reach as.example.com.');
    setAsHost('https://www.suveren.ai');
    expect(hostText('Cannot reach suveren.ai.')).toBe('Cannot reach suveren.ai.');
  });
});
