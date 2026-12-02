/**
 * Searching all tickets, not only the loaded page (0.51.3).
 *
 * The Authority Server's `GET /api/tickets/mine` has no search: it takes only `profile`, `date`, `before` and `limit`
 * (suveren-as apps/as/src/app/api/tickets/mine/route.ts). Until it can search, the page keeps reading older pages while a
 * search is typed, until the search is complete (no older page) or a hard cap is reached, and says so while it works.
 * Pure rules, tested in search-load.test.ts.
 */

/** One page is 200 tickets (TicketsPage `limit`). 25 pages = the newest 5,000 tickets. */
export const SEARCH_MAX_PAGES = 25;
export const SEARCH_PAGE_SIZE = 200;

export type SearchState =
  /** No search typed, or nothing more to read for it, or reading failed (the page's own error shows). */
  | 'idle'
  /** More pages are read for the search. */
  | 'searching'
  /** The search covered every ticket the time range can hold. */
  | 'complete'
  /** The cap was reached: older tickets exist and were not searched. */
  | 'capped';

export interface SearchInput {
  query: string;
  /** The cursor for the next older page; null = nothing older. */
  cursor: string | null;
  /** Pages this search has read beyond the first. */
  pagesRead: number;
  /** The oldest loaded ticket's unix timestamp (null = none loaded). */
  oldest: number | null;
  /** The time-range filter's earliest allowed timestamp (0 = all time). */
  rangeCutoff: number;
  failed: boolean;
}

export function searchState(i: SearchInput): SearchState {
  if (!i.query.trim() || i.failed) return 'idle';
  // Pages come newest first: once the oldest loaded ticket is older than the range, no older one can match.
  if (!i.cursor || (i.rangeCutoff > 0 && i.oldest !== null && i.oldest < i.rangeCutoff)) return 'complete';
  if (i.pagesRead >= SEARCH_MAX_PAGES) return 'capped';
  return 'searching';
}

// DRAFT (owner has not approved any of these; alternatives under each)
export const SEARCH_TEXTS = {
  // 1 "Searching older tickets…"  2 "Looking through older tickets…"  3 "Searching all tickets…"
  searching: 'Searching older tickets…', // DRAFT
  // 1 "Searched the newest 5,000 tickets. Older ones are not included."  2 "Stopped after 5,000 tickets. Older ones are not searched."
  // 3 "Only the newest 5,000 tickets were searched."
  capped: `Searched the newest ${(SEARCH_MAX_PAGES * SEARCH_PAGE_SIZE).toLocaleString('en')} tickets. Older ones are not included.`, // DRAFT
  // Count while older tickets are not loaded and a filter is on: 1 "31 of the newest 200 tickets"  2 "31 found in the newest 200"  3 "31 of 200 loaded"
  countPartial: (shown: number, loaded: number) => `${shown} of the newest ${loaded} tickets`, // DRAFT
} as const;

/** The line above the list. "31 of 200 tickets" read as if there were only 200: while older ones are unread it says "newest". */
export function countLine(shown: number, loaded: number, moreUnread: boolean): string {
  if (shown === loaded) return `${loaded} ticket${loaded !== 1 ? 's' : ''}`;
  return moreUnread ? SEARCH_TEXTS.countPartial(shown, loaded) : `${shown} of ${loaded} tickets`;
}
