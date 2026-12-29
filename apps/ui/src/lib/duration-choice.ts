/**
 * How long a new mandate lasts, as the give page offers it. Driven only by the profile's `ttl.max` (the longest the
 * Authority Server signs for that profile, in seconds), never by a profile name.
 *
 * The rule (owner decision 2026-12-29): the page never offers more than the maximum, says what the longest is, and
 * never cuts a duration silently. A duration typed by the person above the maximum is refused with the reason; a
 * duration that arrives from elsewhere (a template, a copied or edited mandate, an AI proposal) above the maximum is
 * cut to the maximum and the cut is shown before signing.
 */
import { durationText } from '@suveren/approval-card/mandate-screens';

export interface DurationPreset { label: string; seconds: number }

export const DURATION_PRESETS: readonly DurationPreset[] = [
  { label: '1 hour', seconds: 3600 },
  { label: '24 hours', seconds: 86400 },
  { label: '7 days', seconds: 604800 },
  { label: '30 days', seconds: 2592000 },
  { label: '1 year', seconds: 31536000 },
];

/** The profile's maximum in seconds, or null when the profile does not say (or is not loaded). */
export function ttlMaxOf(profile: { ttl?: { max?: unknown } } | null | undefined, fallback?: { max?: unknown } | null): number | null {
  const m = profile?.ttl?.max ?? fallback?.max;
  return typeof m === 'number' && m > 0 ? m : null;
}

/** A duration in the words the buttons use ("1 year" for 365 days), else the card's words ("2 days"). */
export function durationLabel(seconds: number): string {
  return DURATION_PRESETS.find(p => p.seconds === seconds)?.label ?? durationText(seconds);
}

/**
 * The buttons to offer: every preset up to the maximum, and the maximum itself when it is not one of them, so the
 * longest possible duration is always one click. Unknown maximum: every preset (the Authority Server still refuses
 * a longer one, and the page shows that refusal).
 */
export function durationPresets(max: number | null): DurationPreset[] {
  if (max === null) return [...DURATION_PRESETS];
  const out = DURATION_PRESETS.filter(p => p.seconds <= max);
  if (!out.some(p => p.seconds === max)) out.push({ label: durationLabel(max), seconds: max });
  return out;
}

/** Seconds for what the person typed in the custom field; 0 when it is not a positive whole number. */
export function customSeconds(text: string, unit: 'hours' | 'days'): number {
  if (!/^\s*\d+\s*$/.test(text)) return 0;
  const n = parseInt(text, 10);
  return n > 0 ? n * (unit === 'days' ? 86400 : 3600) : 0;
}

/** The custom field's text and unit for a duration that is not a preset button; null for a preset. */
export function customFieldFor(seconds: number): { text: string; unit: 'hours' | 'days' } | null {
  if (DURATION_PRESETS.some(p => p.seconds === seconds)) return null;
  if (seconds % 86400 === 0) return { text: String(seconds / 86400), unit: 'days' };
  return { text: String(Math.max(1, Math.round(seconds / 3600))), unit: 'hours' };
}

/**
 * A duration that arrives from elsewhere (template, copied or edited mandate, AI proposal): the value to start
 * with, and `cutFrom` (the asked duration) when it was longer than the maximum. Never cut without `cutFrom`.
 */
export function prefillDuration(asked: number, max: number | null): { seconds: number; cutFrom?: number } {
  if (!(asked > 0)) return { seconds: 0 };
  if (max !== null && asked > max) return { seconds: max, cutFrom: asked };
  return { seconds: asked };
}

/** True when `seconds` is more than the profile allows — the page must not sign it. */
export function exceedsMax(seconds: number, max: number | null): boolean {
  return max !== null && seconds > max;
}
