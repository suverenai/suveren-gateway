/**
 * Suveren gives no support and shows no Suveren contact (owner decision 2027-01-01): the texts the AI reads do not send the person to
 * "support" or to a Suveren address. (The source-line scan of every product file is in packages/approval-card/src/lib/host-words-in-jsx.test.ts.)
 */
import { describe, it, expect } from 'vitest';
import { journalUnreadableText } from '../src/tools/commitments';
import { lockedNotice } from '../src/lib/locked-notice';
import { guideHeader } from '../src/lib/guides';

const BAD = /\bsupport\b|[\w.-]+@suveren\.ai|mailto:|\{\{|tell-admin/i;

describe('AI-facing texts', () => {
  it('the unreadable-journal line', () => {
    expect(journalUnreadableText('p1')).toBe('Proposal p1 was not run: this gateway cannot read its own record of what ran, so it runs nothing until that is fixed. Tell the person to restart the gateway. If this message comes back, tell them nothing was run.');
  });
  it('every locked notice, with and without device keys', () => {
    const reasons = ['restart', 'expired', 'locked', 'reconnecting', 'device-refused', 'device-alarm', 'as-key-mismatch', 'as-tls-mismatch', 'as-url-changed', 'managed-wrong-team', 'as-not-configured'] as const;
    let n = 0;
    for (const r of reasons) for (const keys of ['on', 'off']) for (const hasPassword of [true, false]) for (const asUrl of [undefined, 'https://suveren.ai', 'https://as.example.com']) {
      const t = lockedNotice('run this', r, { SUVEREN_DEVICE_KEYS: keys } as NodeJS.ProcessEnv, hasPassword, { asUrl, platform: 'darwin' });
      n++;
      expect(t, t).not.toMatch(BAD);
    }
    expect(n).toBeGreaterThan(100);
    expect(guideHeader([], [])).not.toMatch(BAD);
  });
});
