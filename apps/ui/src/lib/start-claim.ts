/**
 * The first-start code, carried in the address fragment (`#claim=CODE`) by `suveren-gateway open`, `start` and the installers'
 * shortcuts, so nobody types it. Read once when the page loads; the fragment is then removed from the address bar and history.
 * The page redirects (/ to /start) and a fragment would not survive that, so the code is kept here in memory.
 */
let carried: string | null = null;

export function readClaimFromAddress(loc: Pick<Location, 'hash' | 'pathname' | 'search'> = window.location, history: Pick<History, 'replaceState' | 'state'> = window.history): void {
  const m = /(?:^#|&)claim=([A-Za-z0-9-]{4,40})(?:&|$)/.exec(loc.hash);
  // `#open=TOKEN`: the single-use opener `suveren-gateway open` and the start notification put there instead of the code.
  const o = /(?:^#|&)open=([A-Za-z0-9_-]{16,64})(?:&|$)/.exec(loc.hash);
  if (!m && !o) return;
  if (m) carried = m[1];
  if (o) opener = o[1];
  history.replaceState(history.state, '', loc.pathname + loc.search);
}

let opener: string | null = null;

/** Is a single-use opener waiting (from the address)? */
export function hasOpener(): boolean { return opener !== null; }

/** The opener, once: it is used up by the gateway on its first use, so it is handed out once. */
export function takeOpener(): string | null {
  const o = opener;
  opener = null;
  return o;
}

/** The carried code, if any (the typed field is the fallback). */
export function carriedClaim(): string {
  return carried ?? '';
}
