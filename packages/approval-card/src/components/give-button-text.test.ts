/** The card's give button says how this computer gives the mandate (maintainer 2026-11-22). */
import { describe, it, expect } from 'vitest';
import { giveButtonText } from './ApprovalCard';
import { S13 } from '../mandate-screens/texts';
import { givenDuration, giveLabel } from '../mandate-screens/give-view';

describe('the card give button text', () => {
  it('with a check key here: "Give this mandate with Touch ID", the same words as the give page', () => {
    expect(giveButtonText('touch')).toBe('Give this mandate with Touch ID');
    expect(giveButtonText('touch')).toBe(S13.giveButton);
  });
  it('without one (Windows, Linux, a Mac without Touch ID): "Give this mandate on your phone", the same words as the give page', () => {
    expect(giveButtonText('phone')).toBe('Give this mandate on your phone');
    expect(giveButtonText('phone')).toBe(S13.givePhoneButton);
  });
  it('before the gateway has checked the plan: the plain words', () => {
    expect(giveButtonText(null)).toBe('Give this mandate');
    expect(giveButtonText(undefined)).toBe('Give this mandate');
  });
});

describe('the give button names the signed duration (owner decision 2026-12-30)', () => {
  it('Touch ID, the phone and the plain card, from the seconds that will be signed', () => {
    expect(giveButtonText('touch', 31_536_000)).toBe('Give for 1 year with Touch ID');
    expect(giveButtonText('touch', 30 * 86_400)).toBe('Give for 30 days with Touch ID');
    expect(giveButtonText('touch', 8 * 3_600)).toBe('Give for 8 hours with Touch ID');
    expect(giveButtonText('phone', 86_400)).toBe('Give for 1 day on your phone');
    expect(giveButtonText(null, 3_600)).toBe('Give for 1 hour');
  });
  it('366 days is not "1 year"; 365 days is', () => {
    expect(givenDuration(366 * 86_400)).toBe('366 days');
    expect(givenDuration(365 * 86_400)).toBe('1 year');
  });
  it('no valid duration yet: today\'s words', () => {
    for (const s of [undefined, null, 0, -5, Number.NaN]) expect(giveButtonText('touch', s as number | null | undefined)).toBe('Give this mandate with Touch ID');
    expect(giveLabel('X', (d) => `for ${d}`, undefined)).toBe('X');
  });
});
