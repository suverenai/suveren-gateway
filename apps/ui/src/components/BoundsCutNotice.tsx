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
  notOfferedTo: (label: string, from: string, to: string): string => `${label}: the old mandate had "${from}", which this area no longer offers. It is set to "${to}".`,
  /** DRAFT */
  notOfferedEmpty: (label: string, from: string): string => `${label}: the old mandate had "${from}", which this area no longer offers. Choose a value.`,
};

export function boundsCutLines(cuts: readonly BoundCut[], profile: Pick<AgentProfile, 'boundsSchema'> | null | undefined): string[] {
  return cuts.map(c => {
    const def = profile?.boundsSchema?.fields?.[c.field] as { displayName?: string; unit?: string } | undefined;
    const label = def?.displayName ?? c.field;
    const v = (x: string | number) => limitValueText(def, x);
    if (c.why === 'maximum' && c.to !== null) return BOUNDS_CUT_TEXT.maximum(label, v(c.from), v(c.to));
    return c.to === null ? BOUNDS_CUT_TEXT.notOfferedEmpty(label, String(c.from)) : BOUNDS_CUT_TEXT.notOfferedTo(label, String(c.from), String(c.to));
  });
}

export function BoundsCutNotice({ cuts, profile }: { cuts: readonly BoundCut[] | undefined; profile: Pick<AgentProfile, 'boundsSchema'> | null | undefined }) {
  if (!cuts?.length) return null;
  return (
    <div className="hint-box" role="note" data-testid="bounds-cut" style={{ marginBottom: '0.75rem', fontSize: '0.85rem' }}>
      {boundsCutLines(cuts, profile).map(line => <p key={line} style={{ margin: '0.15rem 0' }}>{line}</p>)}
    </div>
  );
}
