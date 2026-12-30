/**
 * AU3/AU5 wire shapes — the interface contract in
 * temp/briefs/au3-au5-brief.md ("Control plane — GET /proposal-status/:id/preview").
 * The UI card is built in parallel against exactly this; don't change field
 * names here without the owner.
 */

export interface PreviewBody {
  structured?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  text?: string;
}

export interface PreviewVersionInfo {
  field: string;
  approved: string | number;
  current: string | number;
  stale: boolean;
  /** Only present when `stale` — the current read's body, for a side-by-side compare. */
  currentBody?: PreviewBody;
}

/** AU8 — a read's outcome where "nothing to read" (no_target) is itself a
 *  valid, non-error outcome (see apps/mcp-server/src/lib/preview.ts). */
export type PreviewReadOutcome =
  | { status: 'ok'; body: PreviewBody }
  | { status: 'unavailable'; reason: 'no_connector' | 'connector_error' | 'timeout'; message?: string }
  | { status: 'not_found'; message?: string }
  | { status: 'none'; reason: 'no_target' };

/** AU8 — optional per-tool rendering hints (manifest `display`) — see
 *  tool-gating-types.ts `ToolDisplayHints` in apps/mcp-server. */
export interface ToolDisplayHints {
  order?: string[];
  money?: string[];
  currencyField?: string;
  percent?: string[];
  hidden?: string[];
  /** Field path -> label. See apps/mcp-server/src/lib/tool-gating-types.ts
   *  `ToolDisplayHints.labels` for the full path grammar. */
  labels?: Record<string, string>;
}

/** AU8 — one declared read's outcome within a multi-read preview. */
export interface PreviewReadSection {
  tool: string;
  attach?: string;
  forEach?: string;
  /** Rendering aid — see apps/mcp-server/src/lib/preview.ts's doc comment. */
  sourceArg?: string;
  fields?: string[];
  result?: PreviewReadOutcome;
  elements?: PreviewReadOutcome[];
  overflow?: { shown: number; total: number };
  version?: PreviewVersionInfo;
  /** See apps/mcp-server/src/lib/tool-gating-types.ts `PreviewReadConfig.kind`. */
  kind?: 'document';
  /** The read is the record the action changes (manifest declares `version` on it). */
  target?: true;
  /** With `target`: the action argument that carries the record's version (the manifest's `version.arg`). */
  versionArg?: string;
}

/**
 * What the MCP server's POST /internal/preview answers — identical to
 * {@link PreviewResponse}'s 'ok' branch minus `readAt`, which the control
 * plane stamps on relay (the read happens inside that call, so the MCP
 * server's own clock is the honest one; the control plane just can't see it
 * from outside).
 */
export type InternalPreviewResult =
  | { status: 'none'; reason?: 'no_target' }
  | { status: 'unavailable'; reason: 'no_connector' | 'connector_error' | 'timeout'; message?: string }
  | { status: 'not_found'; message?: string }
  | {
      status: 'ok';
      integration: string;
      tool: string;
      body: PreviewBody;
      version?: PreviewVersionInfo;
      /** Manifest-declared `preview.fields` — see tool-gating-types.ts in apps/mcp-server. */
      fields?: string[];
      /** The read is the record the action changes (manifest `version` declared) — see apps/mcp-server preview.ts. */
      target?: true;
      /** With `target`: the action argument that carries the record's version (the manifest's `version.arg`). */
      versionArg?: string;
      /** The read is the gateway's own description of the proposal (a builtin), not a system's record. */
      describesProposal?: true;
    }
  /** AU8 — several reads (manifest `preview` is a list). Distinguished from
   *  the single-read "ok" above by `reads` (never both on the same object). */
  | { status: 'ok'; integration: string; reads: PreviewReadSection[]; display?: ToolDisplayHints };

/** GET /proposal-status/:id/preview's response (always 200 unless auth/proposal fetch fails). */
export type PreviewResponse =
  | { status: 'none'; reason?: 'no_target' }
  | { status: 'unavailable'; reason: 'no_connector' | 'connector_error' | 'timeout'; message?: string }
  /** R3-1: a colleague's request — the records are on the owner's computer; nothing was read here. */
  | { status: 'unavailable'; reason: 'not_this_computer' }
  | { status: 'not_found'; message?: string }
  | {
      status: 'ok';
      integration: string;
      tool: string;
      readAt: number;
      body: PreviewBody;
      version?: PreviewVersionInfo;
      fields?: string[];
      /** The read is the record the action changes (manifest `version` declared) — see apps/mcp-server preview.ts. */
      target?: true;
      /** With `target`: the action argument that carries the record's version (the manifest's `version.arg`). */
      versionArg?: string;
      /** The read is the gateway's own description of the proposal (a builtin), not a system's record. */
      describesProposal?: true;
    }
  | { status: 'ok'; integration: string; readAt: number; reads: PreviewReadSection[]; display?: ToolDisplayHints };

/** GET /proposal-status/:id/outcome's response. */
export interface ProposalOutcome {
  state: 'none' | 'intent' | 'done' | 'failed';
  outcome?: 'refused' | 'changed' | 'not_run';
  detail?: string;
  at?: number;
  /** With `not_run`: the gateway stopped between the ticket and the run and did not resume it. */
  cause?: 'stopped';
  /** With `intent`: the process that started it is gone, so how it ended will never be written. */
  unknown?: true;
}
