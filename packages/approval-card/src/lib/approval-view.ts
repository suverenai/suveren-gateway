/**
 * What the approval screen shows for a proposal's arguments — for every tool, the
 * same way (simulation setup S8, generic by design):
 *
 * 1. Without any declaration: arguments labelled from their name, the tool's own
 *    description as a hint, values formatted by type (long text as a block, lists
 *    as lists). The ticket reference and anything secret-looking are not shown.
 * 2. Optionally, per tool (manifest or built-in `approvalView`): a label and a
 *    display kind from a fixed set — `markdown`, `list`, `money`, `profile`,
 *    `profile-limits`, `profile-scope`. The last two show an object of limits or
 *    scope against the profile named in another argument, with the profile's own
 *    names and units, the way the mandate screen does.
 *
 * Purely presentational. What is approved is the proposal itself.
 */
import type { AgentProfile } from '@hap/core';
import { formatLimitValue } from './bound-format';
import { isAttachmentSourceField, formatAttachmentSources, type SourceManifestLike } from './attachment-sources';
import type { IntegrationManifest } from '../types';

export type ApprovalViewKind = 'text' | 'markdown' | 'list' | 'money' | 'profile' | 'profile-version' | 'profile-limits' | 'profile-scope';
export type ApprovalView = Record<string, { label?: string; kind?: ApprovalViewKind; currencyArg?: string; profileArg?: string; note?: string }>;
/** The manifest's arg → executionContext mapping (gateway tool-gating-types.ts ExecutionMappingValue). */
export type ExecutionMappingValue =
  | string
  | { field: string; divisor?: number; transform?: string }
  | Array<{ field: string; divisor?: number; transform?: string }>;
export interface ToolDisplay {
  inputSchema?: Record<string, unknown>;
  approvalView?: ApprovalView;
  /** The manifest's `nonContentArgs`: arguments that are sent but not sealed in the ticket
   *  (HAP v0.8 "what is displayed MUST be what is bound") — shown apart from the sealed rows. */
  nonContentArgs?: string[];
  /** Which args the signed ticket also carries, and as which field (UI spec §14.1 "in the ticket"). */
  executionMapping?: Record<string, ExecutionMappingValue>;
  /** UI spec §15.2/§15.3 — the manifest's `display.aiText`: the name of
   *  this tool's own argument that is text the AI itself wrote (e.g. mail/
   *  gmail's `send_message` -> `"body"`). Shown in its own amber "Text —
   *  written by the AI" box (AiTextBox.tsx), never in the generic arg
   *  table — see `argRows`, which hides it the same way `_attachmentsSealed`
   *  is hidden. */
  aiTextArg?: string;
}

export type RowKind = ApprovalViewKind | 'object';
export interface ArgRow {
  key: string;
  label: string;
  kind: RowKind;
  value: unknown;
  /** The tool's own description of the argument. */
  hint?: string;
  /** money: the currency taken from `currencyArg`. */
  currency?: string;
  /** profile*: the profile id or short name taken from `profileArg` (or the value itself for `profile`). */
  profileRef?: string;
  /** The manifest author's plain explanation of this field (approvalView `note`). */
  note?: string;
}

/** Never shown: the gateway's OWN arguments, never a connector's. `ticket_id` is the gateway's ticket reference (it
 *  writes the real id itself); `_source` is the AI's link to the request (AU10; the Request box shows what it points
 *  to); `_attachmentsSealed` is the gateway's local summary of sealed attachments. The gateway strips or overwrites all
 *  three before the connector runs, so none is ever sent as the AI wrote it. Every other argument is shown, whatever its
 *  name: the card used to hide `password`, `secret`, `signature`, `apiKey`, … while their values still reached the
 *  connector (security review 2026-12, 5a). The gateway now refuses those names for a tool that acts (mcp-server
 *  connector-limits.ts `REFUSED_ACTION_ARG_NAMES`). */
export const HIDDEN_ARG_KEYS: ReadonlySet<string> = new Set(['ticket_id', '_source', '_attachmentsSealed']);

export function humanizeKey(key: string): string {
  const words = key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** `erp__send_quote` → `{ integrationId: 'erp', toolName: 'send_quote' }`. */
export function splitTool(tool: string): { integrationId: string; toolName: string } {
  const sep = tool.indexOf('__');
  if (sep < 0) return { integrationId: '', toolName: tool };
  return { integrationId: tool.slice(0, sep), toolName: tool.slice(sep + 2) };
}

/** "erp · send_quote" — the headline pattern the AU5 approval card uses when
 *  there is no declared display name (manifest `actionLabel` is past tense,
 *  so unusable as a headline — see work-plan.md "Added 2026-10-09"). */
export function toolHeadline(tool: string): string {
  const { integrationId, toolName } = splitTool(tool);
  return integrationId ? `${integrationId} · ${toolName}` : toolName;
}

/** The system's display name for the preview/outcome boxes ("From ERP,
 *  before it runs") — the manifest's own `name`, never a per-connector guess. */
export function systemDisplayName(integrationId: string, manifests: IntegrationManifest[] | undefined): string {
  const manifest = manifests?.find((m) => m.id === integrationId);
  if (manifest?.name) return manifest.name;
  return integrationId ? integrationId.toUpperCase() : 'the system';
}

function inferKind(value: unknown): RowKind {
  if (Array.isArray(value)) return 'list';
  if (value && typeof value === 'object') return 'object';
  if (typeof value === 'string' && (value.includes('\n') || value.length > 120)) return 'markdown';
  return 'text';
}

/**
 * `includeAiText`: the ticket card has no separate AI-text box, so there the
 * AI-authored argument (e.g. an email body) must stay a row — otherwise a sealed
 * body vanished from "Sealed in the ticket" (2026-11-06).
 */
export function argRows(
  args: Record<string, unknown>,
  display?: ToolDisplay,
  opts: { includeAiText?: boolean; part?: 'sealed' | 'unsealed' | 'all' } = {},
): ArgRow[] {
  const part = opts.part ?? 'sealed';
  const nonContent = new Set(display?.nonContentArgs ?? []);
  const view = display?.approvalView ?? {};
  const props = ((display?.inputSchema as { properties?: Record<string, { description?: string }> } | undefined)?.properties) ?? {};
  // Declared order first, then the schema's order, then anything else the call carries.
  const order = [...new Set([...Object.keys(view), ...Object.keys(props), ...Object.keys(args)])];
  const rows: ArgRow[] = [];
  for (const key of order) {
    // UI spec §15.2/§15.3 — the AI-authored-text argument gets its own
    // amber box (AiTextBox.tsx) instead of a row here.
    if (!(key in args) || HIDDEN_ARG_KEYS.has(key) || (!opts.includeAiText && key === display?.aiTextArg)) continue;
    if (part === 'sealed' && nonContent.has(key)) continue;
    if (part === 'unsealed' && !nonContent.has(key)) continue;
    const value = args[key];
    const v = view[key] ?? {};
    const kind: RowKind = v.kind ?? inferKind(value);
    const row: ArgRow = { key, label: v.label ?? humanizeKey(key), kind, value, hint: props[key]?.description };
    if (v.note) row.note = v.note;
    if (kind === 'money' && v.currencyArg && typeof args[v.currencyArg] === 'string') row.currency = args[v.currencyArg] as string;
    if ((kind === 'profile' || kind === 'profile-version') && typeof value === 'string') row.profileRef = value;
    if ((kind === 'profile-limits' || kind === 'profile-scope') && v.profileArg && typeof args[v.profileArg] === 'string') {
      row.profileRef = args[v.profileArg] as string;
    }
    rows.push(row);
  }
  return rows;
}

/** Notes of the declared fields present on this call, in declared order (no duplicates). */
export function fieldNotes(args: Record<string, unknown>, display?: ToolDisplay, exceptKeys: string[] = []): string[] {
  const nonContent = new Set(display?.nonContentArgs ?? []);
  const notes: string[] = [];
  for (const [key, v] of Object.entries(display?.approvalView ?? {})) {
    if (!v.note || !(key in args) || nonContent.has(key) || exceptKeys.includes(key)) continue;
    if (!notes.includes(v.note)) notes.push(v.note);
  }
  return notes;
}

/**
 * UI spec §15.2/§15.3 — the AI-authored-text argument's own value, or
 * `undefined` when this tool declares none (`display.aiTextArg` absent) or
 * the declared argument isn't a (non-empty) string on this particular call.
 * Pure lookup only — the value itself is still sealed (content-binding
 * hashes it like every other bound field); this just says WHERE to show it.
 */
export function aiTextValue(args: Record<string, unknown>, display?: ToolDisplay): string | undefined {
  const key = display?.aiTextArg;
  if (!key) return undefined;
  const value = args[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Label for one execution-context / scope key — read from the profile's
 * scope schema (`displayName`, `description`); the schema's own field, not a
 * guess from the key's shape. Falls back to the plain key when the profile
 * (or this field within it) is unavailable — an old grant, an unknown
 * profile, or a field the schema doesn't declare (`action_type`,
 * `recipient_count`: execution-only, not scope).
 */
export function contextFieldLabel(
  key: string,
  profile: AgentProfile | null | undefined,
): { label: string; hint?: string } {
  const field = profile?.scopeSchema?.fields?.[key];
  return field ? { label: field.displayName ?? key, hint: field.description } : { label: key };
}

export interface FieldLine {
  key: string;
  label: string;
  value: string;
  /** The profile's description of the field. */
  hint?: string;
  /** The key is not defined by the profile — shown, flagged, never hidden. */
  unknown?: boolean;
}

/** An object of limits (bounds) or scope (context), read through the profile's own field definitions. */
export function profileFieldLines(
  value: unknown,
  profile: AgentProfile | null,
  which: 'limits' | 'scope',
  manifests?: SourceManifestLike[],
): FieldLine[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const schema = which === 'limits' ? profile?.boundsSchema : profile?.scopeSchema;
  const fields = (schema?.fields ?? {}) as Record<string, { displayName?: string; description?: string; unit?: string; format?: string }>;
  const order = [...new Set([...(schema?.keyOrder ?? []), ...Object.keys(value as object)])];
  const lines: FieldLine[] = [];
  for (const key of order) {
    if (key === 'profile' || !(key in (value as object))) continue;
    const raw = (value as Record<string, unknown>)[key];
    const f = fields[key];
    const shown = isAttachmentSourceField(f)
      ? (formatAttachmentSources(Array.isArray(raw) ? raw.join(',') : String(raw), manifests) || 'None: text only')
      : Array.isArray(raw) ? raw.join(', ') : String(raw);
    lines.push({
      key,
      label: f?.displayName ?? humanizeKey(key),
      value: which === 'limits' ? formatLimitValue(shown, f?.unit) : shown,
      hint: f?.description,
      unknown: profile ? !f : undefined,
    });
  }
  return lines;
}
