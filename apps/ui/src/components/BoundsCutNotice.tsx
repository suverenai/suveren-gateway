/**
 * Limits carried from an old mandate (Copy, Edit, Give again) that the profile they will be signed under does not allow as they were:
 * each one says what it was, what it is now and why, before signing (text round 2026-12-31, item 77). Never cut silently.
 */
import type { AgentProfile } from '@hap/core';
import type { BoundCut } from '@suveren/approval-card/lib/profile-upgrade';
import { limitValueText } from '@suveren/approval-card/mandate-screens';

/** Person-facing words. DRAFT (item 77, after the text round). */
export const BOUNDS_CUT_TEXT = {
  /** DRAFT */
  maximum: (label: string, from: string, to: string): string => `${label}: the old mandate had ${from}, but this area allows at most ${to}. It is set to ${to}. Change it if you want less.`,
  /** DRAFT */
  teamCap: (label: string, from: string, to: string): string => `${label}: the old mandate had ${from}, but your team allows at most ${to}. It is set to ${to}.`,
  /** DRAFT */
  notOffered: (label: string, from: string, to: string): string => `${label}: the old mandate had "${from}", which this area no longer offers. It is set to "${to}". Change it if you want more.`,
};

/**
 * The lines for the cuts that still hold: a limit the person has changed since is not described any more (its line would be false).
 * `shown` (optional): the limits the page shows; a cut of a limit the page does not show is left out.
 */
export function boundsCutLines(
  cuts: readonly BoundCut[],
  profile: Pick<AgentProfile, 'boundsSchema'> | null | undefined,
  current?: Readonly<Record<string, string | number>>,
  shown?: ReadonlySet<string>,
): string[] {
  return cuts
    .filter(c => (current === undefined || String(current[c.field]) === String(c.to)) && (shown === undefined || shown.has(c.field)))
    .map(c => {
      const def = profile?.boundsSchema?.fields?.[c.field] as { displayName?: string; unit?: string } | undefined;
      const label = def?.displayName ?? c.field;
      const v = (x: string | number) => limitValueText(def, x);
      if (c.why === 'maximum') return BOUNDS_CUT_TEXT.maximum(label, v(c.from), v(c.to));
      if (c.why === 'team_cap') return BOUNDS_CUT_TEXT.teamCap(label, v(c.from), v(c.to));
      return BOUNDS_CUT_TEXT.notOffered(label, String(c.from), String(c.to));
    });
}

export function BoundsCutNotice({ cuts, profile, current, shown }: {
  cuts: readonly BoundCut[] | undefined;
  profile: Pick<AgentProfile, 'boundsSchema'> | null | undefined;
  current?: Readonly<Record<string, string | number>>;
  shown?: ReadonlySet<string>;
}) {
  const lines = cuts?.length ? boundsCutLines(cuts, profile, current, shown) : [];
  if (!lines.length) return null;
  return (
    <div className="hint-box" role="note" data-testid="bounds-cut" style={{ marginBottom: '0.75rem', fontSize: '0.85rem' }}>
      {lines.map(line => <p key={line} style={{ margin: '0.15rem 0' }}>{line}</p>)}
    </div>
  );
}
