/**
 * The independent review of the text round (2027-01-01): facts the gateway page's sentences rest on, pinned against the code.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { READER_ALARM_CODES } from '@suveren/approval-card/proposal-readers';
import { setHelperPlatform, resetHelperPlatform } from '@suveren/approval-card/lib/platform-words';
import { ALARM_CODES } from '../../../control-plane/src/lib/device-readers';
import { pairingErrorText } from './pairing-texts';
import { T } from './device-texts';

afterEach(() => resetHelperPlatform());

describe('the card and the gateway agree on which reader codes are alarms', () => {
  it('approval-card READER_ALARM_CODES is the control plane\'s ALARM_CODES', () => {
    expect([...READER_ALARM_CODES].sort()).toEqual([...ALARM_CODES].sort());
  });
});

describe('pairing texts on a Windows gateway name Windows Hello, on a Mac Touch ID', () => {
  it('helper_unavailable and no_biometry', () => {
    setHelperPlatform('macos');
    expect(pairingErrorText('helper_unavailable')).toBe('This computer cannot ask for Touch ID right now. Nothing changed.');
    expect(pairingErrorText('no_biometry')).toBe('This computer has no Touch ID. Nothing changed.');
    setHelperPlatform('windows');
    expect(pairingErrorText('helper_unavailable')).toBe('This computer cannot ask for Windows Hello right now. Nothing changed.');
    expect(pairingErrorText('no_biometry')).toBe('This computer has no Windows Hello. Nothing changed.');
    // the sentences said the same on both platforms stay the same
    expect(pairingErrorText('too_many_tries')).toBe('Too many tries. Wait a few minutes, then try again.');
  });
  it('before the platform is known: the Mac words (the base table)', () => {
    expect(pairingErrorText('no_biometry')).toBe('This computer has no Touch ID. Nothing changed.');
  });
});

describe('the master code warning names every place that takes the code', () => {
  it('the gateway page and the phone app (which takes it to replace the code)', () => {
    expect(T.codeNever).toBe('Never give this code to your AI or anyone else. Type it only on your gateway page or in the Suveren app on your phone.');
  });
});
