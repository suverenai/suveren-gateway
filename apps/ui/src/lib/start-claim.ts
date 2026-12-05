/**
 * The first-start code, carried in the address fragment (`#claim=CODE`) by `suveren-gateway open`, `start` and the installers'
 * shortcuts, so nobody types it. Read once when the page loads; the fragment is then removed from the address bar and history.
 * The page redirects (/ to /start) and a fragment would not survive that, so the code is kept here in memory.
 */
let carried: string | null = null;

export function readClaimFromAddress(loc: Pick<Location, 'hash' | 'pathname' | 'search'> = window.location, history: Pick<History, 'replaceState' | 'state'> = window.history): void {
  const m = /(?:^#|&)claim=([A-Za-z0-9-]{4,40})(?:&|$)/.exec(loc.hash);
  if (!m) return;
  carried = m[1];
  history.replaceState(history.state, '', loc.pathname + loc.search);
}

/** The carried code, if any (the typed field is the fallback). */
export function carriedClaim(): string {
  return carried ?? '';
}
