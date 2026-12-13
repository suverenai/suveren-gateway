/**
 * The gateway's own texts outside the page (the AI's notices and answers, reports, the CLI) on suveren.ai and on a company's
 * own Authority Server: on suveren.ai every text stays exactly as written; on an own server it names that server's host.
 */
import { describe, it, expect } from 'vitest';
import { asHostOf, asHostText } from '../../../bundle/lib/as-host-words.mjs';
import { lockedNotice } from '../src/lib/locked-notice';
import { changeRevokePendingText } from '../src/lib/builtins/setup';

const OWN = 'https://as.example-company.com';

describe('asHostText', () => {
  it('suveren.ai however it is written: the text as written', () => {
    for (const url of ['https://suveren.ai', 'https://www.suveren.ai/']) {
      const host = asHostOf(url);
      expect(host).toBe('suveren.ai');
      for (const t of ['enter your Suveren API key to unlock', 'enter your Suveren API key once', 'its public record on suveren.ai', 'Check on suveren.ai ↗']) {
        expect(asHostText(t, host)).toBe(t);
      }
    }
  });

  it('no server known (none set, or an address that does not parse): neutral words, never a server\'s name', () => {
    for (const url of [undefined, '', 'not a url']) {
      const host = asHostOf(url);
      expect(host).toBeNull();
      expect(asHostText('Check on suveren.ai ↗', host)).toBe('Check on your Authority Server ↗');
      expect(asHostText('suveren.ai refused it.', host)).toBe('Your Authority Server refused it.');
      expect(asHostText('the same suveren.ai', host)).toBe('the same Authority Server');
      expect(asHostText('enter your Suveren API key once', host)).toBe('enter your API key from your Authority Server once');
    }
  });

  it('an own server: its host, and its words', () => {
    const host = asHostOf(OWN);
    expect(host).toBe('as.example-company.com');
    expect(asHostText('Check on suveren.ai ↗', host)).toBe('Check on as.example-company.com ↗');
    expect(asHostText('its public record on suveren.ai', host)).toBe('its record on as.example-company.com');
    expect(asHostText('ann@suveren.ai and staging.suveren.ai', host)).toBe('ann@suveren.ai and staging.suveren.ai');
  });
});

describe('the locked notice with device keys off (the AI tells the person how to unlock)', () => {
  const notice = (asUrl?: string) => lockedNotice('use x', 'restart', { SUVEREN_DEVICE_KEYS: 'off' }, false, { asUrl });
  const HOSTED_TAIL = 'TELL THE USER: open the Suveren Gateway page in your own browser and enter your Suveren API key to unlock the gateway. It boots locked by design after every restart; the key is never stored.';

  it('suveren.ai: exactly as before', () => {
    for (const url of ['https://www.suveren.ai', 'https://suveren.ai']) expect(notice(url).endsWith(HOSTED_TAIL)).toBe(true);
  });

  it('no server known: no server\'s name', () => {
    expect(notice(undefined)).not.toContain('suveren.ai');
    expect(notice(undefined)).toContain('enter the API key of your account on your Authority Server to unlock');
  });

  it('an own server: the API key of the account on that server', () => {
    expect(notice(OWN).endsWith(
      'TELL THE USER: open the Suveren Gateway page in your own browser and enter the API key of your account on as.example-company.com to unlock the gateway. It boots locked by design after every restart; the key is never stored.',
    )).toBe(true);
  });
});

describe('a mandate change whose old mandate is not ended yet (approved wording)', () => {
  it('suveren.ai: exactly as before', () => {
    for (const url of ['https://www.suveren.ai', 'https://suveren.ai']) {
      expect(changeRevokePendingText('a_new', 'a_old', 'status 503', url)).toBe(
        'The change is in place. The old mandate is no longer used on this computer. It will be ended on suveren.ai as soon as possible. (New mandate a_new, old mandate a_old; ending it there did not go through yet: status 503)',
      );
    }
  });

  it('an own server: the same sentence, naming it', () => {
    expect(changeRevokePendingText('a_new', 'a_old', 'status 503', OWN)).toBe(
      'The change is in place. The old mandate is no longer used on this computer. It will be ended on as.example-company.com as soon as possible. (New mandate a_new, old mandate a_old; ending it there did not go through yet: status 503)',
    );
  });
});
