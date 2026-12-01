/**
 * One card per AI mandate (owner's phone test 2026-12-01). An AI-proposed mandate (setup__create_mandate / setup__change_mandate) is given with
 * the touch from a give the person's computer prepares a few seconds after the proposal. Until that give is here, the proposal's card says the
 * computer is getting it ready; after a minute without one it says the older "give it on your computer" text, and Ask for changes / Reject stay
 * possible throughout. A mandate given on this phone is not offered again while the Authority Server still lists its proposal as pending (it lists
 * it until the person's computer verified the grant and resolved it). The app icon badge counts what waits.
 *
 * Pure rules, kept apart from the screen so they are tested without one. Nothing here is stored.
 */

/** How long the phone waits for the computer's prepared give before it falls back to the "give it on your computer" text, and polls fast. */
export const PREPARE_WAIT_MS = 60_000;
/** How often the list is read while a prepared give is awaited. */
export const FAST_REFRESH_MS = 1_000;
/** How long a mandate given on this phone is kept out of the open list when the server still lists its proposal (cleared sooner when it stops). */
export const GIVEN_HOLD_MS = 10 * 60_000;

export type GiveWait = 'preparing' | 'late';

/** The tools whose proposal is carried out by a give (the same two as RequestCard's `isMandateProposal`). */
const MANDATE_TOOLS = new Set(['setup__create_mandate', 'setup__change_mandate']);

interface ProposalLike { id: string; tool: string; status?: string }

/**
 * Where a mandate proposal stands while no give for it is here: 'preparing' for the first minute after this phone first saw it, then 'late'.
 * Null for a proposal that is not a mandate proposal. Matches on the proposal id the give names, never on any text.
 */
export function giveWaitOf(p: ProposalLike, o: { giveProposalIds: ReadonlySet<string>; firstSeen: ReadonlyMap<string, number>; nowMs: number }): GiveWait | null {
  if (!MANDATE_TOOLS.has(p.tool) || o.giveProposalIds.has(p.id)) return null;
  const seen = o.firstSeen.get(p.id);
  return seen === undefined || o.nowMs - seen < PREPARE_WAIT_MS ? 'preparing' : 'late';
}

/** Is any listed proposal still within its minute of waiting for a give (the list is then read every second)? */
export function awaitingGive(proposals: readonly ProposalLike[], o: { giveProposalIds: ReadonlySet<string>; firstSeen: ReadonlyMap<string, number>; nowMs: number; givenHere?: ReadonlyMap<string, number> }): boolean {
  return proposals.some((p) => (p.status ?? 'pending') === 'pending' && !o.givenHere?.has(p.id) && giveWaitOf(p, o) === 'preparing');
}

/** The first time each pending mandate proposal was seen, kept: new ones get `nowMs`, ones no longer listed are forgotten. */
export function noteFirstSeen(prev: ReadonlyMap<string, number>, proposals: readonly ProposalLike[], nowMs: number): Map<string, number> {
  const next = new Map<string, number>();
  for (const p of proposals) if (MANDATE_TOOLS.has(p.tool)) next.set(p.id, prev.get(p.id) ?? nowMs);
  return next;
}

/** Proposals given on this phone: kept until the server stops listing them (the list read says so), or for GIVEN_HOLD_MS. */
export function settleGivenHere(given: ReadonlyMap<string, number>, listedIds: ReadonlySet<string>, nowMs: number): Map<string, number> {
  const next = new Map<string, number>();
  for (const [id, at] of given) if (listedIds.has(id) && nowMs - at < GIVEN_HOLD_MS) next.set(id, at);
  return next;
}

/** The minimal Badging API surface (navigator.setAppBadge / clearAppBadge), both optional: unsupported browsers have neither. */
export interface BadgeNav { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> }

/** Show `count` on the app icon (0 clears it). Feature-detected; every failure is ignored (the badge is a nicety, never a state). */
export function setBadge(count: number, nav: BadgeNav | undefined = typeof navigator === 'undefined' ? undefined : navigator as BadgeNav): void {
  if (!nav) return;
  try {
    const r = count > 0 ? nav.setAppBadge?.(count) : (nav.clearAppBadge?.() ?? nav.setAppBadge?.(0));
    void Promise.resolve(r).catch(() => undefined);
  } catch { /* unsupported or refused */ }
}
