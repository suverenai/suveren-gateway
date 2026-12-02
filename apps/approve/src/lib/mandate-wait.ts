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
/** How often the proposals and prepared gives are read while a give is awaited (no faster: each tick is several requests). */
export const FAST_REFRESH_MS = 2_000;
/** How long a mandate given on this phone is kept out of the open list when the server still lists its proposal (cleared sooner when it stops). */
export const GIVEN_HOLD_MS = 10 * 60_000;

export type GiveWait = 'preparing' | 'late';

/** The tools whose proposal is carried out by a give (the same two as RequestCard's `isMandateProposal`). */
const MANDATE_TOOLS = new Set(['setup__create_mandate', 'setup__change_mandate']);

interface ProposalLike { id: string; tool: string; status?: string; createdAt?: number; pendingDomains?: string[] }

/**
 * A give names its proposal by id, and that id is not authenticated. A give may only stand in for, hide or close a proposal that is an AI
 * mandate proposal (setup__create_mandate / setup__change_mandate) filed in this person's own domain: the Personal one ('owner') or their
 * account id in a team. Any other proposal is never touched because a give names it.
 */
export function isOwnMandateProposal(p: ProposalLike, userId: string): boolean {
  const domains = p.pendingDomains ?? [];
  return MANDATE_TOOLS.has(p.tool) && domains.length > 0 && domains.every((d) => d === 'owner' || (userId !== '' && d === userId));
}

/**
 * The proposal id a give may mark as done (badge, notice): the give's id only when that proposal is in the current list AND is an own AI
 * mandate proposal. A give's proposal id is not authenticated, so an id the list does not hold, or one of another request, proves nothing.
 */
export function givenProposalId(proposals: readonly ProposalLike[] | null | undefined, id: string | undefined, userId: string): string | null {
  if (!id) return null;
  const pr = proposals?.find((p) => p.id === id);
  return pr && isOwnMandateProposal(pr, userId) ? id : null;
}

/**
 * Where an own AI mandate proposal stands while no give for it is here: 'preparing' for the first minute after the SERVER created it (so a
 * tab switch or a restart does not start the minute again) and also no longer than a minute after THIS app first saw it (`firstSeenMs`: a phone
 * whose clock is off never waits longer than that), then 'late'. A createdAt that is not a number counts as late. Null for any other proposal
 * (another tool, or not the person's own). Matches on the proposal id the give names, never on any text.
 */
export function giveWaitOf(p: ProposalLike, o: { giveProposalIds: ReadonlySet<string>; nowMs: number; userId: string; firstSeenMs?: number }): GiveWait | null {
  if (!isOwnMandateProposal(p, o.userId) || o.giveProposalIds.has(p.id)) return null;
  if (typeof p.createdAt !== 'number' || !Number.isFinite(p.createdAt)) return 'late';
  if (o.nowMs - p.createdAt * 1000 >= PREPARE_WAIT_MS) return 'late';
  if (o.firstSeenMs !== undefined && o.nowMs - o.firstSeenMs >= PREPARE_WAIT_MS) return 'late';
  return 'preparing';
}

/** Is any listed own AI mandate proposal still within its minute of waiting for a give (the list is then read every 2 seconds)? */
export function awaitingGive(proposals: readonly ProposalLike[], o: { giveProposalIds: ReadonlySet<string>; nowMs: number; userId: string; givenHere?: ReadonlyMap<string, number>; firstSeen?: ReadonlyMap<string, number> }): boolean {
  return proposals.some((p) => (p.status ?? 'pending') === 'pending' && !o.givenHere?.has(p.id) && giveWaitOf(p, { ...o, firstSeenMs: o.firstSeen?.get(p.id) }) === 'preparing');
}

/** The proposals still open: one that a give stands in for, or that was given on this phone, is hidden only when it is an own AI mandate proposal. */
export function visibleProposals<P extends ProposalLike>(proposals: readonly P[], o: { givenInPlace: ReadonlySet<string>; givenHere: ReadonlyMap<string, number>; userId: string }): P[] {
  return proposals.filter((p) => !((o.givenInPlace.has(p.id) || o.givenHere.has(p.id)) && isOwnMandateProposal(p, o.userId)));
}

/**
 * The gives to show, each linked to its proposal only when that is allowed (isOwnMandateProposal and still pending). A give naming any
 * other proposal is shown as a plain give with no proposal (so it can never reject, answer or close that proposal); a give whose own mandate
 * proposal no longer waits is dropped. While the proposals are not read yet, gives stay as they are.
 */
export function linkGives<G extends { proposalId?: string }>(gives: readonly G[], proposals: readonly (ProposalLike & { status?: string })[] | null, userId: string): G[] {
  if (proposals === null) return [...gives];
  const byId = new Map(proposals.map((p) => [p.id, p]));
  const out: G[] = [];
  for (const g of gives) {
    if (!g.proposalId) { out.push(g); continue; }
    const p = byId.get(g.proposalId);
    if (p && (p.status ?? 'pending') === 'pending' && isOwnMandateProposal(p, userId)) { out.push(g); continue; }
    if (p) { const { proposalId: _drop, ...rest } = g; out.push(rest as G); }
  }
  return out;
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
