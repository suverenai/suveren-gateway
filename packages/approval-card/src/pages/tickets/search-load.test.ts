import { describe, it, expect } from 'vitest';
import { searchState, countLine, SEARCH_MAX_PAGES, SEARCH_TEXTS } from './search-load';

const base = { query: 'mollie', cursor: 'c1', pagesRead: 0, oldest: 1000, rangeCutoff: 0, failed: false };

describe('searching all tickets', () => {
  it('no search typed: nothing is read beyond what the page loads', () => {
    expect(searchState({ ...base, query: '  ' })).toBe('idle');
  });
  it('keeps reading older pages while there are some', () => {
    expect(searchState(base)).toBe('searching');
    expect(searchState({ ...base, pagesRead: SEARCH_MAX_PAGES - 1 })).toBe('searching');
  });
  it('is complete when no older page exists', () => {
    expect(searchState({ ...base, cursor: null })).toBe('complete');
  });
  it('stops at the cap and says older tickets were not searched', () => {
    expect(searchState({ ...base, pagesRead: SEARCH_MAX_PAGES })).toBe('capped');
  });
  it('is complete once the loaded tickets are older than the chosen time range', () => {
    expect(searchState({ ...base, rangeCutoff: 2000, oldest: 1500 })).toBe('complete');
    expect(searchState({ ...base, rangeCutoff: 2000, oldest: 2500 })).toBe('searching');
  });
  it('a failed read stops the search (the page shows its own error)', () => {
    expect(searchState({ ...base, failed: true })).toBe('idle');
  });
});

describe('the count line is not misleading', () => {
  it('says "newest" while older tickets are unread', () => {
    expect(countLine(31, 200, true)).toBe('31 of the newest 200 tickets');
    expect(countLine(31, 1250, false)).toBe('31 of 1250 tickets');
    expect(countLine(200, 200, true)).toBe('200 tickets');
    expect(countLine(1, 1, false)).toBe('1 ticket');
  });
  it('the cap text names the number', () => {
    expect(SEARCH_TEXTS.capped).toContain('5,000');
  });
});
