/**
 * The approval panel that opens by itself — the pure rules, shared by every host (the gateway page's
 * ApprovalPanelHost and the phone app's request panel). No React, no DOM, no fetching; the host feeds
 * these functions and renders the answer. Moved here from apps/ui/src/lib/approval-panel.ts (which
 * re-exports them) so the gateway and the phone open, move and settle approvals by the same rules.
 *
 * Words used here:
 *   - "For me": the approvals waiting for THIS person.
 *   - "typing": the person is in a form or dialog right now. Nothing slides over it.
 *   - "owed": an approval arrived while the person was typing; the panel opens
 *     the moment they are done.
 */
import { nextAfter } from './approval-flow';

// ─── Which approvals open the panel, and when ───

export interface PanelState {
  open: boolean;
  /** Ids the person has already been shown (or had the chance to be). A new id is an arrival. */
  knownIds: string[];
  /** An arrival was held back because the person was typing. */
  owed: boolean;
}
export const INITIAL_PANEL: PanelState = { open: false, knownIds: [], owed: false };

export interface PanelInput {
  /** The "For me" queue, oldest first. */
  ids: string[];
  /** The queue and the setting have answered. Before that, nothing happens. */
  loaded: boolean;
  /** The gateway's setting; null = unknown, which never opens anything by itself. */
  autoOpen: boolean | null;
  typing: boolean;
  /** The Approvals page itself is showing the queue — the panel would only repeat it. */
  onApprovalsPage: boolean;
  /** A decision's result is still on screen in the panel — do not close it under the person. */
  hold: boolean;
}

/** Called whenever an input changes; returns the next state. */
export function reconcilePanel(prev: PanelState, input: PanelInput): PanelState {
  if (!input.loaded) return prev;
  const { ids } = input;
  if (input.onApprovalsPage) {
    // The page lists them: seen — nothing slides in by itself here, and leaving the page later does not make
    // them arrivals. A panel the person opened (by clicking a row) stays as it is.
    if (ids.length === 0 && !input.hold) return { open: false, knownIds: [], owed: false };
    return { open: prev.open, knownIds: ids, owed: false };
  }
  if (ids.length === 0) {
    return input.hold ? { ...prev, knownIds: [], owed: false } : { open: false, knownIds: [], owed: false };
  }
  const known = new Set(prev.knownIds);
  const arrival = ids.some((id) => !known.has(id));
  let { open, owed } = prev;
  if (input.autoOpen !== true) {
    owed = false;
  } else if (arrival || owed) {
    if (input.typing) owed = true;
    else { open = true; owed = false; }
  }
  return { open, knownIds: ids, owed };
}

/**
 * The person went to another page (icon rail, a link). An open panel goes away and the approval stays in the strip, unless the page is
 * the Approvals page itself: that page IS the place for approvals, so the card the person is looking at (maybe with an unlock
 * password half typed) must not be taken away from under them — the panel stays open there, as it does when opened from a row.
 */
export function panelAfterNavigation(prev: PanelState, arrived: { onApprovalsPage: boolean }): PanelState {
  return prev.open && !arrived.onApprovalsPage ? { ...prev, open: false } : prev;
}

/** Which of panel / "N approvals waiting — Open" bar / edge strip is on screen. */
export interface PanelChrome { panel: boolean; bar: boolean; strip: boolean }

export function panelChrome(args: { count: number; open: boolean; typing: boolean; onApprovalsPage: boolean; hold: boolean }): PanelChrome {
  const { count, open, typing, onApprovalsPage, hold } = args;
  if (count === 0 && !hold) return { panel: false, bar: false, strip: false };
  // On the Approvals page the list is the page: no strip or bar, but the panel shows once a row was clicked.
  if (onApprovalsPage) return { panel: open, bar: false, strip: false };
  // The bar and the strip only exist for approvals that still wait; the last result alone (hold) keeps just the panel.
  return { panel: open, bar: count > 0 && typing && !open, strip: count > 0 && !open && !typing };
}

// ─── Moving between the waiting approvals ───

/** The id to show: the current one if it is still waiting, else the first. null when nothing waits. */
export function resolveCurrent(ids: readonly string[], currentId: string | null): string | null {
  if (currentId && ids.includes(currentId)) return currentId;
  return ids[0] ?? null;
}

/** "1 of N" (1-based). */
export function positionOf(ids: readonly string[], currentId: string | null): { index: number; total: number } | null {
  if (!currentId) return null;
  const at = ids.indexOf(currentId);
  return at < 0 ? null : { index: at + 1, total: ids.length };
}

/** Previous / Next. null at either end. */
export function neighbour(ids: readonly string[], currentId: string | null, step: -1 | 1): string | null {
  if (!currentId) return null;
  const at = ids.indexOf(currentId);
  if (at < 0) return null;
  return ids[at + step] ?? null;
}

/**
 * After the gateway answered a decision: what the panel does once the result has been shown.
 * `next` = open that approval; null = nothing is left, the panel slides out completely.
 */
export function afterDecision(idsBefore: readonly string[], decidedId: string): { next: string | null } {
  return { next: nextAfter(idsBefore, decidedId) };
}

/** How long the result (Approved / Rejected) stays on the card before the next one opens. */
export const RESULT_SHOW_MS = 1500;
/** The slide takes this long; content stays mounted until it has gone. */
export const SLIDE_MS = 380;

/** The word under the strip's count: "Auto off" when new approvals do not open by themselves. */
export function stripAutoLabel(autoOpen: boolean | null): string {
  return autoOpen === true ? '' : 'Auto off';
}
