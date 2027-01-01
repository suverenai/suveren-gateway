/**
 * The give page's Duration field: preset buttons up to the profile's maximum, a custom number, the longest possible
 * duration, and the duration that will really be signed. Never cuts silently (lib/duration-choice.ts).
 */
import { S13, durationText, endDateText } from '@suveren/approval-card/mandate-screens';
import { durationPresets, customSeconds, exceedsMax, durationLabel } from '../lib/duration-choice';

/** Person-facing words of this field. Approved 2026-12-29 (text round item 15: 15.1, 15.2, 15.6, 15.3). */
export const DURATION_TEXT = {
  /** Always under the buttons once the profile's maximum is known. Item 15.1. */
  longest: (max: string): string => `Longest possible: ${max}.`,
  /** No duration chosen yet (or the custom field is empty or unreadable): Sign stays off. */
  needed: 'Choose how long this mandate should last.',
  /** The person typed more than the maximum: nothing is signed until they choose less. Item 15.2. */
  tooLong: (asked: string, max: string): string => `${asked} is too long. This mandate can last at most ${max}. Choose ${max} or less.`,
  /** The server refused the duration and the page does not know the maximum (the profile did not load). Item 15.6. */
  tooLongUnknown: (asked: string): string => `${asked} is too long for this mandate. Choose a shorter duration.`,
  /** A duration from a template, a copied mandate or the AI was longer than the maximum and was cut. Item 15.3. */
  cut: (asked: string, max: string): string => `${asked} was asked for, but this mandate can last at most ${max}. It is set to ${max}. Change it if you want less.`,
};

export interface DurationFieldProps {
  /** The duration the person chose or that was prefilled, in seconds; 0 = not chosen. May be above `max` (then refused). */
  seconds: number;
  /** The profile's `ttl.max` in seconds, or null when unknown. */
  max: number | null;
  customText: string;
  customUnit: 'hours' | 'days';
  /** A prefilled duration that was cut to the maximum: the asked one, in seconds. Shown until the person changes it. */
  cutFrom?: number;
  /** Now, for the end date (tests pass a fixed one). */
  nowMs?: number;
  onPreset: (seconds: number) => void;
  onCustom: (text: string, unit: 'hours' | 'days', seconds: number) => void;
}

export function DurationField({ seconds, max, customText, customUnit, cutFrom, nowMs, onPreset, onCustom }: DurationFieldProps) {
  const presets = durationPresets(max);
  const tooLong = exceedsMax(seconds, max);
  const now = nowMs ?? Date.now();
  return (
    <div className="field-editable" data-testid="duration-field">
      <div className="field-label"><span className="pen">✎</span> Duration</div>
      <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
        {presets.map(preset => (
          <button
            key={preset.seconds}
            type="button"
            aria-pressed={seconds === preset.seconds}
            onClick={() => onPreset(preset.seconds)}
            style={{
              padding: '0.5rem 0.85rem',
              border: seconds === preset.seconds ? '2px solid var(--accent)' : '1px solid var(--border)',
              borderRadius: '0.375rem',
              background: seconds === preset.seconds ? 'var(--accent-subtle)' : 'var(--bg-elevated)',
              cursor: 'pointer', fontSize: '0.85rem', fontFamily: 'inherit',
              color: 'var(--text-primary)',
            }}
          >
            {preset.label}
          </button>
        ))}
        <div style={{ display: 'flex', gap: '0.375rem', alignItems: 'center' }}>
          {/* A text field for digits, never type="number": a number field steps a day per arrow key (and, in some browsers,
              per scroll), so keys pressed to scroll the page changed what is signed (owner walkthrough 2026-12-30: 400 typed
              became 372, a Setup "for 1 year" was signed for 294 days). What is typed is what counts (customSeconds). */}
          <input
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            autoComplete="off"
            maxLength={6}
            className="form-input"
            aria-label="Custom duration"
            style={{ width: '5rem', padding: '0.45rem 0.6rem', fontSize: '0.85rem' }}
            placeholder="Custom"
            value={customText}
            // Digits only: a letter (or anything else) typed here is not taken, so it changes nothing (owner decision 2026-12-30).
            onChange={e => { const t = e.target.value; if (/^\d*$/.test(t)) onCustom(t, customUnit, customSeconds(t, customUnit)); }}
          />
          {/* The unit as two buttons, never a <select>: a focused select changes with the arrow keys (Windows, Linux) and with the
              letters h and d (everywhere), so "365 days" could become "365 hours" by a key press (owner decision 2026-12-30). Each
              button is reached with Tab and pressed with Enter or Space; no key steps between them. */}
          <div role="group" aria-label="Custom duration unit" data-testid="duration-unit" style={{ display: 'inline-flex', border: '1px solid var(--border)', borderRadius: '0.375rem' }}>
            {(['hours', 'days'] as const).map((unit, i) => (
              <button
                key={unit}
                type="button"
                aria-pressed={customUnit === unit}
                data-testid={`duration-unit-${unit}`}
                className="duration-unit-btn"
                onClick={() => { if (unit !== customUnit) onCustom(customText, unit, customSeconds(customText, unit)); }}
                style={{
                  padding: '0.45rem 0.7rem', borderRadius: i === 0 ? '0.375rem 0 0 0.375rem' : '0 0.375rem 0.375rem 0', fontSize: '0.85rem', fontFamily: 'inherit', cursor: 'pointer', border: 0,
                  borderLeft: i > 0 ? '1px solid var(--border)' : 0,
                  background: customUnit === unit ? 'var(--accent-subtle)' : 'var(--bg-elevated)',
                  color: 'var(--text-primary)', fontWeight: customUnit === unit ? 600 : 400,
                  boxShadow: customUnit === unit ? 'inset 0 0 0 2px var(--accent)' : 'none',
                }}
              >
                {unit}
              </button>
            ))}
          </div>
        </div>
        {max !== null && (
          <p className="cta-helper" data-testid="duration-longest" style={{ width: '100%', margin: 0 }}>{DURATION_TEXT.longest(durationLabel(max))}</p>
        )}
        {seconds <= 0 && (
          <p className="cta-helper" data-testid="duration-needed" style={{ width: '100%', margin: 0 }}>{DURATION_TEXT.needed}</p>
        )}
        {tooLong && max !== null && (
          <p className="msg-error" role="alert" data-testid="duration-too-long" style={{ width: '100%', margin: 0, fontSize: '0.8rem' }}>
            {DURATION_TEXT.tooLong(durationText(seconds), durationLabel(max))}
          </p>
        )}
        {!tooLong && cutFrom !== undefined && max !== null && seconds === max && (
          <p className="hint-box" role="note" data-testid="duration-cut" style={{ width: '100%', margin: 0, fontSize: '0.8rem' }}>
            {DURATION_TEXT.cut(durationText(cutFrom), durationLabel(max))}
          </p>
        )}
        {seconds > 0 && !tooLong && (
          <span data-testid="give-end" style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
            {S13.giveUntil(durationText(seconds), endDateText(now, seconds))}
          </span>
        )}
      </div>
    </div>
  );
}
