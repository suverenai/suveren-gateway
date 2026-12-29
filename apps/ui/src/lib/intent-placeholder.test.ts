import { describe, it, expect } from 'vitest';
import { INTENT_TEMPLATE, intentPlaceholder, intentReady } from './intent-placeholder';

describe('intent placeholder', () => {
  it('uses the integration hint when there is one', () => {
    expect(intentPlaceholder('Why: ...')).toBe('Why: ...');
  });
  it('falls back to the generic template for no or blank hint', () => {
    expect(intentPlaceholder(undefined)).toBe(INTENT_TEMPLATE);
    expect(intentPlaceholder('  ')).toBe(INTENT_TEMPLATE);
  });
});

describe('intentReady', () => {
  it('needs text of the person\'s own: not empty, not the starter text unchanged', () => {
    expect(intentReady('', INTENT_TEMPLATE)).toBe(false);
    expect(intentReady('   ', INTENT_TEMPLATE)).toBe(false);
    expect(intentReady(INTENT_TEMPLATE, INTENT_TEMPLATE)).toBe(false);
    expect(intentReady(`${INTENT_TEMPLATE}\n`, INTENT_TEMPLATE)).toBe(false);
    expect(intentReady(`${INTENT_TEMPLATE} Sales only.`, INTENT_TEMPLATE)).toBe(true);
    expect(intentReady('Help me set up sales.', INTENT_TEMPLATE)).toBe(true);
    // Line endings, blank lines and double spaces are not a change of words.
    expect(intentReady(INTENT_TEMPLATE.replace(/\n/g, '\r\n'), INTENT_TEMPLATE)).toBe(false);
    expect(intentReady(INTENT_TEMPLATE.replace(/\n\n/g, '\n'), INTENT_TEMPLATE)).toBe(false);
  });
});
