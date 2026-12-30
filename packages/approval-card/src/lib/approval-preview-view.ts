/**
 * Approval-card copy for the preview box and the after-execution outcome box
 * (AU5, work-plan.md "Added 2026-10-09"). Pure and unit-tested — the
 * component only renders what these functions return; it never branches on
 * `PreviewResponse`/`OutcomeResponse` itself.
 *
 * Every branch here keeps to decisions 2–4 in temp/briefs/au3-au5-brief.md:
 * the bound values stay visible and Approve/Reject stay enabled in every
 * fallback (this module never says anything that would justify disabling
 * them); no AI-written text is ever surfaced; a connector's own refusal text
 * is labelled as coming from the system, capped at 500 chars.
 */
import { buildCreationView, diffPreviewBodies, renderPreviewBody, type CreationView, type RenderedPreview } from './preview-render';
import type { OutcomeResponse, PreviewResponse } from '../types';
import { recordChange, type RecordChange } from './record-change';

const MESSAGE_CAP = 500;

function capMessage(msg: string): string {
  return msg.length > MESSAGE_CAP ? `${msg.slice(0, MESSAGE_CAP)}…` : msg;
}

function capitalize(s: string): string {
  return s.length ? s[0].toUpperCase() + s.slice(1) : s;
}

/** AU8 renderer rule — "show when the context was read ('read at 10:42')". */
function formatReadAt(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** R3-1 (text round addendum 2, A1, approved 2026-12-30): the preview box on a colleague's request. */
export const PREVIEW_NOT_THIS_COMPUTER_HEADING = 'Not available on this computer';
/** R3-1 (text round addendum 2, A1, approved 2026-12-30). */
export const PREVIEW_NOT_THIS_COMPUTER_NOTE = 'The records this request uses are on the computer of the person who asked. Showing exactly what will be sent.';

export interface PreviewStaleView {
  heading: string;
  approvedLabel: string;
  currentLabel: string;
  /** Present when something besides the version field itself differs. */
  approvedRendered?: RenderedPreview;
  currentRendered?: RenderedPreview;
  /** Present instead of the two renders when nothing else differs. */
  unchangedNote?: string;
}

export interface PreviewBoxView {
  /** The box heading, e.g. "From ERP, before it runs". */
  heading: string;
  /** One line of lead text — always present, always honest about what this is. */
  note: string;
  /** Present only for status 'ok' with a SINGLE read (the AU3 legacy shape)
   *  that is NOT shown as a change: the record as the system holds it. It is
   *  context, not what runs — the card shows it outside the sealed tile. */
  rendered?: RenderedPreview;
  /** Single read of the record the action changes (`target`), with at least
   *  one bound argument that changes it: old → new. Exclusive with `rendered`. */
  change?: RecordChange;
  /** `rendered` is a record read from a connected system — context beside
   *  what runs, not part of it (false for the gateway's own description of a
   *  proposal, e.g. the mandate a person signs). */
  context?: boolean;
  /** AU8 — present only for status 'ok' with SEVERAL reads (manifest
   *  `preview` is a list); mutually exclusive with `rendered`. */
  creation?: CreationView;
  /** Present only when a version was declared (status 'ok', single read). */
  versionNote?: string;
  /** Present only when the declared version is stale (single read). */
  stale?: PreviewStaleView;
}

/**
 * `systemName` is the integration's display name ("ERP"), already resolved
 * by the caller — this module does no manifest lookups of its own.
 * `toolArgs` (the proposal's own bound args) is needed ONLY for the AU8
 * `reads` shape, to merge the bound values with the declared reads into one
 * view — the single-read (legacy) shape never needs it.
 */
export function previewBoxView(resp: PreviewResponse, systemName: string, toolArgs?: Record<string, unknown>): PreviewBoxView {
  switch (resp.status) {
    case 'none':
      if (resp.reason === 'no_target') {
        return {
          heading: 'Nothing to read beforehand',
          note: `This action does not refer to an existing record — nothing to read beforehand. Showing exactly what will be sent to ${systemName}.`,
        };
      }
      return {
        heading: 'No preview declared',
        note: `No preview declared for this tool — showing exactly what will be sent to ${systemName}.`,
      };

    case 'unavailable':
      // R3-1: a colleague's request. The records are on the owner's computer; this gateway read nothing, so the card shows only
      // what is bound. Never "Now (from X)", "Unchanged in X" or "You approve revision N" from this computer's connector.
      if (resp.reason === 'not_this_computer') {
        return { heading: PREVIEW_NOT_THIS_COMPUTER_HEADING, note: PREVIEW_NOT_THIS_COMPUTER_NOTE };
      }
      if (resp.reason === 'no_connector') {
        return {
          heading: 'Preview not available',
          note: 'Preview not available on this gateway.',
        };
      }
      return {
        heading: 'Preview not available',
        note: resp.message
          ? `Preview not available — ${capMessage(resp.message)}`
          : 'Preview not available.',
      };

    case 'refused':
      return {
        heading: `Refused by ${systemName}`,
        note: resp.message ? capMessage(resp.message) : `${systemName} refused to answer.`,
      };

    case 'not_found':
      return {
        heading: 'Not found in your system',
        note: resp.message
          ? `Not found in your system — ${capMessage(resp.message)}`
          : 'Not found in your system.',
      };

    case 'ok': {
      // AU8 — several reads: distinguished from the legacy single-read "ok"
      // by `reads` (never both on the same response). The combined view
      // replaces the separate "What will be sent" box entirely, so the bound
      // values never need to be shown twice.
      if ('reads' in resp) {
        const creation = buildCreationView(toolArgs ?? {}, resp.reads, resp.display, { readAt: resp.readAt });
        // The box holds the AI's proposal (sealed) and, where a read
        // resolved, values from the system. The "read by the gateway" note
        // speaks ONLY about the latter — and is absent when there are none,
        // so sealed values never look as if the gateway had read them.
        return {
          heading: `What will be ${resp.display?.verb ?? 'created'} in ${systemName}`,
          note: hasSystemValues(creation)
            ? `Values marked from the system were read by the gateway, not by the AI — read at ${formatReadAt(resp.readAt)}.`
            : '',
          creation,
          // The same sentence as a single read's: the version is approved, not a row.
          ...(creation.version ? { versionNote: `You approve ${creation.version.field} ${creation.version.approved}; if it changes, ${systemName} refuses it.` } : {}),
        };
      }

      // The read IS the record this action changes: show the change, not the record.
      const change = resp.target && toolArgs
        ? recordChange(resp.body, toolArgs, { fields: resp.fields, exclude: [resp.versionArg ?? resp.version?.field].filter((k): k is string => !!k) })
        : null;
      const view: PreviewBoxView = change
        ? {
            heading: `What will be changed in ${systemName}`,
            note: `Now: read by the gateway with ${resp.tool} when you opened this card — the AI is not involved. New: exactly what runs.`,
            change,
          }
        : {
            heading: `From ${systemName}, before it runs`,
            note: `Read by the gateway with ${resp.tool} when you opened this card — the AI is not involved.`,
            rendered: renderPreviewBody(resp.body, { fields: resp.fields }),
            ...(resp.describesProposal ? {} : { context: true }),
          };
      const version = resp.version;
      if (version) {
        view.versionNote = `You approve ${version.field} ${version.approved}; if it changes, ${systemName} refuses it.`;
        if (version.stale) {
          const diff = diffPreviewBodies(resp.body, version.currentBody, {
            fields: resp.fields,
            excludeKey: version.field,
          });
          view.stale = {
            heading: `A newer ${version.field} exists (${version.current})`,
            approvedLabel: `${capitalize(version.field)} ${version.approved}`,
            currentLabel: `${capitalize(version.field)} ${version.current}`,
            ...(diff.unchanged
              ? { unchangedNote: 'No visible change in the fields.' }
              : { approvedRendered: diff.approved, currentRendered: diff.current }),
          };
        }
      }
      return view;
    }
  }
}

export interface OutcomeBoxView {
  heading: string;
  note: string;
}

/**
 * Only non-null when there is something to say BEYOND the AS's own status —
 * i.e. the connector refused the action after approval, or the record
 * changed underneath it (AU4). `'none'`/`'intent'`/`'done'` return null:
 * nothing here contradicts what the rest of the card already shows.
 */
export function outcomeBoxView(outcome: OutcomeResponse, systemName: string): OutcomeBoxView | null {
  if (outcome.state === 'intent' && outcome.unknown) {
    // started, then the gateway stopped before it wrote how it ended (re-check R2 F2)
    return {
      heading: 'Outcome unknown', // approved 2026-12-30 (text-round addendum 2, E7 A)
      note: `Your gateway started this and then stopped, so it does not know whether it was done. Check in ${systemName} before you ask the AI again.`, // approved 2026-12-30 (addendum 2, E7 A)
    };
  }
  if (outcome.state !== 'failed') return null;
  const detail = outcome.detail ? capMessage(outcome.detail) : undefined;

  if (outcome.outcome === 'changed') {
    return {
      heading: 'Changed since your approval',
      note: `The record changed in ${systemName} since you approved it — nothing was done. Ask the AI to request it again.`,
    };
  }

  if (outcome.outcome === 'not_run' && outcome.cause === 'stopped') {
    // the gateway stopped between the ticket and the run, and did not run it afterwards (re-check R2 F2)
    return {
      heading: 'Not run', // approved 2026-12-23
      note: 'Approved, but your gateway stopped before it ran this. Nothing was done. Ask the AI to request it again.', // approved 2026-12-30 (addendum 2, E6 A)
    };
  }

  if (outcome.outcome === 'not_run') {
    // this gateway's own last guard: the connector refused nothing (the one cause today: the approver is no longer on the team's member list)
    return {
      heading: 'Not run', // approved 2026-12-23
      note: "Approved, but your gateway did not run it: the person who approved is no longer on your team's member list. Nothing was done. Ask the AI to request it again.", // approved 2026-12-23
    };
  }

  return {
    heading: `Refused by ${systemName}`,
    note: `${systemName} refused it${detail ? `: ${detail}` : ''} — nothing was done. Ask the AI to request it again.`,
  };
}


/**
 * Whether the card shows the bound values OPEN, as "What will be sent", rather
 * than folded under "Details". Only a working preview (`ok`, `stale`) may push
 * the bound values into the fold — it already shows the record from the system.
 * Without one (no preview declared, unavailable, not found) the bound values ARE
 * the content the person approves: hiding them would hide the action itself
 * (found 2026-10-10 on a Gmail send: the email text sat folded under Details).
 * While the preview is still loading the answer is not known yet: folded.
 */
export function boundValuesOpen(tone: string | null, view?: PreviewBoxView): boolean {
  // A single read shown as a record (not as a change) shows the system's
  // record, not what runs: the bound values must be open beside it.
  if (view?.context) return true;
  return tone !== null && tone !== 'loading' && tone !== 'ok' && tone !== 'stale';
}

/** True when the creation view shows at least one value the gateway READ
 *  (a resolved identity, a Now column, a system cell in a table, or an own
 *  read section) — not merely the proposal's own sealed values. */
export function hasSystemValues(view: CreationView): boolean {
  if (view.sections.length > 0) return true;
  return view.rows.some((r) => {
    if (r.kind === 'identity') return !!r.identity.name;
    if (r.kind === 'compare') return r.lines.some((l) => l.now !== '—');
    if (r.kind === 'table') return r.table.rows.some((row) => row.cells.some((c) => !c.sealed && c.value !== '—' && c.value !== ''));
    return false;
  });
}

/**
 * The sealed tile's heading. Over a Now → New table the person approves a
 * change, not a finished object: "You approve this change" (maintainer,
 * 2026-11-11). Every other card keeps its heading.
 */
export function sealedTileHeading(view: PreviewBoxView | undefined, isMandate: boolean): string {
  if (isMandate) return 'You sign this';
  const showsChange = !!view?.change || !!view?.creation?.rows.some((r) => r.kind === 'compare');
  return showsChange ? 'You approve this change' : 'Runs exactly as shown';
}
