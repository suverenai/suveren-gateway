/**
 * Manifest Loader — reads integration manifests from disk.
 *
 * Reads content/integrations/index.json, loads each manifest JSON.
 * Pattern follows profile-loader.ts.
 *
 * Configurable via SUVEREN_MANIFESTS_DIR env var (defaults to
 * ../../../../content/integrations relative to this file — the repo's
 * checked-in manifest directory). Kept intentionally separate from
 * SUVEREN_INTEGRATIONS_DIR, which is the runtime install target for
 * downstream MCP npm packages — pointing that at the manifest dir used
 * to leak package.json + node_modules/ into the repo.
 */

import { MAX_RESULT_BYTES_DECLARED } from './connector-limits';
import { bundledPaths } from './bundle-paths';
import { underItPolicy } from './registry-check';
import { TIME_TRANSFORMS } from '@hap/core/execution-mapping';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getProfile } from '@hap/core';
import {
  MAX_PREVIEW_READS,
  MAX_RECORD_KEY_STEPS,
  MAX_CHECKS_PER_TOOL,
  CHECK_STATUSES,
  type CheckStatus,
  type NetworkDeclaration,
  type ProfileToolGating,
  type ToolPreviewConfig,
  type ManifestContext,
  type FieldPathParse,
  type ManifestDocuments,
  type AttachmentTransportConfig,
  type ManifestValues,
  type MessageVerb,
  type ReportDeclaration,
  LIST_TRANSFORMS,
  MAPPING_ITEM_FORMATS,
} from './tool-gating-types';
import { GATEWAY_OWNED_ARGS } from './sealed-args';
import { SETTING_FORMATS } from './setting-args';
import { uncoveredReadSwitchReason, type BoundsSchemaLike } from './read-gate';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface ManifestCredentialField {
  key: string;
  label: string;
  type: 'text' | 'password';
  placeholder?: string;
  optional?: boolean;
  /** One line under the field in the connector's settings: what the value is for. */
  hint?: string;
  /**
   * The value's format, checked when it is saved (control-plane) and again when a call uses it
   * (setting-args.ts). `text` fields only. See `SETTING_FORMATS`.
   */
  format?: string;
}

export interface ManifestOAuthConfig {
  authUrl: string;
  tokenUrl: string;
  scopes: string[];
  credentialKeys: Record<string, string>;
  tokenStorage: string;
  extraParams?: Record<string, string>;
  /** Optional token revocation endpoint (RFC 7009), called on sign-out. */
  revokeUrl?: string;
  /**
   * Optional: this connector shares ONE sign-in with every other connector that
   * declares the same `signInGroup.id` (e.g. Gmail and Google Calendar are one
   * Google account). Declared explicitly — never inferred from authUrl or
   * clientId. See `invalidSignInGroupReason` for what a group's members must
   * agree on, and docs/development.md ("Shared sign-in groups").
   */
  signInGroup?: { id: string; name: string };
  /**
   * Optional: this sign-in applies ONLY while one data-source option is chosen
   * (e.g. Email signs in with Google only for its Gmail option, never for the
   * test mailbox). `mode` is a key of `modeLabels`; `adapter` is required when
   * that mode is adapter-keyed and names one of its adapters. Without it the
   * sign-in always applies. See `invalidOAuthForOptionReason`.
   */
  forOption?: { mode: string; adapter?: string };
}

/**
 * Declares how to discover valid values for a context-scope field by
 * querying the connected service. Consumed by the wizard-only endpoint
 * GET /integrations/:id/discover/:field on the control plane — not
 * agent-reachable. See doc/hap-scope-discovery-proposal.md.
 */
export interface ManifestContextDiscovery {
  baseUrl: string;
  endpoint: string;
  /** Currently only "bearer" is supported — token from the integration's vault credential. */
  auth: 'bearer';
  /** Vault credential field holding the bearer (or refresh token to exchange). Defaults to oauth.tokenStorage. */
  credential?: string;
  /** Dotted path to the array in the response (e.g. "items"). */
  responsePath: string;
  /** Key on each array element for the option value. */
  valueField: string;
  /** Key for the human-readable label. */
  labelField: string;
  /** Optional extras surfaced to the wizard UI for each option (e.g. access role, timezone). */
  extraFields?: Record<string, string>;
}

/**
 * This connector takes over a connector that is no longer offered. On the
 * next sign-in the gateway moves what an install had for `id` (its credentials,
 * its place in the registry, its read window) to this connector and applies `set`
 * to the credential fields (e.g. choosing the data source the old connector
 * stood for). See docs/development.md ("Replacing a connector").
 */
export interface ManifestReplaces { id: string; set?: Record<string, string> }

export interface ModeOption { label?: string; explanation?: string; fields?: string[] }

/**
 * The manifest format this gateway writes and reads: the string "1" (protocol 0.8, *Tool-Gating Manifests*: `manifestVersion`).
 * A manifest without the field MUST be read as "1"; any value this gateway does not read is refused. A gateway release reads
 * the current version and the one before it (no earlier version exists yet, so for now only "1").
 */
export const MANIFEST_VERSION = '1';
export const MANIFEST_VERSIONS_READ: readonly string[] = [MANIFEST_VERSION];

/** The version a manifest declares: its `manifestVersion`, or "1" when it has none. */
export function declaredManifestVersion(manifest: { manifestVersion?: unknown }): unknown {
  return manifest.manifestVersion === undefined ? MANIFEST_VERSION : manifest.manifestVersion;
}

/** Why a manifest's `manifestVersion` is refused, or null when it is one this gateway reads (an absent field reads as "1"). */
export function manifestVersionReason(manifest: { manifestVersion?: unknown }): string | null {
  const v = declaredManifestVersion(manifest);
  if (typeof v === 'string' && MANIFEST_VERSIONS_READ.includes(v)) return null;
  const reads = MANIFEST_VERSIONS_READ.map((x) => JSON.stringify(x)).join(', ');
  const plural = MANIFEST_VERSIONS_READ.length === 1 ? 'version' : 'versions';
  return `"manifestVersion" is ${JSON.stringify(v)}, which this gateway does not read. It reads manifest ${plural} ${reads}`;
}

export interface IntegrationManifest {
  /** The manifest format (see MANIFEST_VERSION), a string. Absent reads as "1". */
  manifestVersion?: string;
  id: string;
  name: string;
  /**
   * Starter text for the intent of a mandate for this integration — what a
   * person would typically want the agent to know here. The gateway UI seeds the
   * intent with it; the person edits it and signs their own words. Protocol 0.7:
   * profiles MUST NOT define the intent prompt; manifests MAY give this hint.
   */
  intentHint?: string;
  version: string;
  description: string;
  icon: string;
  profile: string;
  mcp: {
    command: string;
    args: string[];
    env?: Record<string, string>;
    /** Names of gateway environment variables this connector reads (e.g. a
     *  seed file the operator sets). Everything else is withheld — see
     *  connector-env.ts. */
    passEnv?: string[];
  };
  credentials: {
    fields: ManifestCredentialField[];
    envMapping: Record<string, string>;
  };
  oauth: ManifestOAuthConfig | null;
  /** Connectors this one replaces (see `ManifestReplaces`). */
  replaces?: ManifestReplaces[];
  /**
   * The connector CAN answer from a simulated system: `field` is the credential
   * field holding the mode, `default` the mode when it is unset. Two consumers:
   *   1. Display — the UI badges a simulated connector (per its current
   *      credential value) so a forgotten switch after go-live is never silent.
   *   2. Enforcement — gateway-wide simulation mode (SUVEREN_SIMULATION=1, see
   *      simulation-mode.ts) refuses to START (or keep running) any connector
   *      whose CURRENT setting is not the simulated one — no entry here at
   *      all, OR one that has an entry but is currently SET to a real mode
   *      (e.g. ERP's mode=live) — exactly like any other real system.
   * Absent simulation mode, the gateway's checks and tickets are identical in
   * both modes — this field alone changes nothing.
   */
  simulation?: { field: string; default: string } | null;
  /**
   * Display labels for THIS connector's current mode, shown on the
   * Integrations card as "<name> · <label>" (e.g. "ERP · Built-in", "ERP ·
   * Test data") — never derived from the connector's name or id in code.
   * Keyed by the `simulation.field` value: a plain string applies to that
   * mode regardless of adapter (e.g. `{ "simulation": "Test mailbox" }`); an
   * object is keyed by the ADAPTER setting's value (see `adapterField`) for
   * a mode that has more than one real backend (e.g.
   * `{ "live": { "local": "Built-in" } }` — ERP/CRM's own invoicing/CRM data
   * via the "local" adapter). Only meaningful alongside `simulation` — the
   * mode value it's keyed by comes from that same field.
   */
  modeLabels?: Record<string, string | Record<string, string>> | null;
  /** A short note per mode, same shape as `modeLabels` — shown under the card title. */
  modeNotes?: IntegrationManifest['modeLabels'];
  /**
   * The mode CHOICE the Integrations card offers (radio cards, one per entry
   * of `modeLabels`). Same keys as `modeLabels`: a mode with a plain-string
   * label maps to ONE option object; a mode with an adapter-keyed label maps
   * adapter value → option object. Every key is optional:
   *   - `label`       the option's name on the choice (default: its modeLabels entry);
   *   - `explanation` the line under it (default: generic wording by simulated / real);
   *   - `fields`      credential-field keys needed ONLY by this option — shown
   *                   (and required) only while it is chosen, e.g. erp.json's
   *                   `companyFile` for live/local. All other optional fields
   *                   fold into "Advanced".
   * A new real option (e.g. an external CRM) is a modeLabels entry + a
   * modeOptions entry + an adapter — no UI change.
   */
  modeOptions?: Record<string, ModeOption | Record<string, ModeOption>> | null;
  /**
   * Credential field holding which adapter backs a non-simulated mode (e.g.
   * erp.json's `liveAdapter`, env `ERP_LIVE_ADAPTER`). Required whenever
   * `modeLabels` has an adapter-keyed (object) entry — see `modeLabels`.
   */
  adapterField?: string;
  /** npm package to install on-demand for this connector (e.g. "@humanagencyp/crm-mcp"). */
  npmPackage?: string;
  /**
   * The EXACT version of `npmPackage` this manifest is tested against and
   * vouches for — e.g. "0.3.3". Required whenever `npmPackage` is set.
   *
   * A gateway release ships a tested SET of connector versions, the same way
   * it ships a tested set of bundled profiles: nobody auto-pulls "latest" and
   * gets a connector nobody here has run. `ensureInstalled` in
   * integration-manager.ts brings the installed package to this exact
   * version (older OR newer) before the connector starts, and refuses to
   * start it if that install fails — never silently keeping a version the
   * manifest does not vouch for.
   *
   * Must be an EXACT semver: no ranges ("^1.2.3", "~1.2.0"), no dist-tags
   * ("latest", "next"), no git/URL/file specs. `isExactSemver` (below)
   * is the single definition of "valid"; `loadManifests` refuses the whole
   * manifest, named, if this is missing or fails it.
   */
  npmVersion?: string;
  personalDefault?: boolean;
  toolGating: ProfileToolGating;
  setupHint?: string;
  /** Optional per-context-field discovery config (wizard-only). */
  contextDiscovery?: Record<string, ManifestContextDiscovery>;
  /** AU10 — request/history card reads (doc/au10-request-context.md §2). */
  context?: ManifestContext;
  /**
   * Document kinds THIS connector can hand the gateway by reference — e.g.
   * the ERP's `invoice-pdf`/`credit-note-pdf` (suveren-invoicing-plan.md
   * §6/§7). See tool-gating-types.ts `DocumentSourceConfig`. Every declared
   * `tool` must be `internal: true` on this SAME manifest's `toolGating`
   * (checked at load time — `invalidManifestDocumentsReason`).
   */
  documents?: ManifestDocuments;
  /**
   * The connector's own status check: a tool the gateway calls (no
   * arguments) to learn whether the connector can do its work right now —
   * e.g. Files reporting that the computer does not let it use its shared
   * folder. The answer's `structuredContent.problem` is a sentence for a
   * person, in the connector's own words, or absent/empty when all is well.
   * The connector card and the dashboard show that sentence as the
   * connector's words, never as AI text. Called after the connector starts
   * and when the UI asks for status (IntegrationManager.refreshStatusChecks).
   * The named tool must be `internal: true` on this SAME manifest's
   * `toolGating`, so the AI never sees or calls it (checked at load time —
   * `invalidManifestStatusReason`).
   */
  status?: { tool: string };
  /**
   * True for a connector that touches only this computer: its own store and a
   * local folder, no outside system. It is not a "real system", so it runs in
   * simulation mode too (IntegrationManager.isSimulationSafe) and has no
   * simulated mode of its own, so it runs when simulation mode is off as well.
   */
  localOnly?: boolean;
  /**
   * How THIS connector receives attachment bytes on an outgoing message —
   * see tool-gating-types.ts `AttachmentTransportConfig`. Declared once per
   * connector; a tool opts in by setting its own override's
   * `attachmentsArg` (checked at load time that the two agree).
   */
  attachments?: AttachmentTransportConfig;
  /**
   * Value kinds THIS connector can hand the gateway to insert into another
   * action's own text — e.g. Mollie's `payment-link` (suveren-invoicing-
   * plan.md §5/§7). See tool-gating-types.ts `InsertValueSourceConfig`.
   */
  values?: ManifestValues;
  /**
   * D3 (R5) — outside hosts this connector calls, per mode. See tool-gating-
   * types.ts `NetworkDeclaration`. Display only: shown on the connector's
   * settings; the gateway does not proxy or police the call.
   */
  network?: NetworkDeclaration[];
  /**
   * Words for a shared (cumulative) limit's sentences, keyed by the bound's key
   * in the profile: `noun` is what is counted, plural ("emails"), and
   * `pastParticiple` what did not happen ("sent"). They live HERE, not in the
   * profile — a published profile is hashed into signed mandates, so editing it
   * would force re-signing. Display only: the UI reads them to say "Not sent.
   * The daily limit is used up: 5 of 5 emails today." Absent → plainer words.
   */
  limitWords?: Record<string, { noun: string; pastParticiple: string }>;
  /**
   * This connector's records can be shown and checked in a report — see
   * tool-gating-types.ts `ReportDeclaration`. Checked at load time
   * (`invalidManifestReportReason`, and unique `system` / one `cases`).
   */
  report?: ReportDeclaration;
}

interface ManifestIndex {
  integrations: Record<string, string>;
}

// ─── npmVersion pin validation ──────────────────────────────────────────────

/**
 * An exact semver only — no ranges, no build-metadata-as-range tricks, no
 * dist-tags, no git/URL/file specs. Anything `npm install <pkg>@<this>` could
 * resolve to something OTHER than one specific published version is rejected:
 * the whole point of the pin is that every gateway release installs the exact
 * bytes it was tested against.
 */
const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function isExactSemver(value: unknown): value is string {
  return typeof value === 'string' && EXACT_SEMVER_RE.test(value);
}

/**
 * Returns a human-readable refusal reason if `manifest`'s npm pin is invalid,
 * or null if it's fine (including "no npmPackage at all" — nothing to pin).
 * Shared by the loader (refuses the manifest) and the lint test (fails CI) so
 * the two can never disagree about what counts as a valid pin.
 */
export function invalidNpmPinReason(
  manifest: Pick<IntegrationManifest, 'npmPackage' | 'npmVersion'>,
): string | null {
  if (!manifest.npmPackage) return null;
  if (manifest.npmVersion === undefined) {
    return `npmPackage "${manifest.npmPackage}" is set but npmVersion is missing — every connector manifest must pin an exact tested version`;
  }
  if (!isExactSemver(manifest.npmVersion)) {
    return `npmVersion ${JSON.stringify(manifest.npmVersion)} for "${manifest.npmPackage}" is not an exact semver (e.g. "1.2.3") — ranges, dist-tags like "latest", git specs, URLs, and file paths are not allowed`;
  }
  return null;
}

// ─── AU3 preview shape validation ──────────────────────────────────────────

/**
 * Checks ONE read config — the legacy object shape (`idx === null`, label
 * "preview") or one element of an AU8 list (`idx` is its index, label
 * "preview[idx]"). `forEach`/`attach` are AU8-only but shape-checked the
 * same way regardless — an object preview with a stray `forEach` is just as
 * malformed as a list entry missing `tool`.
 */
function invalidReadConfigReason(toolName: string, idx: number | null, entry: unknown): string | null {
  const label = idx === null ? `override "${toolName}".preview` : `override "${toolName}".preview[${idx}]`;
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    return `${label} must be an object`;
  }
  const p = entry as Record<string, unknown>;
  if (typeof p.tool !== 'string' || p.tool.length === 0) {
    return `${label}.tool must be a non-empty string`;
  }
  if (p.args === undefined || p.args === null || typeof p.args !== 'object' || Array.isArray(p.args)) {
    return `${label}.args must be an object mapping preview-tool arg names to action arg names`;
  }
  for (const [argName, source] of Object.entries(p.args as Record<string, unknown>)) {
    if (typeof source !== 'string' || source.length === 0) {
      return `${label}.args.${argName} must name a non-empty source argument (string)`;
    }
  }
  if (p.forEach !== undefined && (typeof p.forEach !== 'string' || p.forEach.length === 0)) {
    return `${label}.forEach must be a non-empty string naming an action argument`;
  }
  if (p.attach !== undefined && (typeof p.attach !== 'string' || p.attach.length === 0)) {
    return `${label}.attach must be a non-empty string`;
  }
  if (p.version !== undefined) {
    if (p.version === null || typeof p.version !== 'object' || Array.isArray(p.version)) {
      return `${label}.version must be an object`;
    }
    const v = p.version as Record<string, unknown>;
    if (typeof v.arg !== 'string' || v.arg.length === 0) {
      return `${label}.version.arg must be a non-empty string`;
    }
    if (typeof v.field !== 'string' || v.field.length === 0) {
      return `${label}.version.field must be a non-empty string`;
    }
  }
  if (p.fields !== undefined) {
    if (!Array.isArray(p.fields)) {
      return `${label}.fields must be an array of field names`;
    }
    for (const [i, f] of p.fields.entries()) {
      if (typeof f !== 'string' || f.length === 0) {
        return `${label}.fields[${i}] must be a non-empty string`;
      }
    }
  }
  if (p.kind !== undefined && p.kind !== 'document') {
    return `${label}.kind must be "document" (the only recognized value)`;
  }
  // D2 — `when`: a plain dotted argument path (inside forEach: an element field).
  if (p.when !== undefined && (typeof p.when !== 'string' || !PLAIN_PATH_RE.test(p.when))) {
    return `${label}.when must be a dotted argument path (e.g. "uid" or "item_id")`;
  }
  if (p.displayOnly !== undefined && typeof p.displayOnly !== 'boolean') {
    return `${label}.displayOnly must be a boolean`;
  }
  if (p.as !== undefined) {
    if (typeof p.as !== 'string' || !/^[A-Za-z_][\w-]*$/.test(p.as)) return `${label}.as must be a plain name`;
    if (p.attach !== undefined || p.forEach !== undefined || p.kind !== undefined) {
      return `${label}.as cannot be combined with attach, forEach or kind`;
    }
  }
  if (p.label !== undefined && (typeof p.label !== 'string' || p.label.trim().length === 0 || p.label.length > 60)) {
    return `${label}.label must be a non-empty string of at most 60 characters`;
  }
  if (p.displayOnly === true && p.version !== undefined) {
    return `${label} cannot be both displayOnly and version-checked — a versioned read is the record the action changes`;
  }
  return null;
}

/** A plain dotted path: `a`, `a.b.c`. */
const PLAIN_PATH_RE = /^[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*)*$/;
/** A check path: a plain path, or `a[].b(.c)*` (element of forEach `a`). */
// `<attach>.$version.<approved|current|stale>` reads a versioned read's
// staleness (preview.ts) — e.g. a blocking "request is for the current revision".
const CHECK_PATH_RE = /^(?:[A-Za-z_][\w-]*(?:\.(?:[A-Za-z_][\w-]*|\$version))*|[A-Za-z_][\w-]*\[\](?:\.[A-Za-z_][\w-]*)+)$/;

/**
 * Returns a human-readable refusal reason if `entry.preview` (an override's
 * optional AU3/AU8 declaration — see tool-gating-types.ts) is malformed, or
 * null if it's absent or well-formed. Shape-only: whether a declared
 * `preview[].tool` actually exists on the integration is a RUNTIME question
 * (the connector may not be started yet when manifests load), checked at
 * call time by the `/internal/preview` route instead — see preview.ts's
 * `readPreview`.
 */
export function invalidPreviewReason(toolName: string, entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object') return null; // read-tool shorthand, nothing to check
  const preview = (entry as { preview?: unknown }).preview;
  if (preview === undefined) return null;
  if (Array.isArray(preview)) {
    if (preview.length === 0) {
      return `override "${toolName}".preview must not be an empty list — omit it, or use the single-object form`;
    }
    if (preview.length > MAX_PREVIEW_READS) {
      return `override "${toolName}".preview declares ${preview.length} reads — max ${MAX_PREVIEW_READS}`;
    }
    for (const [i, read] of preview.entries()) {
      const reason = invalidReadConfigReason(toolName, i, read);
      if (reason) return reason;
    }
    return null;
  }
  return invalidReadConfigReason(toolName, null, preview);
}

/**
 * AU8 — checks an override's optional `display` (rendering hints, a sibling
 * of `preview`). Shape-only, same spirit as `invalidPreviewReason`: every
 * field is an optional string or string array.
 */
export function invalidDisplayHintsReason(toolName: string, entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object') return null;
  const display = (entry as { display?: unknown }).display;
  if (display === undefined) return null;
  if (display === null || typeof display !== 'object' || Array.isArray(display)) {
    return `override "${toolName}".display must be an object`;
  }
  const d = display as Record<string, unknown>;
  for (const key of ['order', 'money', 'percent', 'hidden'] as const) {
    if (d[key] === undefined) continue;
    if (!Array.isArray(d[key])) {
      return `override "${toolName}".display.${key} must be an array of field paths`;
    }
    for (const [i, v] of (d[key] as unknown[]).entries()) {
      if (typeof v !== 'string' || v.length === 0) {
        return `override "${toolName}".display.${key}[${i}] must be a non-empty string`;
      }
    }
  }
  if (d.currencyField !== undefined && (typeof d.currencyField !== 'string' || d.currencyField.length === 0)) {
    return `override "${toolName}".display.currencyField must be a non-empty string`;
  }
  if (d.labels !== undefined) {
    if (d.labels === null || typeof d.labels !== 'object' || Array.isArray(d.labels)) {
      return `override "${toolName}".display.labels must be an object mapping field paths to labels`;
    }
    for (const [path, label] of Object.entries(d.labels as Record<string, unknown>)) {
      if (typeof label !== 'string' || label.length === 0) {
        return `override "${toolName}".display.labels.${path} must be a non-empty string`;
      }
    }
  }
  // Now / New table: arg -> dotted path of its current value in an attached read.
  if (d.compare !== undefined) {
    if (d.compare === null || typeof d.compare !== 'object' || Array.isArray(d.compare)) {
      return `override "${toolName}".display.compare must be an object mapping arguments to paths`;
    }
    for (const [arg, path] of Object.entries(d.compare as Record<string, unknown>)) {
      if (typeof path !== 'string' || !PLAIN_PATH_RE.test(path) || !path.includes('.')) {
        return `override "${toolName}".display.compare.${arg} must be "<attach>.<field>"`;
      }
    }
  }
  // attach key -> dotted path of the record's name in that read.
  if (d.names !== undefined) {
    if (d.names === null || typeof d.names !== 'object' || Array.isArray(d.names)
      || !Object.values(d.names as Record<string, unknown>).every((v) => typeof v === 'string' && PLAIN_PATH_RE.test(v))) {
      return `override "${toolName}".display.names must map attach keys to dotted paths`;
    }
  }
  // The card heading's verb: "What will be created/changed in <system>".
  if (d.verb !== undefined && d.verb !== 'created' && d.verb !== 'changed') {
    return `override "${toolName}".display.verb must be "created" or "changed"`;
  }
  // UI spec §15.2/§15.3 — the AI-authored-text argument marker.
  if (d.aiText !== undefined && (typeof d.aiText !== 'string' || d.aiText.length === 0)) {
    return `override "${toolName}".display.aiText must be a non-empty string naming an argument`;
  }
  return null;
}

/**
 * UI spec §6.1 / §12.2 — an override's optional `summary`: the template the
 * gateway fills from the proposal's sealed values to write the approval's
 * one-sentence summary (packages/approval-card/src/lib/approval-summary.ts renders it, same
 * grammar). Shape-only: {path}, {a,b}, {path|money|percent|list|short|date|ref|id|scope},
 * optional parts in [ ]. The template is the manifest's; the values are the AI's, so a value the format does not
 * vouch for leaves the headline and is shown on its own line, "Written by the AI" (no manifest has to say so).
 */
// `ref`: an id the card can name from its attached read. `id`: an identifier, shown in full. `scope`: a value of a
// required, checked scope field — so the executionMapping must map that argument straight to one (the field itself is
// checked against the profile in invalidSummaryScopeReason).
const SUMMARY_FORMATS = ['money', 'percent', 'list', 'short', 'date', 'ref', 'id', 'scope'];
export function invalidSummaryReason(toolName: string, entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object') return null;
  const summary = (entry as { summary?: unknown }).summary;
  if (summary === undefined) return null;
  const at = `override "${toolName}".summary`;
  if (typeof summary !== 'string' || summary.trim().length === 0) return `${at} must be a non-empty string`;
  if (summary.length > 200) return `${at} must be at most 200 characters`;
  const balanced = (open: string, close: string): boolean => {
    let d = 0;
    for (const ch of summary) {
      if (ch === open) { d += 1; if (d > 1) return false; }
      if (ch === close) { d -= 1; if (d < 0) return false; }
    }
    return d === 0;
  };
  if (!balanced('{', '}')) return `${at} has unbalanced or nested { }`;
  if (!balanced('[', ']')) return `${at} has unbalanced or nested [ ]`;
  for (const m of summary.matchAll(/\{([^{}]+)\}/g)) {
    const [paths, fmt, extra] = m[1].split('|').map((x) => x.trim());
    if (extra !== undefined) return `${at} {${m[1]}} has more than one format`;
    if (!paths.split(',').every((p) => /^[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*)*$/.test(p.trim()))) {
      return `${at} {${m[1]}} has an invalid field path`;
    }
    if (fmt !== undefined && !SUMMARY_FORMATS.includes(fmt)) return `${at} {${m[1]}} has unknown format "${fmt}"`;
    if (fmt === 'scope') {
      const mapping = (entry as { executionMapping?: Record<string, unknown> | null }).executionMapping;
      const loose = paths.split(',').map((p) => p.trim()).find((p) => typeof mapping?.[p] !== 'string');
      if (loose !== undefined) return `${at} {${m[1]}} is not a scope value: executionMapping does not map "${loose}" straight to a field`;
    }
  }
  return null;
}

// ─── D1 — `checks` shape validation (tool-gating-types.ts `CheckDeclaration`) ─

const CHECK_KEYS = new Set(['key', 'label', 'path', 'when', 'forEach', 'pass', 'fail', 'notice', 'notChecked',
  'compare', 'onTrue', 'onFalse', 'missing', 'detail', 'details', 'blocking', 'present', 'absent', 'showOnly']);
const CHECK_LISTS = ['pass', 'fail', 'notice', 'notChecked'] as const;
const DETAIL_FORMATS = ['money', 'percent', 'list', 'short', 'date'];

/** A `[]` path must sit inside a check whose `forEach` names that same array. */
function checkPathReason(at: string, path: unknown, forEach: unknown): string | null {
  if (typeof path !== 'string' || !CHECK_PATH_RE.test(path)) return `${at} has an invalid path ${JSON.stringify(path)}`;
  const b = path.indexOf('[]');
  if (b >= 0 && path.slice(0, b) !== forEach) return `${at} path "${path}" reads an element but forEach is not "${path.slice(0, b)}"`;
  return null;
}

function checkDetailReason(at: string, detail: unknown, forEach: unknown): string | null {
  if (typeof detail !== 'string' || detail.trim().length === 0) return `${at}.detail must be a non-empty string`;
  if (detail.length > 200) return `${at}.detail must be at most 200 characters`;
  // Optional parts `[ … ]` count only outside `{ … }` (a path may contain `[]`).
  let brace = 0; let bracket = 0;
  for (const ch of detail) {
    if (ch === '{') { brace += 1; if (brace > 1) return `${at}.detail has nested { }`; continue; }
    if (ch === '}') { brace -= 1; if (brace < 0) return `${at}.detail has unbalanced { }`; continue; }
    if (brace > 0) continue;
    if (ch === '[') { bracket += 1; if (bracket > 1) return `${at}.detail has nested [ ]`; }
    if (ch === ']') { bracket -= 1; if (bracket < 0) return `${at}.detail has unbalanced [ ]`; }
  }
  if (brace !== 0 || bracket !== 0) return `${at}.detail has unbalanced brackets`;
  for (const m of detail.matchAll(/\{([^{}]+)\}/g)) {
    const [path, fmt, extra] = m[1].split('|').map((x) => x.trim());
    if (extra !== undefined) return `${at}.detail {${m[1]}} has more than one format`;
    if (path === '#') {
      if (typeof forEach !== 'string') return `${at}.detail uses {#} without forEach`;
    } else {
      const r = checkPathReason(`${at}.detail`, path, forEach);
      if (r) return r;
    }
    // `count:<one>/<many>` — "1 invoice" / "4 invoices".
    const isCount = fmt !== undefined && /^count:[^/{}|]+\/[^/{}|]+$/.test(fmt);
    if (fmt !== undefined && !DETAIL_FORMATS.includes(fmt) && !isCount) return `${at}.detail {${m[1]}} has unknown format "${fmt}"`;
  }
  return null;
}

function checkWhenReason(at: string, when: unknown, forEach: unknown): string | null {
  if (when === undefined) return null;
  if (typeof when === 'string') return checkPathReason(`${at}.when`, when, forEach);
  if (when === null || typeof when !== 'object' || Array.isArray(when)) return `${at}.when must be a path or {path, in}`;
  const w = when as Record<string, unknown>;
  const extra = Object.keys(w).find((k) => k !== 'path' && k !== 'in');
  if (extra) return `${at}.when has unknown key "${extra}"`;
  return checkPathReason(`${at}.when.path`, w.path, forEach) ?? checkValueListReason(`${at}.when.in`, w.in);
}

function checkValueListReason(at: string, list: unknown): string | null {
  if (!Array.isArray(list) || list.length === 0) return `${at} must be a non-empty list of values`;
  const ok = list.every((v) => v === null || ['string', 'boolean'].includes(typeof v) || (typeof v === 'number' && Number.isFinite(v)));
  return ok ? null : `${at} may hold only strings, numbers, booleans or null`;
}

function invalidCheckReason(at: string, raw: unknown, seen: Set<string>): string | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return `${at} must be an object`;
  const c = raw as Record<string, unknown>;
  const unknownKey = Object.keys(c).find((k) => !CHECK_KEYS.has(k));
  if (unknownKey) return `${at} has unknown key "${unknownKey}"`;
  if (typeof c.key !== 'string' || c.key.length === 0) return `${at}.key must be a non-empty string`;
  if (seen.has(c.key)) return `${at}.key "${c.key}" is declared twice`;
  seen.add(c.key);
  if (typeof c.label !== 'string' || c.label.trim().length === 0 || c.label.length > 80) {
    return `${at}.label must be a non-empty string of at most 80 characters`;
  }
  if (c.forEach !== undefined && (typeof c.forEach !== 'string' || !/^[A-Za-z_][\w-]*$/.test(c.forEach))) {
    return `${at}.forEach must name an array argument`;
  }
  const pathReason = checkPathReason(`${at}.path`, c.path, c.forEach)
    ?? checkWhenReason(at, c.when, c.forEach);
  if (pathReason) return pathReason;
  const hasList = CHECK_LISTS.some((k) => c[k] !== undefined);
  const hasCompare = c.compare !== undefined;
  const hasPresence = c.present !== undefined || c.absent !== undefined;
  if ([hasList, hasCompare, hasPresence].filter(Boolean).length !== 1) {
    return `${at} must declare exactly one form: value lists (pass/fail/notice/notChecked), compare, or present/absent`;
  }
  if (hasPresence) {
    for (const k of ['present', 'absent'] as const) {
      if (!CHECK_STATUSES.includes(c[k] as CheckStatus)) return `${at}.${k} must be one of ${CHECK_STATUSES.join(', ')} (both required)`;
    }
  }
  for (const k of CHECK_LISTS) {
    if (c[k] === undefined) continue;
    const r = checkValueListReason(`${at}.${k}`, c[k]);
    if (r) return r;
  }
  if (hasCompare) {
    const cmp = c.compare as Record<string, unknown> | null;
    if (cmp === null || typeof cmp !== 'object' || Array.isArray(cmp)) return `${at}.compare must be an object`;
    if (!['eq', 'ne', 'gt', 'lt'].includes(cmp.op as string)) return `${at}.compare.op must be one of eq, ne, gt, lt`;
    if (typeof cmp.to === 'number') {
      if (!Number.isFinite(cmp.to)) return `${at}.compare.to must be a finite number or a path`;
    } else {
      const r = checkPathReason(`${at}.compare.to`, cmp.to, c.forEach);
      if (r) return r;
    }
    const extra = Object.keys(cmp).find((k) => k !== 'op' && k !== 'to');
    if (extra) return `${at}.compare has unknown key "${extra}"`;
  }
  for (const k of ['onTrue', 'onFalse'] as const) {
    if (c[k] === undefined) continue;
    if (!hasCompare) return `${at}.${k} applies to compare only`;
    if (!CHECK_STATUSES.includes(c[k] as CheckStatus)) return `${at}.${k} must be one of ${CHECK_STATUSES.join(', ')}`;
  }
  if (c.blocking !== undefined && typeof c.blocking !== 'boolean') return `${at}.blocking must be a boolean`;
  if (c.showOnly !== undefined && c.showOnly !== 'fail' && c.showOnly !== 'notice') return `${at}.showOnly must be "fail" or "notice"`;
  if (c.missing !== undefined && c.missing !== 'skip' && c.missing !== 'not_checked') {
    return `${at}.missing must be "skip" or "not_checked"`;
  }
  if (c.details !== undefined) {
    if (c.details === null || typeof c.details !== 'object' || Array.isArray(c.details)) return `${at}.details must map a status to a detail`;
    for (const [status, d] of Object.entries(c.details as Record<string, unknown>)) {
      if (!CHECK_STATUSES.includes(status as CheckStatus)) return `${at}.details.${status} is not a status (${CHECK_STATUSES.join(', ')})`;
      const r = checkDetailReason(`${at}.details.${status}`, d, c.forEach);
      if (r) return r;
    }
  }
  if (c.detail !== undefined) return checkDetailReason(at, c.detail, c.forEach);
  return null;
}

/**
 * Shape check for an override's optional `checks` — refuses the manifest on
 * an unknown key, a bad path, neither/both forms, a duplicate key, or more
 * than {@link MAX_CHECKS_PER_TOOL} checks.
 */
export function invalidChecksReason(toolName: string, entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object') return null;
  const checks = (entry as { checks?: unknown }).checks;
  if (checks === undefined) return null;
  const base = `override "${toolName}".checks`;
  if (!Array.isArray(checks) || checks.length === 0) return `${base} must be a non-empty list`;
  if (checks.length > MAX_CHECKS_PER_TOOL) return `${base} declares ${checks.length} checks — max ${MAX_CHECKS_PER_TOOL}`;
  const seen = new Set<string>();
  for (const [i, raw] of checks.entries()) {
    const reason = invalidCheckReason(`${base}[${i}]`, raw, seen);
    if (reason) return reason;
  }
  return null;
}

/**
 * Shape check for an override's optional `internal` flag (tool-gating-
 * types.ts `ProfileToolGatingEntry.internal`) — boolean only. WHICH tools
 * should declare it (a connector's own document-preview/archive reads
 * meant only for the gateway itself, never the AI) is a per-connector
 * design choice, not something shape validation can check.
 */
export function invalidInternalReason(toolName: string, entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object') return null;
  const internal = (entry as { internal?: unknown }).internal;
  if (internal === undefined) return null;
  if (typeof internal !== 'boolean') return `override "${toolName}".internal must be a boolean`;
  return null;
}

/**
 * Checks every override's `internal` (if any) in one manifest. Same
 * one-predicate-shared-by-loader-and-lint-test shape as
 * `invalidManifestPreviewReason`.
 */
export function invalidManifestInternalReason(manifest: Pick<IntegrationManifest, 'toolGating'>): string | null {
  const overrides = manifest.toolGating?.overrides ?? {};
  for (const [toolName, entry] of Object.entries(overrides)) {
    const reason = invalidInternalReason(toolName, entry);
    if (reason) return reason;
  }
  return null;
}

// ─── `message` shape validation — the generic replacement for the old   ───
// per-profile footer allowlist + content-field guesswork (tool-gating-
// types.ts's `MessageGatingDeclaration`).

const VALID_MESSAGE_VERBS: readonly MessageVerb[] = ['Sent', 'Published'];

/**
 * Shape check for one override's optional `message` (tool-gating-types.ts
 * `ProfileToolGatingEntry.message`): `text` and `verb` required (non-empty
 * string; `verb` one of {@link VALID_MESSAGE_VERBS}), `to`/`cc`/`subject`
 * optional non-empty strings when present. Refuses the whole manifest on a
 * bad shape — same posture as every other load-time check here — because a
 * malformed declaration would otherwise silently drop the footer/mime-raw
 * build for that tool with no signal.
 */
export function invalidMessageReason(toolName: string, entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object') return null;
  const message = (entry as { message?: unknown }).message;
  if (message === undefined) return null;
  if (message === null || typeof message !== 'object') {
    return `override "${toolName}".message must be an object`;
  }
  const m = message as Record<string, unknown>;
  const at = `override "${toolName}".message`;
  if (typeof m.text !== 'string' || m.text.length === 0) {
    return `${at}.text must be a non-empty string`;
  }
  if (typeof m.verb !== 'string' || !VALID_MESSAGE_VERBS.includes(m.verb as MessageVerb)) {
    return `${at}.verb must be one of ${VALID_MESSAGE_VERBS.join(', ')}`;
  }
  for (const key of ['to', 'cc', 'subject'] as const) {
    if (m[key] !== undefined && (typeof m[key] !== 'string' || (m[key] as string).length === 0)) {
      return `${at}.${key} must be a non-empty string`;
    }
  }
  if (m.skipWhenAbsent !== undefined && typeof m.skipWhenAbsent !== 'boolean') {
    return `${at}.skipWhenAbsent must be true or false`;
  }
  return null;
}

/**
 * `nonContentArgs` (tool-gating-types.ts): arguments the author declares do
 * not change what is sent. Refuses the whole manifest when the declaration
 * is malformed (not a non-empty list of unique non-empty names), sits on a
 * read/disabled tool (the rule only applies to sealed writes), or names an
 * argument that is already classified another way — blocked, the message /
 * attachments / source-link / content-field argument, `insert`, a mapped
 * bound, or one the gateway owns. An argument cannot be both content and
 * not-content; a contradiction here is a manifest bug, not a choice.
 * (What the profile's binding seals is per profile version and checked by the
 * shipped-manifest audit test, not at load.)
 */
export function invalidNonContentArgsReason(toolName: string, entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object') return null;
  const e = entry as Record<string, unknown>;
  const list = e.nonContentArgs;
  if (list === undefined) return null;
  const at = `override "${toolName}".nonContentArgs`;
  if (!Array.isArray(list) || list.length === 0 || !list.every(a => typeof a === 'string' && a.length > 0)) {
    return `${at} must be a non-empty list of argument names`;
  }
  if (new Set(list).size !== list.length) return `${at} lists an argument twice`;
  if (e.category === 'read' || e.category === 'disabled') {
    return `${at} is allowed on sealed write tools only (not category "${e.category}")`;
  }
  const message = (e.message ?? {}) as Record<string, unknown>;
  const classified: Record<string, string> = {};
  const mark = (name: unknown, why: string) => { if (typeof name === 'string' && name) classified[name] ??= why; };
  for (const a of Array.isArray(e.blockedArgs) ? e.blockedArgs : []) mark(a, 'blocked (blockedArgs)');
  for (const k of ['text', 'to', 'cc', 'subject']) mark(message[k], `the message ${k} argument`);
  mark(e.contentField, 'the content field');
  mark(e.attachmentsArg, 'the attachments argument');
  mark((e.sourceFromArg as { arg?: unknown } | undefined)?.arg, 'the source-link argument');
  if (Array.isArray(e.insertFields) && e.insertFields.length > 0) { mark('insert', 'the insert argument'); }
  for (const a of Object.keys((e.executionMapping ?? {}) as object)) mark(a, 'a mapped bound (executionMapping)');
  for (const a of GATEWAY_OWNED_ARGS) mark(a, 'owned by the gateway');
  for (const a of list as string[]) {
    if (classified[a]) return `${at} lists "${a}", which is already ${classified[a]}`;
  }
  return null;
}

export const APPROVAL_NOTE_MAX = 160;

/** An `approvalView` field's optional `note`: a non-empty string of at most 160 characters. */
export function invalidApprovalViewReason(toolName: string, entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object') return null;
  const view = (entry as Record<string, unknown>).approvalView;
  if (view === undefined) return null;
  if (view === null || typeof view !== 'object' || Array.isArray(view)) {
    return `override "${toolName}".approvalView must be an object mapping arguments to display hints`;
  }
  for (const [arg, v] of Object.entries(view as Record<string, unknown>)) {
    if (v === null || typeof v !== 'object') continue;
    const note = (v as Record<string, unknown>).note;
    if (note === undefined) continue;
    if (typeof note !== 'string' || note.trim().length === 0 || note.length > APPROVAL_NOTE_MAX) {
      return `override "${toolName}".approvalView.${arg}.note must be a non-empty string of at most ${APPROVAL_NOTE_MAX} characters`;
    }
  }
  return null;
}

export function invalidManifestApprovalViewReason(manifest: Pick<IntegrationManifest, 'toolGating'>): string | null {
  const overrides = (manifest.toolGating?.overrides ?? {}) as Record<string, unknown>;
  for (const [toolName, entry] of Object.entries(overrides)) {
    const reason = invalidApprovalViewReason(toolName, entry);
    if (reason) return reason;
  }
  return null;
}

export function invalidManifestNonContentArgsReason(manifest: Pick<IntegrationManifest, 'toolGating'>): string | null {
  const overrides = (manifest.toolGating?.overrides ?? {}) as Record<string, unknown>;
  for (const [toolName, entry] of Object.entries(overrides)) {
    const reason = invalidNonContentArgsReason(toolName, entry);
    if (reason) return reason;
  }
  return null;
}

/**
 * `readAlsoUnder` (tool-gating-types.ts): further areas whose mandates may also
 * authorize a READ. Only on an override that is itself `category: "read"`, and
 * never with a `read` adapter (its age window is resolved from one profile's
 * schema — mixing areas could weaken it). Refuses the whole manifest otherwise.
 */
export function invalidManifestReadAlsoUnderReason(manifest: Pick<IntegrationManifest, 'toolGating'>): string | null {
  const overrides = (manifest.toolGating?.overrides ?? {}) as unknown as Record<string, Record<string, unknown> | null>;
  for (const [toolName, entry] of Object.entries(overrides)) {
    const extra = entry?.readAlsoUnder;
    if (extra === undefined) continue;
    const at = `override "${toolName}".readAlsoUnder`;
    if (!Array.isArray(extra) || extra.length === 0 || !extra.every(p => typeof p === 'string' && p.length > 0)) {
      return `${at} must be a non-empty list of area names`;
    }
    if (entry?.category !== 'read') return `${at} is allowed on read tools only (category "read")`;
    if (entry?.read !== undefined) return `${at} cannot be combined with a read adapter (age window)`;
  }
  return null;
}

/**
 * Checks every override's `message` (if any) in one manifest. Same
 * one-predicate-shared-by-loader-and-lint-test shape as
 * `invalidManifestInternalReason`.
 */
export function invalidManifestMessageReason(manifest: Pick<IntegrationManifest, 'toolGating'>): string | null {
  const overrides = manifest.toolGating?.overrides ?? {};
  for (const [toolName, entry] of Object.entries(overrides)) {
    const reason = invalidMessageReason(toolName, entry);
    if (reason) return reason;
  }
  return null;
}

type MappingTarget = { arg: string; transform?: string; divisor?: number; format?: unknown };

/** Each execution field of one entry's `executionMapping` -> the arguments (and how) that write it. */
function mappingTargets(entry: unknown): Map<string, MappingTarget[]> {
  const targets = new Map<string, MappingTarget[]>();
  const mapping = (entry as { executionMapping?: unknown } | null)?.executionMapping;
  if (!mapping || typeof mapping !== 'object') return targets;
  for (const [arg, value] of Object.entries(mapping as Record<string, unknown>)) {
    const list = Array.isArray(value) ? value : [value];
    for (const m of list) {
      const field = typeof m === 'string' ? m : (m as { field?: unknown } | null)?.field;
      if (typeof field !== 'string') continue;
      const t = typeof m === 'string' ? {} : (m as { transform?: string; divisor?: number; format?: unknown });
      targets.set(field, [...(targets.get(field) ?? []), { arg, transform: t.transform, divisor: t.divisor, format: t.format }]);
    }
  }
  return targets;
}

/** The time transforms read their argument by property names the manifest declares (execution-mapping.ts TIME_TRANSFORMS). */
function timeMappingReasonAt(at: string, entry: unknown): string | null {
  const mapping = (entry as { executionMapping?: unknown } | null)?.executionMapping;
  if (!mapping || typeof mapping !== 'object') return null;
  for (const [arg, value] of Object.entries(mapping as Record<string, unknown>)) {
    for (const m of Array.isArray(value) ? value : [value]) {
      const x = m as { field?: unknown; transform?: unknown; item?: unknown; allDay?: unknown; with?: unknown } | null;
      if (!x || typeof x !== 'object' || typeof x.transform !== 'string') continue;
      const isTime = (TIME_TRANSFORMS as readonly string[]).includes(x.transform);
      if (!isTime) {
        if (x.allDay !== undefined || x.with !== undefined) return `${at}.executionMapping "${arg}" uses "allDay"/"with", which only ${TIME_TRANSFORMS.join(' and ')} read`;
        continue;
      }
      const named = (v: unknown) => typeof v === 'string' && v.length > 0;
      if (!named(x.item) && !named(x.allDay)) return `${at}.executionMapping "${arg}" uses ${x.transform} and must name "item" (the timed property) and/or "allDay" (the date property)`;
      if (x.transform === 'minutesBetween' && (!named(x.with) || x.with === arg)) return `${at}.executionMapping "${arg}" uses minutesBetween and must name a different argument in "with"`;
      if (x.transform === 'daysAhead' && x.with !== undefined) return `${at}.executionMapping "${arg}" uses daysAhead, which takes no "with"`;
    }
  }
  return null;
}

function executionMappingReasonAt(at: string, entry: unknown): string | null {
  const timeReason = timeMappingReasonAt(at, entry);
  if (timeReason) return timeReason;
  for (const [field, writers] of mappingTargets(entry)) {
    for (const w of writers) {
      if (w.format !== undefined && !(MAPPING_ITEM_FORMATS as readonly unknown[]).includes(w.format)) {
        return `${at}.executionMapping "${w.arg}" -> "${field}" has an unknown format ${JSON.stringify(w.format)} (known: ${MAPPING_ITEM_FORMATS.join(', ')})`;
      }
      // join_domains reads the text after the last "@": only safe on items
      // checked to be exactly one address (tool-gating-types.ts `format`).
      if (w.transform === 'join_domains' && w.format !== 'email') {
        return `${at}.executionMapping "${w.arg}" -> "${field}" uses join_domains and must declare "format": "email"`;
      }
    }
    if (writers.length < 2) continue;
    const args = writers.map(w => w.arg);
    const twice = args.find((a, i) => args.indexOf(a) !== i);
    if (twice) return `${at}.executionMapping maps "${twice}" to "${field}" twice`;
    const first = writers[0];
    const combinable = writers.every(w =>
      w.divisor === undefined && typeof w.transform === 'string' &&
      (LIST_TRANSFORMS as readonly string[]).includes(w.transform) && w.transform === first.transform &&
      w.format === first.format);
    if (!combinable) {
      return `${at}.executionMapping maps ${args.map(a => `"${a}"`).join(' and ')} to "${field}"; ` +
        `several arguments can share a field only through the same list transform (${LIST_TRANSFORMS.join(', ').replace(/, (?=[^,]*$)/, ' or ')}) and the same format`;
    }
  }
  return null;
}

/**
 * `executionMapping` (tool-gating-types.ts `ExecutionMappingValue`): several
 * arguments may map to one execution field only when all of them use the
 * same list transform — their items then combine (sum / union). A direct
 * copy or divisor shared by two arguments would have one silently overwrite
 * the other (an email's `cc` hiding from the recipient scope), so the whole
 * manifest is refused.
 */
export function invalidExecutionMappingReason(toolName: string, entry: unknown): string | null {
  return executionMappingReasonAt(`override "${toolName}"`, entry);
}

/**
 * A tool's declared message recipients (`message.to`, `message.cc`): when the
 * `to` argument feeds execution fields (a recipient count, recipient/domain
 * scope lists), the `cc` argument must feed every one of them with the same
 * transform and format — otherwise a recipient in cc is neither counted nor
 * scope-checked. Generic: the argument names come from the manifest's own
 * `message` declaration.
 */
export function invalidMessageRecipientsReason(toolName: string, entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object') return null;
  const message = (entry as { message?: { to?: unknown; cc?: unknown } }).message;
  const to = message?.to;
  const cc = message?.cc;
  if (typeof to !== 'string' || typeof cc !== 'string') return null;
  const targets = mappingTargets(entry);
  const missing: string[] = [];
  for (const [field, writers] of targets) {
    const fromTo = writers.find(w => w.arg === to);
    if (!fromTo) continue;
    const fromCc = writers.find(w => w.arg === cc);
    if (!fromCc || fromCc.transform !== fromTo.transform || fromCc.divisor !== fromTo.divisor || fromCc.format !== fromTo.format) missing.push(field);
  }
  if (missing.length === 0) return null;
  return `override "${toolName}": the message cc argument "${cc}" must map to every field the to argument "${to}" maps to (missing: ${missing.join(', ')})`;
}

/**
 * `sealedOnlyArgs` and `argDefaults` (tool-gating-types.ts): shape checks.
 * Both are write-tool declarations. A sealed-only argument cannot also be
 * blocked or declared not-content. A default must be a plain JSON value
 * (string, number, boolean, or a list of them) and may not name an argument
 * that is blocked or owned by the gateway.
 */
export function invalidArgDeclarationsReason(toolName: string, entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object') return null;
  const e = entry as Record<string, unknown>;
  const at = `override "${toolName}"`;
  const isRead = e.category === 'read' || e.category === 'disabled';
  const blocked = new Set(Array.isArray(e.blockedArgs) ? e.blockedArgs as string[] : []);
  const nonContent = new Set(Array.isArray(e.nonContentArgs) ? e.nonContentArgs as string[] : []);
  if (e.sealedOnlyArgs !== undefined) {
    const list = e.sealedOnlyArgs;
    if (!Array.isArray(list) || list.length === 0 || !list.every(a => typeof a === 'string' && a.length > 0)) {
      return `${at}.sealedOnlyArgs must be a non-empty list of argument names`;
    }
    if (isRead) return `${at}.sealedOnlyArgs is allowed on write tools only`;
    for (const a of list as string[]) {
      if (blocked.has(a)) return `${at}.sealedOnlyArgs lists "${a}", which is blocked (blockedArgs)`;
      if (nonContent.has(a)) return `${at}.sealedOnlyArgs lists "${a}", which is declared not content (nonContentArgs)`;
    }
  }
  if (e.argDefaults !== undefined) {
    const d = e.argDefaults;
    if (d === null || typeof d !== 'object' || Array.isArray(d) || Object.keys(d).length === 0) {
      return `${at}.argDefaults must be a non-empty object mapping argument names to values`;
    }
    if (isRead) return `${at}.argDefaults is allowed on write tools only`;
    const plain = (v: unknown) => typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
    for (const [a, v] of Object.entries(d as Record<string, unknown>)) {
      if (blocked.has(a)) return `${at}.argDefaults names "${a}", which is blocked (blockedArgs)`;
      if (GATEWAY_OWNED_ARGS.includes(a)) return `${at}.argDefaults names "${a}", which is owned by the gateway`;
      if (!(plain(v) || (Array.isArray(v) && v.every(plain)))) {
        return `${at}.argDefaults."${a}" must be a string, number, boolean or a list of them`;
      }
    }
  }
  const mapped = new Set(Object.keys((e.executionMapping ?? {}) as object));
  if (e.injectArgs !== undefined) {
    const d = e.injectArgs;
    if (d === null || typeof d !== 'object' || Array.isArray(d) || Object.keys(d).length === 0) {
      return `${at}.injectArgs must be a non-empty object mapping connector arguments to execution fields`;
    }
    if (isRead) return `${at}.injectArgs is allowed on write tools only`;
    const produced = new Set<string>();
    for (const v of Object.values((e.executionMapping ?? {}) as Record<string, unknown>)) {
      for (const m of Array.isArray(v) ? v : [v]) { const f = typeof m === 'string' ? m : (m as { field?: unknown } | null)?.field; if (typeof f === 'string') produced.add(f); }
    }
    for (const [a, field] of Object.entries(d as Record<string, unknown>)) {
      if (typeof field !== 'string' || !produced.has(field)) return `${at}.injectArgs."${a}" must name an execution field the executionMapping produces`;
      if (blocked.has(a) || mapped.has(a)) return `${at}.injectArgs names "${a}", which is blocked or mapped`;
      if (GATEWAY_OWNED_ARGS.includes(a)) return `${at}.injectArgs names "${a}", which is owned by the gateway`;
      if (e.argDefaults && typeof e.argDefaults === 'object' && a in (e.argDefaults as object)) return `${at}.injectArgs names "${a}", which has a default`;
    }
  }
  if (e.completeArgs !== undefined) {
    const c = e.completeArgs as { args?: unknown; tool?: unknown; readArgs?: unknown } | null;
    const names = (v: unknown) => Array.isArray(v) && v.length >= 2 && v.every(a => typeof a === 'string' && a.length > 0);
    if (!c || typeof c !== 'object' || !names(c.args) || typeof c.tool !== 'string' || !c.tool
      || !c.readArgs || typeof c.readArgs !== 'object' || Array.isArray(c.readArgs) || Object.values(c.readArgs as object).some(v => typeof v !== 'string')) {
      return `${at}.completeArgs must be { args: [two or more argument names], tool, readArgs: { readArgument: thisCallsArgument } }`;
    }
    if (isRead) return `${at}.completeArgs is allowed on write tools only`;
  }
  return null;
}

/**
 * `settingArgs` (tool-gating-types.ts) and the credential fields' own `hint` / `format`. A setting argument is a write
 * argument the gateway fills from a `text` credential field (never a secret: its value is shown on the card and sent
 * to the connector). It may not also be blocked, mapped, injected, defaulted, declared not-content or sealed-only, nor
 * owned by the gateway — each of those already says where the value comes from.
 */
export function invalidManifestSettingArgsReason(manifest: Pick<IntegrationManifest, 'toolGating' | 'credentials'>): string | null {
  const fields = manifest.credentials?.fields ?? [];
  for (const f of fields) {
    if (f.hint !== undefined && (typeof f.hint !== 'string' || f.hint.trim() === '')) {
      return `credentials field "${f.key}".hint must be a non-empty string`;
    }
    if (f.format !== undefined) {
      if (!(SETTING_FORMATS as readonly string[]).includes(f.format as string)) {
        return `credentials field "${f.key}".format must be one of ${SETTING_FORMATS.join(', ')}`;
      }
      if (f.type !== 'text') return `credentials field "${f.key}".format is allowed on text fields only`;
    }
  }
  for (const [toolName, entry] of Object.entries(manifest.toolGating?.overrides ?? {})) {
    if (entry === null || typeof entry !== 'object') continue;
    const e = entry as unknown as Record<string, unknown>;
    if (e.settingArgs === undefined) continue;
    const at = `override "${toolName}"`;
    const d = e.settingArgs;
    if (d === null || typeof d !== 'object' || Array.isArray(d) || Object.keys(d).length === 0) {
      return `${at}.settingArgs must be a non-empty object mapping connector arguments to settings fields`;
    }
    if (e.category === 'read' || e.category === 'disabled') return `${at}.settingArgs is allowed on write tools only`;
    const list = (v: unknown) => new Set(Array.isArray(v) ? v as string[] : []);
    const keys = (v: unknown) => new Set(v && typeof v === 'object' ? Object.keys(v as object) : []);
    const taken: Array<[Set<string>, string]> = [
      [list(e.blockedArgs), 'blocked (blockedArgs)'],
      [keys(e.executionMapping), 'mapped (executionMapping)'],
      [keys(e.injectArgs), 'injected (injectArgs)'],
      [keys(e.argDefaults), 'defaulted (argDefaults)'],
      [list(e.nonContentArgs), 'declared not content (nonContentArgs)'],
      [list(e.sealedOnlyArgs), 'sealed-only (sealedOnlyArgs)'],
      [new Set(GATEWAY_OWNED_ARGS), 'owned by the gateway'],
    ];
    for (const [arg, key] of Object.entries(d as Record<string, unknown>)) {
      for (const [set, why] of taken) if (set.has(arg)) return `${at}.settingArgs names "${arg}", which is ${why}`;
      if (typeof key !== 'string' || key === '') return `${at}.settingArgs."${arg}" must name a credentials field`;
      const field = fields.find(f => f.key === key);
      if (!field) return `${at}.settingArgs."${arg}" names "${key}", which is not a credentials field`;
      if (field.type !== 'text') return `${at}.settingArgs."${arg}" names "${key}", which is not a text field (a secret is never shown or sent as an argument)`;
    }
  }
  return null;
}

/** Both executionMapping rules above, over the default entry and every override of one manifest. */
export function invalidManifestExecutionMappingReason(manifest: Pick<IntegrationManifest, 'toolGating'>): string | null {
  const def = manifest.toolGating?.default;
  if (def) {
    const reason = executionMappingReasonAt('default', def);
    if (reason) return reason;
  }
  for (const [toolName, entry] of Object.entries(manifest.toolGating?.overrides ?? {})) {
    const reason = invalidExecutionMappingReason(toolName, entry) ?? invalidMessageRecipientsReason(toolName, entry)
      ?? invalidArgDeclarationsReason(toolName, entry);
    if (reason) return reason;
  }
  return null;
}

/** An executionMapping value that copies the argument itself into the ticket (`"allowed_repos"`, `{ field }`, a list of them). */
function copiesValue(m: unknown): boolean {
  if (typeof m === 'string') return m.length > 0;
  if (Array.isArray(m)) return m.length > 0 && m.every(copiesValue);
  return !!m && typeof m === 'object' && Object.keys(m).every(k => k === 'field') && typeof (m as { field?: unknown }).field === 'string';
}

/**
 * The manifest's `proposalLinks` (inspection links on the approval card). The AI may never choose where a link on the approver's
 * card goes (security review 2026-12, finding 5b), so each template MUST start with a fixed http(s) origin written out in the
 * manifest, and each `{placeholder}` (path or query only) MUST name an argument some tool maps into the ticket
 * (`executionMapping`): a bound value, checked against the mandate. The card applies the same rule per tool when it fills a
 * link (approval-card lib/proposal-links.ts) and drops a link that breaks it; this refuses the manifest that declares one.
 */
export function invalidProposalLinksReason(manifest: Pick<IntegrationManifest, 'toolGating'> & { proposalLinks?: unknown }): string | null {
  const links = manifest.proposalLinks;
  if (links === undefined) return null;
  if (!Array.isArray(links)) return 'proposalLinks must be a list';
  const entries = [manifest.toolGating?.default, ...Object.values(manifest.toolGating?.overrides ?? {})];
  const mapped = new Set<string>();
  for (const e of entries) {
    const m = (e as { executionMapping?: unknown } | null | undefined)?.executionMapping;
    // Only a mapping that copies the value itself into the ticket; a transform or divisor checks a derived number.
    if (m && typeof m === 'object') for (const [a, v] of Object.entries(m)) if (copiesValue(v)) mapped.add(a);
  }
  for (const [i, link] of links.entries()) {
    const at = `proposalLinks[${i}]`;
    const l = link as { label?: unknown; template?: unknown; description?: unknown } | null;
    if (!l || typeof l !== 'object') return `${at} must be an object`;
    if (typeof l.label !== 'string' || !l.label.trim()) return `${at}.label must be a non-empty string`;
    if (l.description !== undefined && typeof l.description !== 'string') return `${at}.description must be a string`;
    if (typeof l.template !== 'string') return `${at}.template must be a string`;
    const m = /^https?:\/\/([^/?#]*)/i.exec(l.template);
    if (!m || !m[1] || /[{}@\\\s]/.test(m[1])) {
      return `${at}.template must start with a fixed http(s) origin (scheme and host written out, no placeholder before the path)`;
    }
    try {
      new URL(`${l.template.slice(0, l.template.indexOf('://') + 3)}${m[1]}`);
    } catch {
      return `${at}.template must start with a fixed http(s) origin (its host or port does not parse)`;
    }
    const names: string[] = [];
    const rest = l.template.replace(/\{(\w+)\}/g, (_x, name: string) => { names.push(name); return ''; });
    if (/[{}]/.test(rest)) return `${at}.template has a malformed placeholder or a stray brace`;
    for (const name of names) {
      if (!mapped.has(name)) return `${at}.template fills "{${name}}", which no tool copies into the ticket (executionMapping)`;
    }
  }
  return null;
}

/** Shared control type, exported so callers can narrow a validated entry. */
export type ValidatedPreviewConfig = ToolPreviewConfig;

/**
 * Checks every override's `preview` (if any) in one manifest. Returns the
 * first refusal reason found, or null if the whole manifest's overrides are
 * clean. Shares the single predicate above with any future lint test, same
 * reasoning as `invalidNpmPinReason`/`isExactSemver`.
 */
export function invalidManifestPreviewReason(manifest: Pick<IntegrationManifest, 'toolGating'>): string | null {
  const overrides = manifest.toolGating?.overrides ?? {};
  for (const [toolName, entry] of Object.entries(overrides)) {
    const reason = invalidPreviewReason(toolName, entry) ?? invalidDisplayHintsReason(toolName, entry)
      ?? invalidSummaryReason(toolName, entry) ?? invalidChecksReason(toolName, entry);
    if (reason) return reason;
  }
  return null;
}

// ─── AU10 — `context` shape validation (doc/au10-request-context.md §2) ────

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

/**
 * AU10 §8.1 — checks one field mapping: a non-empty string (unchanged), or a
 * `{ path, where?, pick?, parse? }` object. Shape-only, same spirit as
 * `invalidContextReadReason` — whether `path`/`pick` actually resolve on a
 * real record is a runtime question.
 */
const VALID_FIELD_PATH_PARSE: readonly FieldPathParse[] = ['address.name', 'address.email', 'epoch-ms'];

function invalidFieldPathReason(label: string, value: unknown): string | null {
  if (isNonEmptyString(value)) return null;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return `${label} must be a non-empty string or a field-path object`;
  }
  const f = value as Record<string, unknown>;
  if (!isNonEmptyString(f.path)) return `${label}.path must be a non-empty string`;
  if (f.where !== undefined) {
    if (f.where === null || typeof f.where !== 'object' || Array.isArray(f.where)) {
      return `${label}.where must be an object`;
    }
    for (const [k, v] of Object.entries(f.where as Record<string, unknown>)) {
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
        return `${label}.where.${k} must be a string, number, or boolean`;
      }
    }
  }
  if (f.pick !== undefined && !isNonEmptyString(f.pick)) {
    return `${label}.pick must be a non-empty string`;
  }
  if (f.parse !== undefined && !VALID_FIELD_PATH_PARSE.includes(f.parse as FieldPathParse)) {
    return `${label}.parse must be one of ${VALID_FIELD_PATH_PARSE.join(', ')}`;
  }
  return null;
}

/** Checks a `{ tool, args }` read descriptor shared by sources/history/recordKeys. */
function invalidContextReadReason(label: string, entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    return `${label} must be an object`;
  }
  const r = entry as Record<string, unknown>;
  if (!isNonEmptyString(r.tool)) return `${label}.tool must be a non-empty string`;
  if (r.args === undefined || r.args === null || typeof r.args !== 'object' || Array.isArray(r.args)) {
    return `${label}.args must be an object`;
  }
  for (const [k, v] of Object.entries(r.args as Record<string, unknown>)) {
    if (typeof v !== 'string' || v.length === 0) {
      return `${label}.args.${k} must be a non-empty string`;
    }
  }
  return null;
}

function invalidContextSourceReason(toolName: string, entry: unknown): string | null {
  const label = `context.sources.${toolName}`;
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    return `${label} must be an object`;
  }
  const s = entry as Record<string, unknown>;
  const readReason = invalidContextReadReason(`${label}.read`, s.read);
  if (readReason) return readReason;
  for (const field of ['title', 'author', 'at', 'body', 'ticket'] as const) {
    if (s[field] !== undefined) {
      const reason = invalidFieldPathReason(`${label}.${field}`, s[field]);
      if (reason) return reason;
    }
  }
  if (s.writtenBy !== undefined) {
    const w = s.writtenBy as Record<string, unknown> | null;
    if (w === null || typeof w !== 'object' || Array.isArray(w)) return `${label}.writtenBy must be an object`;
    if (!Array.isArray(w.tools) || w.tools.length === 0 || !w.tools.every(isNonEmptyString)) {
      return `${label}.writtenBy.tools must be a non-empty list of tool names`;
    }
    const reason = invalidFieldPathReason(`${label}.writtenBy.id`, w.id);
    if (reason) return reason;
  }
  if (s.keys !== undefined) {
    if (s.keys === null || typeof s.keys !== 'object' || Array.isArray(s.keys)) {
      return `${label}.keys must be an object`;
    }
    for (const [k, v] of Object.entries(s.keys as Record<string, unknown>)) {
      if (k !== 'email') return `${label}.keys.${k}: only "email" is a recognized identity key type`;
      const reason = invalidFieldPathReason(`${label}.keys.${k}`, v);
      if (reason) return reason;
    }
  }
  if (s.chain !== undefined) {
    if (s.chain === null || typeof s.chain !== 'object' || Array.isArray(s.chain)) {
      return `${label}.chain must be an object`;
    }
    const c = s.chain as Record<string, unknown>;
    if (!isNonEmptyString(c.field)) return `${label}.chain.field must be a non-empty string`;
    if (typeof c.max !== 'number' || c.max <= 0) return `${label}.chain.max must be a positive number`;
  }
  return null;
}

function invalidContextHistoryReason(history: unknown): string | null {
  const label = 'context.history';
  if (history === null || typeof history !== 'object' || Array.isArray(history)) {
    return `${label} must be an object`;
  }
  const h = history as Record<string, unknown>;
  const isKeyType = (v: unknown): boolean => v === 'email' || v === 'email_domain';
  if (Array.isArray(h.byKey)) {
    if (h.byKey.length === 0) return `${label}.byKey must not be an empty array`;
    for (const [i, v] of h.byKey.entries()) {
      if (!isKeyType(v)) return `${label}.byKey[${i}] must be "email" or "email_domain"`;
    }
  } else if (!isKeyType(h.byKey)) {
    return `${label}.byKey must be "email" or "email_domain" (or an array of those, in preference order)`;
  }
  const readReason = invalidContextReadReason(`${label}.read`, h.read);
  if (readReason) return readReason;
  if (typeof h.limit !== 'number' || h.limit <= 0) return `${label}.limit must be a positive number`;
  if (typeof h.maxAgeDays !== 'number' || h.maxAgeDays <= 0) return `${label}.maxAgeDays must be a positive number`;
  if (h.item === null || typeof h.item !== 'object' || Array.isArray(h.item)) {
    return `${label}.item must be an object`;
  }
  for (const [k, v] of Object.entries(h.item as Record<string, unknown>)) {
    // `kind` is a literal label, copied as-is — never a path (doc §8.1).
    if (k === 'kind') {
      if (!isNonEmptyString(v)) return `${label}.item.kind must be a non-empty string`;
      continue;
    }
    const reason = invalidFieldPathReason(`${label}.item.${k}`, v);
    if (reason) return reason;
  }
  return null;
}

/**
 * AU10 §8.2 — shape of one recordKeys entry: `keys` (identity fields of
 * THIS record) and/or `next` (a second record to follow). At least one must
 * be present — an entry with neither reads a record and learns nothing from
 * it, which is never useful.
 */
function invalidContextRecordKeyReason(name: string, entry: unknown): string | null {
  const label = `context.recordKeys.${name}`;
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    return `${label} must be an object`;
  }
  const rk = entry as Record<string, unknown>;
  const readReason = invalidContextReadReason(`${label}.read`, rk.read);
  if (readReason) return readReason;
  if (rk.keys !== undefined) {
    if (rk.keys === null || typeof rk.keys !== 'object' || Array.isArray(rk.keys)) {
      return `${label}.keys must be an object`;
    }
    for (const [k, v] of Object.entries(rk.keys as Record<string, unknown>)) {
      if (k !== 'email') return `${label}.keys.${k}: only "email" is a recognized identity key type`;
      const reason = invalidFieldPathReason(`${label}.keys.${k}`, v);
      if (reason) return reason;
    }
  }
  if (rk.next !== undefined) {
    if (rk.next === null || typeof rk.next !== 'object' || Array.isArray(rk.next)) {
      return `${label}.next must be an object`;
    }
    const next = rk.next as Record<string, unknown>;
    if (!isNonEmptyString(next.recordKey)) return `${label}.next.recordKey must be a non-empty string`;
    if (!isNonEmptyString(next.field)) return `${label}.next.field must be a non-empty string`;
  }
  if (rk.keys === undefined && rk.next === undefined) {
    return `${label} must declare "keys", "next", or both — an entry with neither learns nothing from the record it reads`;
  }
  return null;
}

/**
 * AU10 §8.2 — walks a recordKeys entry's `next` chain, counting steps
 * (this entry counts as step 1). Returns the chain length, `'cycle'` when a
 * name reappears, or `'missing'` when `next.recordKey` names an entry this
 * SAME manifest does not declare (a cross-manifest reference is never
 * meaningful — recordKeys are always read on the connector that declares
 * them).
 */
function recordKeyChainLength(
  name: string,
  recordKeys: Record<string, unknown>,
  seen: ReadonlySet<string>,
): number | 'cycle' | 'missing' {
  if (seen.has(name)) return 'cycle';
  const entry = recordKeys[name];
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return 'missing';
  const next = (entry as Record<string, unknown>).next as Record<string, unknown> | undefined;
  if (!next || typeof next !== 'object') return 1;
  const nextName = next.recordKey;
  if (typeof nextName !== 'string' || !(nextName in recordKeys)) return 'missing';
  const rest = recordKeyChainLength(nextName, recordKeys, new Set([...seen, name]));
  if (rest === 'cycle' || rest === 'missing') return rest;
  return 1 + rest;
}

/**
 * Returns a human-readable refusal reason if `manifest.context` (AU10,
 * doc/au10-request-context.md §2) is malformed, or null if absent/well-formed.
 * Shape-only, same spirit as `invalidManifestPreviewReason` — whether a
 * declared tool actually exists on the connector is a runtime question
 * (checked by request-context.ts's own reads, same pattern as preview.ts).
 */
export function invalidManifestContextReason(
  manifest: Pick<IntegrationManifest, 'context' | 'toolGating'>,
): string | null {
  const ctx = manifest.context;
  const recordKeyNames = new Set(Object.keys(ctx?.recordKeys ?? {}));
  if (ctx) {
    if (ctx.sources !== undefined) {
      if (ctx.sources === null || typeof ctx.sources !== 'object' || Array.isArray(ctx.sources)) {
        return 'context.sources must be an object';
      }
      for (const [kind, entry] of Object.entries(ctx.sources)) {
        const reason = invalidContextSourceReason(kind, entry);
        if (reason) return reason;
      }
    }
    if (ctx.history !== undefined) {
      const reason = invalidContextHistoryReason(ctx.history);
      if (reason) return reason;
    }
    if (ctx.recordKeys !== undefined) {
      if (ctx.recordKeys === null || typeof ctx.recordKeys !== 'object' || Array.isArray(ctx.recordKeys)) {
        return 'context.recordKeys must be an object';
      }
      for (const [name, entry] of Object.entries(ctx.recordKeys)) {
        const reason = invalidContextRecordKeyReason(name, entry);
        if (reason) return reason;
      }
      // AU10 §8.2 — max MAX_RECORD_KEY_STEPS steps, no cycles, no dangling
      // `next.recordKey` reference. Checked once every entry's own shape is
      // known to be well-formed.
      for (const name of Object.keys(ctx.recordKeys)) {
        const length = recordKeyChainLength(name, ctx.recordKeys, new Set());
        if (length === 'cycle') {
          return `context.recordKeys.${name}.next forms a cycle`;
        }
        if (length === 'missing') {
          return `context.recordKeys.${name}.next.recordKey names an entry this manifest does not declare`;
        }
        if (length > MAX_RECORD_KEY_STEPS) {
          return `context.recordKeys.${name}.next chain is ${length} steps long — max ${MAX_RECORD_KEY_STEPS}`;
        }
      }
    }
  }

  // Per-tool contextKeys/sourceFromArg overrides — cross-checked against this
  // SAME manifest's declared sources/recordKeys (never a runtime guess).
  const sourceKinds = new Set(Object.keys(ctx?.sources ?? {}));
  const overrides = manifest.toolGating?.overrides ?? {};
  for (const [toolName, entry] of Object.entries(overrides)) {
    if (entry === null || typeof entry !== 'object') continue;
    const e = entry as { contextKeys?: unknown; sourceFromArg?: unknown };
    if (e.contextKeys !== undefined) {
      if (e.contextKeys === null || typeof e.contextKeys !== 'object' || Array.isArray(e.contextKeys)) {
        return `override "${toolName}".contextKeys must be an object`;
      }
      for (const [name, argName] of Object.entries(e.contextKeys as Record<string, unknown>)) {
        if (!isNonEmptyString(argName)) {
          return `override "${toolName}".contextKeys.${name} must be a non-empty string naming an action argument`;
        }
        if (name !== 'email' && !recordKeyNames.has(name)) {
          return `override "${toolName}".contextKeys.${name}: "${name}" is neither "email" nor a ` +
            `context.recordKeys entry on this manifest`;
        }
      }
    }
    if (e.sourceFromArg !== undefined) {
      if (e.sourceFromArg === null || typeof e.sourceFromArg !== 'object' || Array.isArray(e.sourceFromArg)) {
        return `override "${toolName}".sourceFromArg must be an object`;
      }
      const sfa = e.sourceFromArg as Record<string, unknown>;
      if (!isNonEmptyString(sfa.kind)) return `override "${toolName}".sourceFromArg.kind must be a non-empty string`;
      if (!isNonEmptyString(sfa.arg)) return `override "${toolName}".sourceFromArg.arg must be a non-empty string`;
      if (!sourceKinds.has(sfa.kind as string)) {
        return `override "${toolName}".sourceFromArg.kind "${String(sfa.kind)}" is not declared in this ` +
          `manifest's context.sources`;
      }
    }
  }
  return null;
}

// ─── Documents / attachments / inserted values (suveren-invoicing-plan.md §6/§7) ──

/**
 * Checks one `documents.<kind>` entry: the shared `{tool, args}` read shape,
 * plus the one extra rule specific to a document source — the named `tool`
 * must be `internal: true` on this SAME manifest's `toolGating.overrides`.
 * A document read answers with file bytes; it must never be something the
 * AI could call directly (the same posture `invalidInternalReason` already
 * enforces for a connector's own preview/archive reads).
 */
function invalidDocumentSourceReason(
  kind: string,
  entry: unknown,
  overrides: Record<string, unknown>,
): string | null {
  const label = `documents.${kind}`;
  const readReason = invalidContextReadReason(label, entry);
  if (readReason) return readReason;
  const tool = (entry as { tool: string }).tool;
  const toolEntry = overrides[tool] as { internal?: unknown } | null | undefined;
  if (toolEntry?.internal !== true) {
    return `${label}.tool "${tool}" must be marked "internal: true" on this manifest's ` +
      `toolGating.overrides — a document read must never be directly callable by the AI`;
  }
  // UI spec §15.2 — the optional display label template (a plain string;
  // `{id}` is the only recognized placeholder, substituted by the UI, not
  // this grammar's `$`-prefixed args substitution).
  const docLabel = (entry as { label?: unknown }).label;
  if (docLabel !== undefined && (typeof docLabel !== 'string' || docLabel.length === 0)) {
    return `${label}.label must be a non-empty string`;
  }
  const aiSupplied = (entry as { aiSupplied?: unknown }).aiSupplied;
  if (aiSupplied !== undefined && typeof aiSupplied !== 'boolean') {
    return `${label}.aiSupplied must be a boolean`;
  }
  for (const key of ['title', 'description'] as const) {
    const v = (entry as Record<string, unknown>)[key];
    if (v !== undefined && (typeof v !== 'string' || v.length === 0)) return `${label}.${key} must be a non-empty string`;
  }
  // `savedBy`: the tool that brings a document of this kind in. It must exist on this manifest and
  // be one the AI may call — telling the AI to "save first with" a tool it cannot call helps no one.
  const savedBy = (entry as { savedBy?: unknown }).savedBy;
  if (savedBy !== undefined) {
    if (typeof savedBy !== 'string' || savedBy.length === 0) return `${label}.savedBy must be a non-empty string`;
    const savedEntry = overrides[savedBy] as { internal?: unknown; category?: unknown } | null | undefined;
    if (!savedEntry || typeof savedEntry !== 'object') {
      return `${label}.savedBy "${savedBy}" is not a tool described in this manifest's toolGating.overrides`;
    }
    if (savedEntry.internal === true || savedEntry.category === 'disabled') {
      return `${label}.savedBy "${savedBy}" must be a tool the AI can call (not internal, not disabled)`;
    }
  }
  return null;
}

/** Checks the manifest's top-level `attachments` transport declaration's own shape. */
function invalidAttachmentTransportReason(entry: unknown): string | null {
  const label = 'attachments';
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return `${label} must be an object`;
  const a = entry as Record<string, unknown>;
  if (a.transport !== 'field' && a.transport !== 'mime-raw') {
    return `${label}.transport must be "field" or "mime-raw"`;
  }
  if (!isNonEmptyString(a.arg)) return `${label}.arg must be a non-empty string`;
  return null;
}

/** Checks one `values.<kind>` entry: the shared read shape, plus `path`/`allowedHosts`. */
function invalidInsertValueSourceReason(kind: string, entry: unknown): string | null {
  const label = `values.${kind}`;
  const readReason = invalidContextReadReason(label, entry);
  if (readReason) return readReason;
  const v = entry as Record<string, unknown>;
  if (!isNonEmptyString(v.path)) return `${label}.path must be a non-empty string`;
  if (!Array.isArray(v.allowedHosts) || v.allowedHosts.length === 0) {
    return `${label}.allowedHosts must be a non-empty array of hostnames`;
  }
  for (const [i, h] of v.allowedHosts.entries()) {
    if (typeof h !== 'string' || h.length === 0) return `${label}.allowedHosts[${i}] must be a non-empty string`;
  }
  return null;
}

/**
 * Returns a refusal reason if `manifest.documents` (if any) is malformed, or
 * null if absent/well-formed.
 */
export function invalidManifestDocumentsReason(
  manifest: Pick<IntegrationManifest, 'documents' | 'toolGating'>,
): string | null {
  if (!manifest.documents) return null;
  const overrides = manifest.toolGating?.overrides ?? {};
  for (const [kind, entry] of Object.entries(manifest.documents)) {
    const reason = invalidDocumentSourceReason(kind, entry, overrides);
    if (reason) return reason;
  }
  return null;
}

/**
 * Returns a refusal reason if `manifest.status` (if any) is malformed: it must
 * name a tool, and that tool must be `internal: true` in this manifest's
 * `toolGating.overrides` — the status check is the gateway's, never the AI's.
 */
export function invalidManifestStatusReason(
  manifest: Pick<IntegrationManifest, 'status' | 'toolGating'>,
): string | null {
  const status = (manifest as { status?: unknown }).status;
  if (status === undefined) return null;
  const tool = (status as { tool?: unknown } | null)?.tool;
  if (status === null || typeof status !== 'object' || typeof tool !== 'string' || tool.length === 0) {
    return 'status must be an object with a non-empty "tool"';
  }
  const override = (manifest.toolGating?.overrides ?? {})[tool] as { internal?: unknown } | null | undefined;
  if (!override || override.internal !== true) {
    return `status.tool "${tool}" must be declared in toolGating.overrides with "internal": true`;
  }
  return null;
}

/**
 * Returns a refusal reason if `manifest.attachments` (if any) is malformed,
 * OR any override's `attachmentsArg`/`maxAttachmentBytes`/`insertFields` is
 * malformed, OR an override declares `attachmentsArg` while this manifest
 * declares no top-level `attachments` transport or no `maxAttachmentBytes`
 * (a tool cannot opt in to attachments without its connector saying how it
 * receives them and how much it can send).
 */
export function invalidManifestAttachmentsReason(
  manifest: Pick<IntegrationManifest, 'attachments' | 'toolGating'>,
): string | null {
  if (manifest.attachments !== undefined) {
    const reason = invalidAttachmentTransportReason(manifest.attachments);
    if (reason) return reason;
  }
  const overrides = manifest.toolGating?.overrides ?? {};
  for (const [toolName, entry] of Object.entries(overrides)) {
    if (entry === null || typeof entry !== 'object') continue;
    const e = entry as { attachmentsArg?: unknown; maxAttachmentBytes?: unknown; insertFields?: unknown };
    if (e.attachmentsArg !== undefined) {
      if (typeof e.attachmentsArg !== 'string' || e.attachmentsArg.length === 0) {
        return `override "${toolName}".attachmentsArg must be a non-empty string`;
      }
      if (!manifest.attachments) {
        return `override "${toolName}" declares "attachmentsArg" but this manifest declares no ` +
          `top-level "attachments" transport`;
      }
      // Fail closed: there is no default limit. A tool that takes attachments
      // says how many bytes it can send, or the manifest does not load.
      if (e.maxAttachmentBytes === undefined) {
        return `override "${toolName}" declares "attachmentsArg" but no "maxAttachmentBytes"`;
      }
    }
    const limit = (entry as { maxResultBytes?: unknown }).maxResultBytes;
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0 || limit > MAX_RESULT_BYTES_DECLARED)) {
      return `override "${toolName}".maxResultBytes must be a positive whole number of bytes, at most ${MAX_RESULT_BYTES_DECLARED}`;
    }
    if (e.maxAttachmentBytes !== undefined) {
      if (typeof e.maxAttachmentBytes !== 'number' || !Number.isSafeInteger(e.maxAttachmentBytes) || e.maxAttachmentBytes <= 0) {
        return `override "${toolName}".maxAttachmentBytes must be a positive whole number of bytes`;
      }
      if (e.attachmentsArg === undefined) {
        return `override "${toolName}" declares "maxAttachmentBytes" without "attachmentsArg"`;
      }
    }
    if (e.insertFields !== undefined) {
      if (!Array.isArray(e.insertFields) || e.insertFields.length === 0) {
        return `override "${toolName}".insertFields must be a non-empty array of argument names`;
      }
      for (const [i, f] of e.insertFields.entries()) {
        if (typeof f !== 'string' || f.length === 0) {
          return `override "${toolName}".insertFields[${i}] must be a non-empty string`;
        }
      }
    }
  }
  return null;
}

/**
 * Returns a refusal reason if `manifest.values` (if any) is malformed, or
 * null if absent/well-formed.
 */
export function invalidManifestValuesReason(
  manifest: Pick<IntegrationManifest, 'values'>,
): string | null {
  if (!manifest.values) return null;
  for (const [kind, entry] of Object.entries(manifest.values)) {
    const reason = invalidInsertValueSourceReason(kind, entry);
    if (reason) return reason;
  }
  return null;
}

// ─── Area per tool — an override may name its OWN profile ─────────────────

/**
 * An override's own `profile` (area per tool — see tool-gating-types.ts's
 * `ProfileToolGatingEntry.profile`), read from a value whose static type may
 * not yet declare the field (same widened-read pattern integration-
 * manager.ts's `resolveToolGating` uses).
 */
function overrideProfile(entry: unknown): string | undefined {
  if (entry === null || typeof entry !== 'object') return undefined;
  const p = (entry as { profile?: unknown }).profile;
  return typeof p === 'string' ? p : undefined;
}

/**
 * Every distinct profile this manifest's tools are actually gated under:
 * the manifest's own `profile`, plus any override's own `profile` (area per
 * tool). Order: manifest's profile first, then overrides in declaration
 * order — stable, so a refusal reason naming "the first bad profile" is
 * deterministic.
 */
function distinctProfilesOf(manifest: Pick<IntegrationManifest, 'profile' | 'toolGating'>): string[] {
  const out = [manifest.profile];
  for (const entry of Object.values(manifest.toolGating?.overrides ?? {})) {
    const p = overrideProfile(entry);
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * Returns a human-readable refusal reason if any override's own `profile`
 * (area per tool) fails to resolve to a known profile — full id or short
 * name, the SAME resolution `getProfile` gives `manifest.profile` itself —
 * or null if every declared override profile resolves (or none is declared
 * at all). Mirrors `invalidNpmPinReason`'s shape: one predicate, shared by
 * the loader and any lint test, so the two can never disagree.
 *
 * Like `invalidManifestReadGateReason`, this SKIPS (returns null) when
 * profiles haven't been loaded yet — not a pass on a real defect, see that
 * function's doc comment for why that gap is acceptable.
 */
export function invalidManifestOverrideProfilesReason(
  manifest: Pick<IntegrationManifest, 'profile' | 'toolGating'>,
): string | null {
  const overrides = manifest.toolGating?.overrides ?? {};
  for (const [toolName, entry] of Object.entries(overrides)) {
    const profile = overrideProfile(entry);
    if (!profile) continue;
    // Nothing registered to check against yet (isolated test) — not our call.
    if (!getProfile(manifest.profile) && !getProfile(profile)) continue;
    if (!getProfile(profile)) {
      return `override "${toolName}".profile "${profile}" does not resolve to a known profile ` +
        `(full id or short name) — area-per-tool overrides must name a real profile, same as the ` +
        `manifest's own "profile"`;
    }
  }
  return null;
}

/**
 * `{x|scope}` in a `summary` says "the scope checks this value", so the field it maps to must be a required scope field
 * with a constraint in the tool's own profile. Any other target (a limit, an optional field) is refused. Like
 * invalidManifestOverrideProfilesReason, nothing is checked while no profile is registered (an isolated test).
 */
export function invalidSummaryScopeReason(manifest: Pick<IntegrationManifest, 'profile' | 'toolGating'>): string | null {
  for (const [toolName, entry] of Object.entries(manifest.toolGating?.overrides ?? {})) {
    const { summary, executionMapping } = (entry ?? {}) as { summary?: unknown; executionMapping?: Record<string, unknown> | null };
    if (typeof summary !== 'string') continue;
    const profile = getProfile(overrideProfile(entry) ?? manifest.profile);
    if (!profile) continue;
    for (const m of summary.matchAll(/\{([^{}|]+)\|\s*scope\s*\}/g)) {
      for (const arg of m[1].split(',').map((p) => p.trim())) {
        const field = executionMapping?.[arg];
        const def = typeof field === 'string' ? (profile.scopeSchema?.fields as Record<string, { required?: boolean; constraint?: { enforceable?: unknown[] } }> | undefined)?.[field] : undefined;
        if (!def?.required || !def.constraint?.enforceable?.length) {
          return `override "${toolName}".summary {${m[0].slice(1, -1)}} is not a scope value: "${String(field)}" is not a required, checked scope field of ${profile.id}`;
        }
      }
    }
  }
  return null;
}

// ─── D6 — read-gate coverage for the profile's enum switches ───────────────

/**
 * Returns a human-readable refusal reason if `manifest`'s `category:"read"`
 * overrides fail to cover THEIR OWN profile's read-side enum switch(es) (D6
 * — `read-gate.ts`'s `uncoveredReadSwitchReason`, the shared predicate), or
 * null if clean. Resolves each profile the SAME way the running gateway does
 * — `getProfile(...)`, after `loadProfiles()` has registered every
 * hap-profiles version under both its full id and its short name,
 * last-registered-wins (profile-loader.ts), which hap-profiles/index.json
 * orders oldest→newest per family, so the short name always resolves to the
 * latest version.
 *
 * Area per tool: a manifest may gate different tools under different
 * profiles (an override's own `profile`, see `distinctProfilesOf`). The
 * check runs ONCE PER DISTINCT PROFILE the manifest actually uses, each time
 * against only the overrides that resolve to THAT profile — an override
 * belonging to profile B must never be checked against profile A's switches
 * (and vice versa), or a connector spanning two areas could never pass.
 *
 * Skips (returns null) a profile that isn't registered — e.g. a unit test
 * that loads manifests without first loading profiles. That is a GAP in
 * what gets checked, not a pass on a real defect: `loadManifests()` always
 * runs after `loadProfiles()` at real startup (bin/http.ts), so production
 * manifests are never silently exempted; only isolated tests are, the same
 * way they already are for the runtime "Unknown profile" refusal this check
 * does not replace.
 */
export function invalidManifestReadGateReason(
  manifest: Pick<IntegrationManifest, 'profile' | 'toolGating'>,
): string | null {
  const allOverrides = manifest.toolGating?.overrides ?? {};
  for (const profileId of distinctProfilesOf(manifest)) {
    const profileDef = getProfile(profileId);
    if (!profileDef) continue;
    const ownOverrides: Record<string, unknown> = {};
    for (const [toolName, entry] of Object.entries(allOverrides)) {
      const resolved = overrideProfile(entry) ?? manifest.profile;
      if (resolved === profileId) ownOverrides[toolName] = entry;
    }
    const reason = uncoveredReadSwitchReason(ownOverrides, profileDef.boundsSchema as BoundsSchemaLike | undefined);
    if (reason) return reason;
  }
  return null;
}

/**
 * A read adapter that declares `ageField` (the profile's read-window bound) must
 * also say HOW the window is applied, or the bound is resolved and never used.
 * An enforcement point is one of: `ageFloorArg` (a lower time bound clamped into
 * the call), `ageConstraint` together with `queryArg` (a clause ANDed into the
 * search), or `resultDatePath` (the item's date checked after the fetch).
 * Refuses the manifest otherwise.
 */
export function invalidManifestAgeEnforcementReason(manifest: Pick<IntegrationManifest, 'toolGating'>): string | null {
  const overrides = (manifest.toolGating?.overrides ?? {}) as unknown as Record<string, Record<string, unknown> | null>;
  for (const [toolName, entry] of Object.entries(overrides)) {
    const read = entry?.read;
    if (read === null || typeof read !== 'object' || Array.isArray(read)) continue;
    const r = read as Record<string, unknown>;
    if (r.ageField === undefined) continue;
    const has = (k: string) => (typeof r[k] === 'string' && (r[k] as string).length > 0)
      || (Array.isArray(r[k]) && (r[k] as unknown[]).length > 0 && (r[k] as unknown[]).every(v => typeof v === 'string' && v.length > 0));
    if (has('ageFloorArg') || has('resultDatePath') || (has('ageConstraint') && has('queryArg'))) continue;
    return `override "${toolName}".read sets ageField but nothing applies the read window: add ageFloorArg, ` +
      `ageConstraint with queryArg, or resultDatePath`;
  }
  return null;
}

// ─── Mode display labels ───────────────────────────────────────────────────

/**
 * Returns a human-readable refusal reason if `manifest.modeLabels` (if any)
 * is malformed, or null if absent/well-formed. Shares the single-predicate
 * shape every other manifest-shape check here uses (see `invalidNpmPinReason`).
 *
 * `modeLabels` only makes sense alongside `simulation` (the mode value it's
 * keyed by comes from that same field), and an adapter-keyed (object) entry
 * needs `adapterField` to name a REAL declared credential field — otherwise
 * the gateway would have no way to resolve which label applies.
 */
/**
 * D3 — top-level `network` (tool-gating-types.ts `NetworkDeclaration`): a
 * list of `{host, purpose, sends, modes?}`. `host` is a bare host name (no
 * scheme, path or port); `modes` keys are modes, each `true` or a non-empty
 * list of adapter values. Refuses the manifest otherwise.
 */
/**
 * `limitWords` must map non-empty bound keys to `{ noun, pastParticiple }`, both
 * short single-line words. Anything else refuses the manifest.
 */
export function invalidLimitWordsReason(manifest: Pick<IntegrationManifest, 'limitWords'>): string | null {
  const lw = (manifest as { limitWords?: unknown }).limitWords;
  if (lw === undefined) return null;
  if (lw === null || typeof lw !== 'object' || Array.isArray(lw) || Object.keys(lw).length === 0) {
    return 'limitWords must be a non-empty object keyed by bound key';
  }
  for (const [key, raw] of Object.entries(lw as Record<string, unknown>)) {
    const at = `limitWords["${key}"]`;
    if (key.trim().length === 0) return 'limitWords has an empty bound key';
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return `${at} must be an object`;
    const w = raw as Record<string, unknown>;
    const extra = Object.keys(w).find((k) => k !== 'noun' && k !== 'pastParticiple');
    if (extra) return `${at} has unknown key "${extra}"`;
    for (const k of ['noun', 'pastParticiple'] as const) {
      const v = w[k];
      if (typeof v !== 'string' || v.trim().length === 0 || v.length > 40 || /[\r\n]/.test(v)) {
        return `${at}.${k} must be a short single-line word`;
      }
    }
  }
  return null;
}

export function invalidNetworkReason(manifest: Pick<IntegrationManifest, 'network'>): string | null {
  const network = (manifest as { network?: unknown }).network;
  if (network === undefined) return null;
  if (!Array.isArray(network) || network.length === 0) return 'network must be a non-empty list of outside calls';
  for (const [i, raw] of network.entries()) {
    const at = `network[${i}]`;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return `${at} must be an object`;
    const n = raw as Record<string, unknown>;
    const extra = Object.keys(n).find((k) => !['modes', 'host', 'purpose', 'sends'].includes(k));
    if (extra) return `${at} has unknown key "${extra}"`;
    if (typeof n.host !== 'string' || !/^(?=.{1,253}$)[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(n.host)) {
      return `${at}.host must be a bare host name, e.g. "api.example.com"`;
    }
    for (const k of ['purpose', 'sends'] as const) {
      if (typeof n[k] !== 'string' || (n[k] as string).trim().length === 0 || (n[k] as string).length > 200) {
        return `${at}.${k} must be a non-empty string of at most 200 characters`;
      }
    }
    if (n.modes !== undefined) {
      if (n.modes === null || typeof n.modes !== 'object' || Array.isArray(n.modes) || Object.keys(n.modes).length === 0) {
        return `${at}.modes must be an object mapping a mode to true or a list of adapters`;
      }
      for (const [mode, v] of Object.entries(n.modes as Record<string, unknown>)) {
        const ok = v === true || (Array.isArray(v) && v.length > 0 && v.every((a) => typeof a === 'string' && a.length > 0));
        if (!ok) return `${at}.modes.${mode} must be true or a non-empty list of adapter names`;
      }
    }
  }
  return null;
}

export function invalidModeLabelsReason(
  manifest: Pick<IntegrationManifest, 'modeLabels' | 'adapterField' | 'simulation' | 'credentials'>,
): string | null {
  if (!manifest.modeLabels) return null;
  if (manifest.modeLabels === null || typeof manifest.modeLabels !== 'object' || Array.isArray(manifest.modeLabels)) {
    return 'modeLabels must be an object mapping mode values to labels';
  }
  if (!manifest.simulation) {
    return 'modeLabels is set but this manifest declares no "simulation" marker — mode labels need a mode field to key off';
  }
  const fieldKeys = new Set(manifest.credentials?.fields?.map(f => f.key) ?? []);
  let needsAdapterField = false;
  for (const [mode, label] of Object.entries(manifest.modeLabels)) {
    if (typeof label === 'string') {
      if (label.length === 0) return `modeLabels.${mode} must be a non-empty string`;
      continue;
    }
    if (label === null || typeof label !== 'object' || Array.isArray(label)) {
      return `modeLabels.${mode} must be a non-empty string or an object keyed by adapter value`;
    }
    needsAdapterField = true;
    for (const [adapter, adapterLabel] of Object.entries(label)) {
      if (typeof adapterLabel !== 'string' || adapterLabel.length === 0) {
        return `modeLabels.${mode}.${adapter} must be a non-empty string`;
      }
    }
  }
  if (needsAdapterField && !manifest.adapterField) {
    return 'modeLabels has an adapter-keyed entry but "adapterField" is missing — name the credential field holding the adapter';
  }
  if (manifest.adapterField && !fieldKeys.has(manifest.adapterField)) {
    return `adapterField "${manifest.adapterField}" does not name a declared credential field`;
  }
  return null;
}

/**
 * Returns a refusal reason if `manifest.modeOptions` (if any) is malformed.
 * Keys must mirror `modeLabels` (a mode with a string label → option object;
 * an adapter-keyed mode → adapter → option object), `label`/`explanation`
 * are non-empty strings, `fields` name declared credential fields — and never
 * the mode or adapter field themselves (the choice sets those).
 */
export function invalidModeOptionsReason(
  manifest: Pick<IntegrationManifest, 'modeOptions' | 'modeLabels' | 'adapterField' | 'simulation' | 'credentials'>,
): string | null {
  const opts = manifest.modeOptions;
  if (opts === undefined || opts === null) return null;
  if (typeof opts !== 'object' || Array.isArray(opts)) return 'modeOptions must be an object keyed like modeLabels';
  if (!manifest.simulation || !manifest.modeLabels) return 'modeOptions is set but this manifest declares no "simulation" marker and modeLabels';
  const fieldKeys = new Set(manifest.credentials?.fields?.map(f => f.key) ?? []);
  const chosenByChoice = new Set([manifest.simulation.field, manifest.adapterField].filter((k): k is string => !!k));
  const checkOption = (at: string, o: unknown): string | null => {
    if (o === null || typeof o !== 'object' || Array.isArray(o)) return `${at} must be an object`;
    const e = o as Record<string, unknown>;
    const extra = Object.keys(e).find(k => !['label', 'explanation', 'fields'].includes(k));
    if (extra) return `${at} has unknown key "${extra}"`;
    for (const k of ['label', 'explanation'] as const) {
      if (e[k] !== undefined && (typeof e[k] !== 'string' || (e[k] as string).trim().length === 0)) return `${at}.${k} must be a non-empty string`;
    }
    if (e.fields !== undefined) {
      if (!Array.isArray(e.fields) || e.fields.length === 0 || !e.fields.every(f => typeof f === 'string')) return `${at}.fields must be a non-empty list of credential field keys`;
      for (const f of e.fields as string[]) {
        if (!fieldKeys.has(f)) return `${at}.fields names "${f}", which is not a declared credential field`;
        if (chosenByChoice.has(f)) return `${at}.fields must not name "${f}" — the choice itself sets it`;
      }
    }
    return null;
  };
  for (const [mode, value] of Object.entries(opts)) {
    const label = manifest.modeLabels[mode];
    if (label === undefined) return `modeOptions.${mode} has no matching modeLabels entry`;
    if (typeof label === 'string') {
      const r = checkOption(`modeOptions.${mode}`, value);
      if (r) return r;
      continue;
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return `modeOptions.${mode} must be an object keyed by adapter value`;
    for (const [adapter, o] of Object.entries(value as Record<string, unknown>)) {
      if (!(adapter in label)) return `modeOptions.${mode}.${adapter} has no matching modeLabels entry`;
      const r = checkOption(`modeOptions.${mode}.${adapter}`, o);
      if (r) return r;
    }
  }
  return null;
}

/**
 * Returns a refusal reason if `oauth.forOption` (if any) does not name an option
 * of this manifest's own mode choice: the manifest needs `simulation` and
 * `modeLabels`, the mode must exist there, and the adapter is given exactly when
 * that mode is adapter-keyed.
 */
export function invalidOAuthForOptionReason(
  manifest: Pick<IntegrationManifest, 'oauth' | 'simulation' | 'modeLabels'>,
): string | null {
  const f = manifest.oauth?.forOption;
  if (f === undefined) return null;
  if (f === null || typeof f !== 'object' || Array.isArray(f)) return 'oauth.forOption must be an object { mode, adapter? }';
  const extra = Object.keys(f).find(k => k !== 'mode' && k !== 'adapter');
  if (extra) return `oauth.forOption has unknown key "${extra}"`;
  if (typeof f.mode !== 'string' || f.mode.length === 0) return 'oauth.forOption.mode must be a non-empty string';
  if (f.adapter !== undefined && (typeof f.adapter !== 'string' || f.adapter.length === 0)) {
    return 'oauth.forOption.adapter must be a non-empty string';
  }
  if (!manifest.simulation || !manifest.modeLabels) return 'oauth.forOption needs a mode choice ("simulation" marker and modeLabels)';
  const label = manifest.modeLabels[f.mode];
  if (label === undefined) return `oauth.forOption.mode "${f.mode}" has no modeLabels entry`;
  if (typeof label === 'string') {
    return f.adapter === undefined ? null : `oauth.forOption.adapter is not allowed: mode "${f.mode}" has no adapters`;
  }
  if (f.adapter === undefined) return `oauth.forOption.adapter is required: mode "${f.mode}" is keyed by adapter`;
  return f.adapter in label ? null : `oauth.forOption.adapter "${f.adapter}" has no modeLabels entry under "${f.mode}"`;
}

/**
 * Returns a refusal reason if `manifest.replaces` (if any) is malformed: a
 * non-empty list of `{ id, set? }`, ids are slugs other than the manifest's own,
 * and `set` writes only declared credential fields with string values.
 */
export function invalidReplacesReason(
  manifest: Pick<IntegrationManifest, 'id' | 'replaces' | 'credentials'>,
): string | null {
  const r = manifest.replaces;
  if (r === undefined) return null;
  if (!Array.isArray(r) || r.length === 0) return 'replaces must be a non-empty list of { id, set? }';
  const fieldKeys = new Set(manifest.credentials?.fields?.map(f => f.key) ?? []);
  const seen = new Set<string>();
  for (const [i, e] of r.entries()) {
    const at = `replaces[${i}]`;
    if (e === null || typeof e !== 'object' || Array.isArray(e)) return `${at} must be an object { id, set? }`;
    const extra = Object.keys(e).find(k => k !== 'id' && k !== 'set');
    if (extra) return `${at} has unknown key "${extra}"`;
    if (typeof e.id !== 'string' || !SIGN_IN_GROUP_ID.test(e.id)) return `${at}.id must be a connector id (lowercase letters, digits, "-")`;
    if (e.id === manifest.id) return `${at}.id must not be the connector's own id`;
    if (seen.has(e.id)) return `${at}.id "${e.id}" is listed twice`;
    seen.add(e.id);
    if (e.set !== undefined) {
      if (e.set === null || typeof e.set !== 'object' || Array.isArray(e.set)) return `${at}.set must be an object of credential values`;
      for (const [k, v] of Object.entries(e.set)) {
        if (!fieldKeys.has(k)) return `${at}.set names "${k}", which is not a declared credential field`;
        if (typeof v !== 'string') return `${at}.set.${k} must be a string`;
      }
    }
  }
  return null;
}

// ─── Shared sign-in groups ──────────────────────────────────────────────────

const SIGN_IN_GROUP_ID = /^[a-z][a-z0-9-]*$/;

/**
 * Shape check for `oauth.signInGroup` on ONE manifest. A group needs an `oauth`
 * block (nothing to share otherwise), a lowercase slug id (it becomes part of
 * the vault entry name `sign-in:<id>`), and a display name.
 */
export function invalidSignInGroupReason(
  manifest: Pick<IntegrationManifest, 'oauth'>,
): string | null {
  const g = manifest.oauth?.signInGroup;
  if (g === undefined) return null;
  if (g === null || typeof g !== 'object' || Array.isArray(g)) {
    return 'oauth.signInGroup must be an object { id, name }';
  }
  if (typeof g.id !== 'string' || !SIGN_IN_GROUP_ID.test(g.id)) {
    return 'oauth.signInGroup.id must be a lowercase slug (letters, digits, "-"), e.g. "google"';
  }
  if (typeof g.name !== 'string' || g.name.trim().length === 0) {
    return 'oauth.signInGroup.name must be a non-empty string';
  }
  return null;
}

/**
 * One sign-in means one provider, one client, one token slot. A member that
 * disagrees with the group's first member on any of these could not be served
 * by the shared token, so it is refused rather than half-shared. Scopes are
 * NOT compared: the sign-in requests the union of the members' scopes.
 */
export function invalidSignInGroupMismatchReason(
  manifest: Pick<IntegrationManifest, 'id' | 'oauth'>,
  first: Pick<IntegrationManifest, 'id' | 'oauth'>,
): string | null {
  const a = manifest.oauth;
  const b = first.oauth;
  if (!a?.signInGroup || !b?.signInGroup) return null;
  const g = a.signInGroup.id;
  if (a.signInGroup.name !== b.signInGroup.name) {
    return `signInGroup "${g}" is named "${a.signInGroup.name}" here but "${b.signInGroup.name}" in ${first.id}`;
  }
  const same = (x: unknown, y: unknown) => JSON.stringify(sortKeys(x)) === JSON.stringify(sortKeys(y));
  for (const field of ['authUrl', 'tokenUrl', 'revokeUrl', 'tokenStorage', 'credentialKeys', 'extraParams'] as const) {
    if (!same(a[field] ?? null, b[field] ?? null)) {
      return `signInGroup "${g}": oauth.${field} differs from ${first.id} — members of one sign-in must agree on it`;
    }
  }
  return null;
}

function sortKeys(v: unknown): unknown {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([x], [y]) => x < y ? -1 : 1).map(([k, val]) => [k, sortKeys(val)]));
}

export interface SignInGroupInfo {
  id: string;
  name: string;
  /** Connector ids, in manifest order. */
  members: string[];
  /** Union of the members' scopes, in first-seen order — what ONE sign-in requests. */
  scopes: string[];
}

/** The groups declared by a set of manifests. Pure; the list the UI draws one card per group from. */
export function computeSignInGroups(list: Array<Pick<IntegrationManifest, 'id' | 'oauth'>>): SignInGroupInfo[] {
  const groups = new Map<string, SignInGroupInfo>();
  for (const m of list) {
    const g = m.oauth?.signInGroup;
    if (!g) continue;
    let info = groups.get(g.id);
    if (!info) {
      info = { id: g.id, name: g.name, members: [], scopes: [] };
      groups.set(g.id, info);
    }
    info.members.push(m.id);
    for (const s of m.oauth?.scopes ?? []) if (!info.scopes.includes(s)) info.scopes.push(s);
  }
  return Array.from(groups.values());
}

// ─── report declaration ─────────────────────────────────────────────────────

const REPORT_KEYS = new Set(['system', 'label', 'cases', 'tables']);
const REPORT_TABLE_KEYS = new Set(['name', 'required', 'record', 'matchBy', 'causingTicket', 'refusalTime', 'time']);
const REPORT_TIME_KEYS = new Set(['column', 'ticket']);
const REPORT_SYSTEM_RE = /^[a-z][a-z0-9-]*$/;

const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/**
 * Returns a refusal reason if `manifest.report` (if any) is malformed, or null
 * if absent/well-formed. The export is run as `<mcp.command> export`, so a
 * report connector must declare its command.
 */
export function invalidManifestReportReason(manifest: Pick<IntegrationManifest, 'report' | 'mcp'>): string | null {
  const r = manifest.report as unknown;
  if (r === undefined) return null;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return 'report must be an object';
  const o = r as Record<string, unknown>;
  const extra = Object.keys(o).find(k => !REPORT_KEYS.has(k));
  if (extra) return `report has unknown key "${extra}"`;
  if (!isText(o.system) || !REPORT_SYSTEM_RE.test(o.system)) return 'report.system must be a lowercase name (a-z, 0-9, -)';
  if (!isText(o.label)) return 'report.label must be a non-empty string';
  if (o.cases !== undefined && typeof o.cases !== 'boolean') return 'report.cases must be a boolean';
  if (!isText(manifest.mcp?.command)) return 'report needs mcp.command: the export runs as "<mcp.command> export"';
  if (!Array.isArray(o.tables) || o.tables.length === 0) return 'report.tables must be a non-empty array';
  const names = new Set<string>();
  for (const [i, t] of o.tables.entries()) {
    const at = `report.tables[${i}]`;
    if (!t || typeof t !== 'object' || Array.isArray(t)) return `${at} must be an object`;
    const tt = t as Record<string, unknown>;
    const extraKey = Object.keys(tt).find(k => !REPORT_TABLE_KEYS.has(k));
    if (extraKey) return `${at} has unknown key "${extraKey}"`;
    if (!isText(tt.name)) return `${at}.name must be a non-empty string`;
    if (names.has(tt.name)) return `${at}.name "${tt.name}" is declared twice`;
    names.add(tt.name);
    if (tt.required !== undefined && typeof tt.required !== 'boolean') return `${at}.required must be a boolean`;
    const rec = tt.record;
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return `${at}.record must be an object`;
    if (!isText((rec as Record<string, unknown>).kind)) return `${at}.record.kind must be a non-empty string`;
    if (Object.values(rec).some(v => typeof v !== 'string')) return `${at}.record values must be strings`;
    if (tt.matchBy !== undefined && (!Array.isArray(tt.matchBy) || tt.matchBy.length === 0 || !tt.matchBy.every(isText))) {
      return `${at}.matchBy must be a non-empty array of column names`;
    }
    if (tt.causingTicket !== undefined && !isText(tt.causingTicket)) return `${at}.causingTicket must be a column name`;
    if (tt.refusalTime !== undefined && !isText(tt.refusalTime)) return `${at}.refusalTime must be a column name`;
    // The reporting window dates every row by it: without it the table would be invisible in every report.
    const time = tt.time as Record<string, unknown> | undefined;
    if (!time || typeof time !== 'object' || Array.isArray(time)) return `${at}.time must say when a row came into being: { "column": ..., "ticket"?: ... }`;
    const extraTimeKey = Object.keys(time).find(k => !REPORT_TIME_KEYS.has(k));
    if (extraTimeKey) return `${at}.time has unknown key "${extraTimeKey}"`;
    if (!isText(time.column)) return `${at}.time.column must be a column name`;
    if (time.ticket !== undefined && !isText(time.ticket)) return `${at}.time.ticket must be a column name`;
  }
  return null;
}

/** Why `manifest.report` cannot join the already loaded ones: the same system twice, or a second case source. */
export function reportConflictReason(
  manifest: Pick<IntegrationManifest, 'report'>,
  loaded: Array<Pick<IntegrationManifest, 'id' | 'report'>>,
): string | null {
  const r = manifest.report;
  if (!r) return null;
  const same = loaded.find(m => m.report?.system === r.system);
  if (same) return `report.system "${r.system}" is already declared by ${same.id}`;
  const cases = r.cases ? loaded.find(m => m.report?.cases) : undefined;
  if (cases) return `report.cases is already declared by ${cases.id}`;
  return null;
}

// ─── Module state ───────────────────────────────────────────────────────────

const manifests = new Map<string, IntegrationManifest>();
/** Set once loadManifests() ran in this process, whatever it found. */
let manifestsLoaded = false;

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Load all integration manifests from disk.
 * Returns the number of manifests loaded.
 */
export function loadManifests(integrationsDir?: string): number {
  manifestsLoaded = true;
  return readManifestDir(manifestDir(integrationsDir), manifests);
}

/** The directory loadManifests() reads: the argument, else SUVEREN_MANIFESTS_DIR, else the gateway's own. */
export function manifestDir(integrationsDir?: string, here: string = import.meta.dirname ?? __dirname): string {
  if (integrationsDir) return resolve(integrationsDir);
  if (process.env.SUVEREN_MANIFESTS_DIR && !underItPolicy()) return resolve(process.env.SUVEREN_MANIFESTS_DIR);
  // An installed gateway: its own folder, found from where this code runs (never from the environment).
  const bundled = bundledPaths(here);
  if (bundled) return bundled.manifests;
  // The gateway's own content/integrations. From the source this file is apps/mcp-server/src/lib (four levels up); the built
  // server is bundled into apps/mcp-server/dist (three levels up). The released package sets SUVEREN_MANIFESTS_DIR itself
  // (bundle/server.js); a gateway run from a checkout's build had no manifests at all without this second place.
  const fromSource = join(here, '..', '..', '..', '..', 'content', 'integrations');
  const fromDist = join(here, '..', '..', '..', 'content', 'integrations');
  return resolve(existsSync(join(fromSource, 'index.json')) || !existsSync(join(fromDist, 'index.json')) ? fromSource : fromDist);
}

/**
 * Every check a manifest must pass, in order; the first refusal reason, or null. `loaded` is what is already
 * registered: the checks that compare manifests (a shared sign-in group, a report system) read it. One definition,
 * used by the start-up load and by `suveren-gateway check-manifest`, so the two can never disagree.
 */
export function manifestRefusalReason(manifest: IntegrationManifest, loaded: IntegrationManifest[]): string | null {
  const pinReason = invalidNpmPinReason(manifest);
  if (pinReason) {
    return pinReason;
  }
  const previewReason = invalidManifestPreviewReason(manifest);
  if (previewReason) {
    return previewReason;
  }
  const internalReason = invalidManifestInternalReason(manifest);
  if (internalReason) {
    return internalReason;
  }
  const nonContentReason = invalidManifestNonContentArgsReason(manifest);
  if (nonContentReason) {
    return nonContentReason;
  }
  const approvalViewReason = invalidManifestApprovalViewReason(manifest);
  if (approvalViewReason) {
    return approvalViewReason;
  }
  const readAlsoReason = invalidManifestReadAlsoUnderReason(manifest);
  if (readAlsoReason) {
    return readAlsoReason;
  }
  const messageReason = invalidManifestMessageReason(manifest);
  if (messageReason) {
    return messageReason;
  }
  const mappingReason = invalidManifestExecutionMappingReason(manifest);
  if (mappingReason) {
    return mappingReason;
  }
  const linksReason = invalidProposalLinksReason(manifest as IntegrationManifest & { proposalLinks?: unknown });
  if (linksReason) {
    return linksReason;
  }
  const settingArgsReason = invalidManifestSettingArgsReason(manifest);
  if (settingArgsReason) {
    return settingArgsReason;
  }
  const contextReason = invalidManifestContextReason(manifest);
  if (contextReason) {
    return contextReason;
  }
  const overrideProfilesReason = invalidManifestOverrideProfilesReason(manifest);
  if (overrideProfilesReason) {
    return overrideProfilesReason;
  }
  const summaryScopeReason = invalidSummaryScopeReason(manifest);
  if (summaryScopeReason) {
    return summaryScopeReason;
  }
  const readGateReason = invalidManifestReadGateReason(manifest);
  if (readGateReason) {
    return readGateReason;
  }
  const ageEnforcementReason = invalidManifestAgeEnforcementReason(manifest);
  if (ageEnforcementReason) {
    return ageEnforcementReason;
  }
  if (manifest.localOnly !== undefined && typeof manifest.localOnly !== 'boolean') {
    return `localOnly must be a boolean`;
  }
  if (manifest.localOnly === true && manifest.simulation) {
    return `localOnly and simulation exclude each other`;
  }
  const documentsReason = invalidManifestDocumentsReason(manifest);
  if (documentsReason) {
    return documentsReason;
  }
  const statusReason = invalidManifestStatusReason(manifest);
  if (statusReason) {
    return statusReason;
  }
  const attachmentsReason = invalidManifestAttachmentsReason(manifest);
  if (attachmentsReason) {
    return attachmentsReason;
  }
  const valuesReason = invalidManifestValuesReason(manifest);
  if (valuesReason) {
    return valuesReason;
  }
  const limitWordsReason = invalidLimitWordsReason(manifest);
  if (limitWordsReason) {
    return limitWordsReason;
  }
  const networkReason = invalidNetworkReason(manifest);
  if (networkReason) {
    return networkReason;
  }
  const modeLabelsReason = invalidModeLabelsReason(manifest)
    // modeNotes (a short line under the card title per mode, e.g. "On this
    // computer — no shared access") has exactly modeLabels' shape.
    ?? (manifest.modeNotes ? invalidModeLabelsReason({ ...manifest, modeLabels: manifest.modeNotes })?.replace(/modeLabels/g, 'modeNotes') ?? null : null)
    ?? invalidModeOptionsReason(manifest);
  if (modeLabelsReason) {
    return modeLabelsReason;
  }
  const forOptionReason = invalidOAuthForOptionReason(manifest);
  if (forOptionReason) {
    return forOptionReason;
  }
  const replacesReason = invalidReplacesReason(manifest);
  if (replacesReason) {
    return replacesReason;
  }
  const groupReason = invalidSignInGroupReason(manifest);
  if (groupReason) {
    return groupReason;
  }
  const reportReason = invalidManifestReportReason(manifest)
    ?? reportConflictReason(manifest, loaded.filter(m => m.id !== manifest.id));
  if (reportReason) {
    return reportReason;
  }
  const groupId = manifest.oauth?.signInGroup?.id;
  if (groupId) {
    const first = loaded.find(m => m.oauth?.signInGroup?.id === groupId);
    const mismatch = first ? invalidSignInGroupMismatchReason(manifest, first) : null;
    if (mismatch) {
      return mismatch;
    }
  }
  return null;
}

/**
 * Reads and checks every manifest `dir`'s index names into `into` — the
 * registry for loadManifests(), a private map otherwise. Checks that compare
 * manifests (a shared sign-in group, a report system) see what `into` holds.
 */
function readManifestDir(dir: string, into: Map<string, IntegrationManifest>): number {
  const manifests = into;
  const indexPath = join(dir, 'index.json');

  if (!existsSync(indexPath)) {
    console.error(`[ManifestLoader] No index.json found at ${indexPath}, skipping manifest loading`);
    return 0;
  }

  let index: ManifestIndex;
  try {
    index = JSON.parse(readFileSync(indexPath, 'utf-8'));
  } catch (err) {
    console.error(`[ManifestLoader] Failed to parse ${indexPath}:`, err);
    return 0;
  }

  let loaded = 0;
  for (const [id, relativePath] of Object.entries(index.integrations)) {
    const manifestPath = join(dir, relativePath);
    try {
      const manifest: IntegrationManifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
      const reason = manifestRefusalReason(manifest, Array.from(manifests.values()));
      if (reason) {
        console.error(`[ManifestLoader] Refusing manifest ${id} (${manifestPath}): ${reason}`);
        continue;
      }
      manifests.set(id, manifest);
      loaded++;
    } catch (err) {
      console.error(`[ManifestLoader] Failed to load manifest ${id} from ${manifestPath}:`, err);
    }
  }

  console.error(`[ManifestLoader] Loaded ${loaded} integration manifest(s) from ${dir}`);
  return loaded;
}

/** Ids of the manifests a company put in its own folder (company-connectors.ts). Not in the bundled set. */
const companyManifestIds = new Set<string>();

/** Register a manifest that already passed every check (company-connectors.ts). */
export function registerCompanyManifest(manifest: IntegrationManifest): void {
  manifests.set(manifest.id, manifest);
  companyManifestIds.add(manifest.id);
}

/** For tests: forget the company's manifests (the bundled ones stay). */
export function _unregisterCompanyManifestsForTests(): void {
  for (const id of companyManifestIds) manifests.delete(id);
  companyManifestIds.clear();
}

/** Whether this connector's manifest came from the company's own folder. */
export function isCompanyManifest(id: string): boolean {
  return companyManifestIds.has(id);
}

/**
 * Get a specific integration manifest by ID.
 */
export function getManifest(id: string): IntegrationManifest | undefined {
  return manifests.get(id);
}

/**
 * Get all loaded integration manifests.
 */
export function getAllManifests(): IntegrationManifest[] {
  return Array.from(manifests.values());
}

/** The gateway's own manifests, read once, never registered — see getManifestsOrOwn(). */
let ownManifests: IntegrationManifest[] | undefined;

/**
 * The loaded manifests; before loadManifests() has run in this process, the
 * gateway's own (what loadManifests() would load), read once and NOT
 * registered — so a module used outside the gateway's startup too (the report
 * verifier in a test or a CLI) sees the shipped declarations without changing
 * what getManifest() answers for anyone else. The running gateway always
 * loads at startup, so it always gets the loaded set.
 */
export function getManifestsOrOwn(): IntegrationManifest[] {
  if (manifestsLoaded) return getAllManifests();
  if (!ownManifests) {
    const own = new Map<string, IntegrationManifest>();
    readManifestDir(manifestDir(), own);
    ownManifests = Array.from(own.values());
  }
  return ownManifests;
}

/** Declared shared sign-in groups across all loaded manifests. */
export function getSignInGroups(): SignInGroupInfo[] {
  return computeSignInGroups(getAllManifests());
}
