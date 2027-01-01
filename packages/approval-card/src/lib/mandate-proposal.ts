/**
 * The setup / create_mandate approval card (UI spec §17.3, mandate proposals):
 * which parts of the gateway's `describe_mandate_proposal` preview move out of
 * the sealed tile — the intent and the mode get their own prominent blocks, the
 * proposal's own bookkeeping (proposal, profile version, workspace) goes to
 * "Technical details", the delegation checks to "Proposed through". Driven by
 * the preview's field names only; no per-profile code.
 */
import { COMMITMENT_LABEL, COMMITMENT_REVIEW, COMMITMENT_AUTOMATIC, COMMITMENT_REVIEW_ABOVE_LIMIT } from './commitment-words';
import { S13 } from '../mandate-screens/texts';
import { cutText, shownText } from './shown-text';
import type { Summary } from './approval-summary';

export const CREATE_MANDATE_TOOL = 'setup__create_mandate';
export const CHANGE_MANDATE_TOOL = 'setup__change_mandate';

/** Preview fields that leave the tile (each has another place on the card). */
// `title` is left out of the preview rows and shown after "Applies to" (§17.3 pt 6 order).
export const MANDATE_TILE_OMIT = ['proposal', 'profile_version', 'workspace', 'mode', 'intent', 'checks', 'title'] as const;

export interface ModeView { label: string; title: string; text: string }

/** The commitment block, in the words of the manual mandate screen (lib/commitment-words.ts). */
export function modeView(mode: unknown): ModeView | null {
  if (typeof mode !== 'string' || !mode.trim()) return null;
  switch (mode.trim()) {
    case 'review':
      return { label: COMMITMENT_LABEL, ...COMMITMENT_REVIEW };
    case 'automatic':
      return { label: COMMITMENT_LABEL, ...COMMITMENT_AUTOMATIC };
    case 'review_above_cap':
      return { label: COMMITMENT_LABEL, ...COMMITMENT_REVIEW_ABOVE_LIMIT };
    default:
      return { label: COMMITMENT_LABEL, title: mode.trim(), text: '' };
  }
}

export interface MandatePreviewParts {
  intent?: string;
  mode?: string;
  proposal?: string;
  profileVersion?: string;
  workspace?: string;
  title?: string;
  checks: string[];
}

/** The parts the card pulls out of a resolved preview's structured body. */
export function mandatePreviewParts(structured: Record<string, unknown> | undefined): MandatePreviewParts {
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  return {
    intent: str(structured?.intent),
    mode: str(structured?.mode),
    proposal: str(structured?.proposal),
    profileVersion: str(structured?.profile_version),
    workspace: str(structured?.workspace),
    title: str(structured?.title),
    checks: Array.isArray(structured?.checks) ? (structured!.checks as unknown[]).filter((c): c is string => typeof c === 'string' && c.trim() !== '') : [],
  };
}

/** The one-line "Technical details" summary: "New mandate · Sales · sales 0.4" (the workspace is in the tile as "Applies to"). */
export function mandateTechnicalLine(p: MandatePreviewParts): string {
  return [p.proposal, p.profileVersion].filter(Boolean).join(' · ') || 'new mandate';
}

/** The label of a mandate's own title where it stands beside a headline. */
export const MANDATE_TITLE_LABEL = 'Title';

export function isMandateTool(tool: string): boolean {
  return tool === CREATE_MANDATE_TOOL || tool === CHANGE_MANDATE_TOOL;
}

/** "New mandate for Email"; "New mandate" while the area is not known. */
export function newMandateHeadline(area: string | null): string {
  return area ? `New mandate for ${area}` : 'New mandate';
}
/** "Change the mandate for Email", as the give screens say it. */
export function changeMandateHeadline(area: string | null): string {
  return area ? S13.changeTitle(area) : 'Change a mandate';
}

/** A title worth a line of its own: cleaned, cut, and not a repetition of the area or of the name the gateway gives a mandate without a title. */
export function ownMandateTitle(title: unknown, area: string | null, max = TITLE_MAX): string | undefined {
  const t = typeof title === 'string' ? shownText(title) : '';
  if (!t || (area !== null && [area, untitledMandate(area)].some((x) => x.toLowerCase() === t.toLowerCase()))) return undefined;
  return cutText(t, max);
}
const TITLE_MAX = 140;
/** The longest title the gateway keeps: the person's own is never cut on a change card, which shows it nowhere else. */
const OWN_TITLE_MAX = 200;
/** The title the gateway gives a mandate the AI proposed without one (control-plane mandate-ceremony.ts `planMandate`). */
export function untitledMandate(area: string): string { return `${area} (proposed by AI)`; }

/**
 * A mandate proposal as a headline: the action and the area, nothing else. A new mandate's title is the AI's text; a changed mandate
 * keeps the title the person gave it (the gateway reads it from the signed mandate, the AI cannot send one).
 */
export function mandateSummary(tool: string, args: object | null | undefined, area: string | null): Summary {
  const a = args as Record<string, unknown> | null | undefined;
  if (tool === CHANGE_MANDATE_TOOL) {
    const title = ownMandateTitle(a?.mandate_title, area, OWN_TITLE_MAX);
    return { headline: changeMandateHeadline(area), ...(title ? { title } : {}) };
  }
  const aiText = ownMandateTitle(a?.title, area);
  return { headline: newMandateHeadline(area), ...(aiText ? { aiText } : {}) };
}

/** The area a mandate proposal is about: the profile it targets, else the profile it rides on. */
export function mandateTargetProfile(args: object | null | undefined, fallbackProfileId: string): string {
  const t = (args as Record<string, unknown> | null | undefined)?.profile;
  return typeof t === 'string' && t ? t : fallbackProfileId;
}

/**
 * The mandate proposal's preview without the limits listed in `labels` (the
 * profile's displayNames of limits not shown outside simulation — see
 * simulation-only-limits.ts). The preview lists limits by those names. A copy;
 * the proposal itself, and what is signed, are unchanged.
 */
export function omitLimitLabels<T>(resp: T, labels: ReadonlySet<string>): T {
  if (labels.size === 0 || !resp || typeof resp !== 'object') return resp;
  const r = resp as { status?: string; body?: { structured?: Record<string, unknown> } };
  const limits = r.status === 'ok' ? r.body?.structured?.limits : undefined;
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) return resp;
  const kept = Object.fromEntries(Object.entries(limits as Record<string, unknown>).filter(([k]) => !labels.has(k)));
  return { ...r, body: { ...r.body, structured: { ...r.body!.structured, limits: kept } } } as T;
}
