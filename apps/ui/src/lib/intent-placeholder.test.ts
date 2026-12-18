import { describe, it, expect } from 'vitest';
import { INTENT_TEMPLATE, intentPlaceholder } from './intent-placeholder';

describe('intent placeholder', () => {
  it('uses the integration hint when there is one', () => {
    expect(intentPlaceholder('Why: ...')).toBe('Why: ...');
  });
  it('falls back to the generic template for no or blank hint', () => {
    expect(intentPlaceholder(undefined)).toBe(INTENT_TEMPLATE);
    expect(intentPlaceholder('  ')).toBe(INTENT_TEMPLATE);
  });
});
