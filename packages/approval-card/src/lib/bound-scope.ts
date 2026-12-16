/**
 * Which action types a cumulative bound governs, and so whether ONE ticket's
 * running figure is the bound's whole figure.
 *
 * The Authority Server counts a bound over every action type it governs: its
 * `appliesTo`, or every action type of the profile when it declares none
 * (protocol.md, Bounds Schema rules 3 and 7; never the field name). A ticket's
 * `cumulativeState` is only the bucket of that ticket's own action type. The
 * two are the same number only when the bound governs a single action type.
 * For a bound over several (or an unknown number), the ticket's figure is
 * lower than what the server enforces, so it is not shown as "used".
 *
 * Browser-safe on purpose (see receipt-summary.ts `cumulativeAppliesTo`).
 */
import type { AgentProfile, ProfileBoundsField } from '@hap/core';

/** The action types the bound governs: its `appliesTo`, else the profile's registry; `undefined` when neither is known. */
export function governedActionTypes(
  def: ProfileBoundsField,
  profile: AgentProfile | null | undefined,
): readonly string[] | undefined {
  return def.appliesTo ?? profile?.boundsSchema?.actionTypes;
}

/** True only when a ticket of the bound's one action type carries the bound's whole running figure. */
export function ticketCountsWholeBound(
  def: ProfileBoundsField,
  profile: AgentProfile | null | undefined,
): boolean {
  return governedActionTypes(def, profile)?.length === 1;
}
