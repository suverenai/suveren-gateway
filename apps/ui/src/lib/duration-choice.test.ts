import { describe, it, expect } from 'vitest';
import { durationLabel, durationPresets, customSeconds, customFieldFor, prefillDuration, exceedsMax, ttlMaxOf } from './duration-choice';

const DAY = 86400;

describe('duration-choice (driven by the profile ttl.max only)', () => {
  it('offers no preset above the maximum, and the maximum itself', () => {
    expect(durationPresets(30 * DAY).map(p => p.label)).toEqual(['1 hour', '24 hours', '7 days', '30 days']);
    expect(durationPresets(365 * DAY).map(p => p.label)).toEqual(['1 hour', '24 hours', '7 days', '30 days', '1 year']);
    expect(durationPresets(2 * DAY).map(p => p.label)).toEqual(['1 hour', '24 hours', '2 days']);
    expect(durationPresets(null)).toHaveLength(5);
  });

  it('reads what the person typed, never clamped', () => {
    expect(customSeconds('365', 'days')).toBe(365 * DAY);
    expect(customSeconds('12', 'hours')).toBe(12 * 3600);
    expect(customSeconds('', 'days')).toBe(0);
    expect(customSeconds('0', 'days')).toBe(0);
    expect(customSeconds('1.5', 'days')).toBe(0);
  });

  it('a prefilled duration above the maximum is cut and says so; within it is kept', () => {
    expect(prefillDuration(365 * DAY, 30 * DAY)).toEqual({ seconds: 30 * DAY, cutFrom: 365 * DAY });
    expect(prefillDuration(7 * DAY, 30 * DAY)).toEqual({ seconds: 7 * DAY });
    expect(prefillDuration(365 * DAY, null)).toEqual({ seconds: 365 * DAY });
    expect(prefillDuration(0, 30 * DAY)).toEqual({ seconds: 0 });
  });

  it('exceedsMax and ttlMaxOf', () => {
    expect(exceedsMax(365 * DAY, 30 * DAY)).toBe(true);
    expect(exceedsMax(30 * DAY, 30 * DAY)).toBe(false);
    expect(exceedsMax(365 * DAY, null)).toBe(false);
    expect(ttlMaxOf({ ttl: { max: 5 } }, { max: 9 })).toBe(5);
    expect(ttlMaxOf(null, { max: 9 })).toBe(9);
    expect(ttlMaxOf({}, null)).toBeNull();
  });

  it('the longest is named as its button is', () => {
    expect(durationLabel(365 * DAY)).toBe('1 year');
    expect(durationLabel(2 * DAY)).toBe('2 days');
  });

  it('custom field for a non-preset duration', () => {
    expect(customFieldFor(30 * DAY)).toBeNull();
    expect(customFieldFor(20 * DAY)).toEqual({ text: '20', unit: 'days' });
    expect(customFieldFor(5 * 3600)).toEqual({ text: '5', unit: 'hours' });
  });
});
