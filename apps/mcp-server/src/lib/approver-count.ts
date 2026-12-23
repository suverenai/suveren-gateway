/**
 * How many colleagues can decide a waiting above-cap proposal, said to the AI. One rule for both places that say it (the text when the
 * proposal is filed, and check-pending-commitments): the Authority Server's own list of eligible approvers, never a list this gateway
 * rebuilt, and never the Mandate Owner or the person who asked (a team never lets them count, whatever the signed list names). Names
 * may be account ids or DIDs; whichever the list holds, each excluded name is matched as given.
 */
export function eligibleReviewers(names: readonly string[] | undefined, excluded: ReadonlyArray<string | undefined>): string[] {
  const out = new Set<string>();
  const no = new Set(excluded.filter((x): x is string => typeof x === 'string' && x !== ''));
  for (const n of names ?? []) if (typeof n === 'string' && n !== '' && !no.has(n)) out.add(n);
  return [...out];
}
