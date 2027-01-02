/**
 * MCP Bridge — internal communication from control-plane to MCP server.
 *
 * All calls go to http://127.0.0.1:3431/internal/* (local dev) or :3030 (Docker).
 * The dev script overrides via SUVEREN_MCP_INTERNAL_URL since dev MCP runs
 * on 3431 (npm CLI keeps 3430 to stay parallel-runnable).
 * Every request is signed and its body sealed under the shared secret, and every answer must carry the MCP
 * server's signature (lib/internal-auth.ts). The secret itself is never sent. The session and the vault keys go out
 * only after a fresh challenge the MCP server answered (provePeer).
 */

import { isGatewayOwnCredential } from './gateway-own-credentials';
import { ShippedUnreadable, type ShippedProfile } from './shipped-profiles';
import { internalFetch, provePeer, type InternalInit } from './internal-auth';
import type { McpSessionReason } from './session-reasons';
import type { InternalPreviewResult } from './preview-types';
import type { RequestContextResult } from './request-context-types';
import type { AttachmentPreviewResult, SealedAttachmentRef } from './attachment-preview-types';

export const MCP_BASE = process.env.SUVEREN_MCP_INTERNAL_URL ?? 'http://127.0.0.1:3430';

let internalSecret = '';

export function setInternalSecret(secret: string): void {
  internalSecret = secret;
}

/** The secret calls are signed with (test stand-ins of the MCP server sign their answers with it). */
export function getInternalSecret(): string {
  return internalSecret;
}

/** `fetch` to the MCP server: signed, body sealed, answer checked (lib/internal-auth.ts). Headers given are ignored. */
function mcpFetch(url: string, init: InternalInit & { headers?: unknown } = {}): Promise<globalThis.Response> {
  return internalFetch(url, 'mcp', internalSecret, { method: init.method, body: init.body, signal: init.signal ?? undefined })
    .then(res => { mcpAnswered = true; return res; });
}
/** Has the MCP server answered since this process started? After that, a silent one is not "still starting". */
let mcpAnswered = false;

/** Before the session or a vault key leaves: the program on the MCP port must answer a fresh challenge. */
function proveMcp(): Promise<void> {
  return provePeer(MCP_BASE, 'mcp', internalSecret);
}

export async function configure(sessionCookie: string, vaultKeyHex?: string): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    await proveMcp();
    const res = await mcpFetch(`${MCP_BASE}/internal/configure`, {
      method: 'POST',
      body: JSON.stringify({ sessionCookie, vaultKeyHex }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Unknown error' }));
      throw new Error(`MCP configure failed: ${(err as { error: string }).error}`);
    }
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Push "the AS session ended" to the MCP server. Called by the control
 * plane's session-lock procedure so `spClient.isUnlocked()` there becomes
 * false too — needed when the CONTROL PLANE is what learned it ended (its
 * own /api proxy saw the 401), since the MCP server has no other way to
 * find out. When the MCP server detected it first (one of ITS calls 401ed),
 * it already cleared its own cookie synchronously before this even fires —
 * this call is then a harmless no-op there.
 */
/**
 * @param reason The REAL reason this process is locking (session-lock.ts) —
 *   forwarded so the MCP server's `spClient.getLockReason()` (and thus what
 *   an agent is told, see locked-notice.ts) says why, instead of always
 *   defaulting to "your sign-in ended" regardless of the actual cause.
 */
/**
 * The vault key changed (the move to an unlock password): the MCP server
 * re-seals the stores it holds under the new key and switches to it, in one
 * step; safe to repeat. Throws unless it answered 200.
 */
export async function rekeyMcp(oldKeyHex: string, newKeyHex: string): Promise<void> {
  await proveMcp();
  const res = await mcpFetch(`${MCP_BASE}/internal/rekey`, {
    method: 'POST',
    body: JSON.stringify({ oldKeyHex, newKeyHex }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`MCP rekey failed: ${res.status}`);
}

/** Which of the two keys the MCP server's stores are sealed with, as the server itself reports it. */
export async function mcpKeyState(oldKeyHex: string, newKeyHex: string): Promise<{ sealedWith: 'old' | 'new' | 'mixed' | 'empty' }> {
  await proveMcp();
  const res = await mcpFetch(`${MCP_BASE}/internal/key-state`, {
    method: 'POST',
    body: JSON.stringify({ oldKeyHex, newKeyHex }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`MCP key-state failed: ${res.status}`);
  const body = await res.json() as { sealedWith?: unknown };
  if (body.sealedWith !== 'old' && body.sealedWith !== 'new' && body.sealedWith !== 'mixed' && body.sealedWith !== 'empty') {
    throw new Error('MCP key-state: unreadable answer');
  }
  return { sealedWith: body.sealedWith };
}

export const mcpRekeyClient = { state: mcpKeyState, rekey: rekeyMcp };

/**
 * Drop the Authority Server session in the MCP server, with the reason the AI is told: `locked` = Logout on the page,
 * `reconnecting` = a device session dropped while the vault stays open, `device-refused` = the Authority Server refused
 * this computer's sign-in for good, `device-alarm` = this gateway refused the device chain the Authority Server showed, none = the session ended (the default there). See session-reasons.ts.
 */
export async function unconfigureSession(reason?: McpSessionReason): Promise<void> {
  const res = await mcpFetch(`${MCP_BASE}/internal/clear-session`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
    // A hanging MCP server must not hold a sign-in answer or a logout.
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) {
    throw new Error(`MCP clear-session failed: ${res.status}`);
  }
}

export async function pushGateContent(data: {
  authorizationId?: string;
  boundsHash?: string;
  contextHash?: string;
  context?: Record<string, string | number>;
  contextLabels?: Record<string, Record<string, string>>;
  path?: string;
  gateContent: Record<string, string>;
}): Promise<void> {
  const res = await mcpFetch(`${MCP_BASE}/internal/gate-content`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Unknown error' }));
    throw new Error(`MCP pushGateContent failed: ${(err as { error: string }).error}`);
  }
}

export async function pushServiceCredentials(
  serviceId: string,
  credentials: Record<string, string>,
): Promise<void> {
  // The gateway's own credentials (reading key, AI provider key, group sign-ins) never go to the MCP server (A1-1).
  if (isGatewayOwnCredential(serviceId)) return;
  await proveMcp();
  const res = await mcpFetch(`${MCP_BASE}/internal/service-credentials`, {
    method: 'POST',
    body: JSON.stringify({ serviceId, credentials }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Unknown error' }));
    throw new Error(`MCP pushServiceCredentials failed: ${(err as { error: string }).error}`);
  }
}

/**
 * Trigger the MCP to sweep its registry and start every enabled integration
 * whose credentials are now resolvable. Intended to be called by the CP
 * AFTER all vault credentials have been pushed on login/unlock, as a
 * belt-and-suspenders pass that catches envKey/credId naming mismatches
 * the per-credential `pushServiceCredentials → startIntegrationForService`
 * path would miss.
 */
export async function startPendingIntegrations(): Promise<{ running: string[] }> {
  const res = await mcpFetch(`${MCP_BASE}/internal/start-pending-integrations`, {
    method: 'POST',
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Unknown error' }));
    throw new Error(`MCP startPendingIntegrations failed: ${(err as { error: string }).error}`);
  }
  return res.json() as Promise<{ running: string[] }>;
}

export async function resyncGates(): Promise<{ synced: number }> {
  const res = await mcpFetch(`${MCP_BASE}/internal/resync-gates`, {
    method: 'POST',
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Unknown error' }));
    throw new Error(`MCP resyncGates failed: ${(err as { error: string }).error}`);
  }
  return res.json() as Promise<{ synced: number }>;
}

/** A mandate the person replaced; not honoured on this gateway (mcp-server replaced-mandates.ts). */
export interface ReplacedMandateEntry {
  authorizationId: string;
  replacedBy: string;
  since: number;
  attempts: number;
  lastError?: string;
  lastAttemptAt?: number;
}

async function replacedCall(method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await mcpFetch(`${MCP_BASE}/internal/replaced-mandates${path}`, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `status ${res.status}` }));
    throw new Error(`MCP replaced-mandates ${method} failed: ${(err as { error: string }).error}`);
  }
  return res.json();
}

/** Stop honouring `authorizationId` on this gateway: it was replaced by `replacedBy`. */
export async function recordReplacedMandate(authorizationId: string, replacedBy: string): Promise<void> {
  await replacedCall('POST', '', { authorizationId, replacedBy });
}

export async function listReplacedMandates(): Promise<ReplacedMandateEntry[]> {
  const body = (await replacedCall('GET', '')) as { entries?: ReplacedMandateEntry[] };
  return Array.isArray(body.entries) ? body.entries : [];
}

export async function noteReplacedRevokeAttempt(authorizationId: string, error?: string): Promise<void> {
  await replacedCall('POST', `/${encodeURIComponent(authorizationId)}/attempt`, error ? { error } : {});
}

export async function clearReplacedMandate(authorizationId: string): Promise<void> {
  await replacedCall('DELETE', `/${encodeURIComponent(authorizationId)}`);
}

/**
 * Nudge the MCP server to execute any just-committed proposals immediately,
 * so a human approval turns into a send without waiting for the poll loop.
 * Fire-and-forget: the poll remains the fallback, so failures are non-fatal.
 */
/**
 * Tell the MCP server whether the live connection to the AS is up (0.46.1, DEC-107): up, its proposal poll drops to
 * a 5-minute backup and changes arrive as {@link runCommittedProposals} nudges; down, it polls every 5 s as before.
 */
export async function setLiveStatus(up: boolean): Promise<void> {
  await mcpFetch(`${MCP_BASE}/internal/live-status`, {
    method: 'POST',
        body: JSON.stringify({ up }),
  });
}

export async function runCommittedProposals(): Promise<void> {
  await mcpFetch(`${MCP_BASE}/internal/run-committed`, {
    method: 'POST',
  });
}

/**
 * What only this gateway knows about a proposal, for a device-signed decision
 * (device-keys plan 4.2): the signed `mandate_id` of the mandate the proposal is
 * checked against and the action type the connector's manifest declares. Asked of the
 * MCP server (its verified mandate, its manifests, its own submission record), never of
 * the page. Throws when it cannot say.
 */
export async function getProposalFacts(p: { proposalId: string; authorizationId: string; tool: string; reportedActionType?: string; approverDid?: string }): Promise<{ mandateId: string; actionType: string }> {
  const res = await mcpFetch(`${MCP_BASE}/internal/proposal-facts`, {
    method: 'POST',
    body: JSON.stringify(p),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`MCP proposal-facts failed: ${res.status}`);
  const body = await res.json() as { mandateId?: unknown; actionType?: unknown };
  if (typeof body.mandateId !== 'string' || !body.mandateId || typeof body.actionType !== 'string' || !body.actionType) {
    throw new Error('MCP proposal-facts: unreadable answer');
  }
  return { mandateId: body.mandateId, actionType: body.actionType };
}

/** How long after this process started a silent MCP server is most likely still starting (both are started together). */
const STARTING_MS = 90_000;
const refusedConnection = (err: unknown): boolean => {
  const cause = (err as { cause?: { code?: unknown; errors?: Array<{ code?: unknown }> } } | null)?.cause;
  return cause?.code === 'ECONNREFUSED' || (cause?.errors ?? []).some(e => e.code === 'ECONNREFUSED');
};

/**
 * The profile versions this gateway ships: what the MCP server loaded and checks mandates against, with the hash of each copy. Throws
 * {@link ShippedUnreadable} when it cannot say, and also when it loaded none (a broken install): "none" must never read as "every
 * version is too new".
 */
export async function getShippedProfiles(uptimeMs: number = process.uptime() * 1000): Promise<ShippedProfile[]> {
  let res: globalThis.Response;
  try { res = await mcpFetch(`${MCP_BASE}/internal/profiles`, { signal: AbortSignal.timeout(10_000) }); } catch (err) {
    throw new ShippedUnreadable(`MCP profiles: ${err instanceof Error ? err.message : String(err)}`, !mcpAnswered && refusedConnection(err) && uptimeMs < STARTING_MS);
  }
  if (!res.ok) throw new ShippedUnreadable(`MCP profiles failed: ${res.status}`, false);
  const list = (await res.json().catch(() => null) as { profiles?: unknown } | null)?.profiles;
  const ok = Array.isArray(list) && list.length > 0
    && list.every(p => typeof p?.id === 'string' && p.id !== '' && typeof p.hash === 'string' && /^sha256:[0-9a-f]{64}$/.test(p.hash));
  if (!ok) throw new ShippedUnreadable('MCP profiles: no readable list', false);
  return list as ShippedProfile[];
}

/** The mandates this gateway holds back, with its own verdict code (read-only; the MCP server owns the verdicts). */
export async function getHeldBack(): Promise<Array<{ authorizationId: string; code: string; profileId?: string; ownerDid?: string; mandateId?: string; removable?: boolean }>> {
  const res = await mcpFetch(`${MCP_BASE}/internal/held-back`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`MCP held-back failed: ${res.status}`);
  const body = await res.json() as { held?: unknown };
  return Array.isArray(body.held) ? body.held as never : [];
}

/**
 * "Remove from this computer" (C4): the MCP server removes a mandate it keeps but does not use (its lib/kept-gates.ts). `not_kept`:
 * it is not such a mandate (an active one, another verdict, unknown) and nothing was removed. Throws when the server cannot say.
 */
export async function removeKeptMandate(authorizationId: string): Promise<{ removed: true } | { refused: 'not_kept' | 'bad_request' }> {
  const res = await mcpFetch(`${MCP_BASE}/internal/kept-mandate/remove`, { method: 'POST', body: JSON.stringify({ authorizationId }), signal: AbortSignal.timeout(10_000) });
  const body = await res.json().catch(() => ({})) as { ok?: unknown; removed?: unknown; code?: unknown };
  if (res.status === 200 && body.ok === true && body.removed === authorizationId) return { removed: true };
  if (res.status === 409) return { refused: 'not_kept' };
  if (res.status === 400) return { refused: 'bad_request' };
  throw new Error(`MCP kept-mandate/remove failed: ${res.status}`);
}

/** The signed mandate as the MCP server read it, plus the team terms the owner signed. A refusal comes back as `{ refusal, code }`. */
export async function getSignedMandate(authorizationId: string): Promise<{ old: import('./mandate-ceremony').SignedMandate; team: { approverDids: string[]; approvals: number | null; caps: Record<string, number> } } | { refusal: string; code: string; area?: string; version?: string }> {
  const res = await mcpFetch(`${MCP_BASE}/internal/signed-mandate`, { method: 'POST', body: JSON.stringify({ authorizationId }), signal: AbortSignal.timeout(10_000) });
  const body = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (res.status === 409) return { refusal: String(body.error ?? 'not readable'), code: String(body.code ?? 'MANDATE_NOT_READABLE'), ...(typeof body.area === 'string' ? { area: body.area } : {}), ...(typeof body.version === 'string' ? { version: body.version } : {}) };
  if (!res.ok) throw new Error(`MCP signed-mandate failed: ${res.status}`);
  return body as never;
}

// ─── Integration management ──────────────────────────────────────────────

/** Argument schemas + approvalView hints per tool, for the approval screen. */
export async function getToolDisplay(): Promise<unknown> {
  const res = await mcpFetch(`${MCP_BASE}/internal/tool-display`);
  if (!res.ok) throw new Error(`MCP tool-display failed: ${res.status}`);
  return res.json();
}

export async function getIntegrations(): Promise<unknown> {
  const res = await mcpFetch(`${MCP_BASE}/internal/integrations`, {
  });
  if (!res.ok) throw new Error('Failed to fetch integrations');
  return res.json();
}

export async function addIntegration(config: unknown): Promise<unknown> {
  const res = await mcpFetch(`${MCP_BASE}/internal/add-integration`, {
    method: 'POST',
    body: JSON.stringify(config),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Unknown error' }));
    throw new Error((err as { error: string }).error);
  }
  return res.json();
}

/**
 * Activate an integration from its manifest — constructs IntegrationConfig
 * from manifest fields and sends it to the MCP server.
 */
export async function activateIntegration(manifest: {
  id: string;
  name: string;
  mcp: { command: string; args: string[]; env?: Record<string, string> };
  credentials: {
    fields: Array<{ key: string; optional?: boolean }>;
    envMapping: Record<string, string>;
  };
  profile: string;
  toolGating?: unknown;
  npmPackage?: string;
  oauth?: { tokenStorage?: string; forOption?: unknown } | null;
  /**
   * Starting local read window for this integration. Declared by the manifest
   * so the default is per-connector data, not a hardcoded provider rule in the
   * gateway. Without it a fresh install would show "From your authorization",
   * hiding where the limit actually lives.
   */
  readPolicy?: { defaultAgeDays?: number };
}): Promise<unknown> {
  // Construct envKeys by prepending integration ID to each credential key.
  // Skip optional credential fields — the downstream server handles defaults.
  const optionalKeys = new Set(
    manifest.credentials.fields.filter(f => f.optional).map(f => f.key),
  );
  // A sign-in used by only one data-source option: its token is absent under the others,
  // so it must not block the connector from starting there.
  if (manifest.oauth?.forOption && manifest.oauth.tokenStorage) optionalKeys.add(manifest.oauth.tokenStorage);
  const envKeys: Record<string, string> = {};
  const optionalEnvKeys: Record<string, string> = {};
  for (const [envVar, credKey] of Object.entries(manifest.credentials.envMapping)) {
    if (optionalKeys.has(credKey)) {
      optionalEnvKeys[envVar] = `${manifest.id}.${credKey}`;
    } else {
      envKeys[envVar] = `${manifest.id}.${credKey}`;
    }
  }

  return addIntegration({
    id: manifest.id,
    name: manifest.name,
    command: manifest.mcp.command,
    args: manifest.mcp.args,
    env: manifest.mcp.env,
    envKeys,
    ...(Object.keys(optionalEnvKeys).length > 0 ? { optionalEnvKeys } : {}),
    profile: manifest.profile,
    toolGating: manifest.toolGating,
    npmPackage: manifest.npmPackage,
    ...(typeof manifest.readPolicy?.defaultAgeDays === 'number'
      ? { readAgeDays: manifest.readPolicy.defaultAgeDays }
      : {}),
    enabled: true,
  });
}

/**
 * Stop AND PERMANENTLY REMOVE every running integration from the registry.
 *
 * Use only when the registry's contents are no longer valid — the
 * archetypal case is switching to a different user's API key on the
 * same machine. Do NOT use this for logout: logout should leave the
 * registry intact so the same user's next session resumes their setup
 * (and so attestation-bounded agent work running in the background
 * isn't disrupted).
 */
export async function stopAndRemoveAllIntegrations(): Promise<void> {
  const data = await getIntegrations() as { integrations?: Array<{ id: string; running: boolean }> };
  if (!data?.integrations) return;
  for (const integration of data.integrations) {
    if (integration.running) {
      try {
        await removeIntegration(integration.id);
        console.error(`[MCP Bridge] Removed integration: ${integration.id}`);
      } catch (err) {
        console.error(`[MCP Bridge] Failed to remove ${integration.id}:`, err);
      }
    }
  }
}

/**
 * Stop every running integration without removing them from the
 * registry. Future "Pause all" UI control. Not currently called by
 * logout — logout deliberately leaves integrations untouched so
 * agents acting under existing attestations continue working while
 * the human is away from the UI.
 */
export async function stopAllRunning(): Promise<unknown> {
  const res = await mcpFetch(`${MCP_BASE}/internal/stop-all-running`, {
    method: 'POST',
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Unknown error' }));
    throw new Error((err as { error: string }).error);
  }
  return res.json();
}

export async function getManifests(): Promise<unknown> {
  const res = await mcpFetch(`${MCP_BASE}/internal/manifests`, {
  });
  if (!res.ok) throw new Error('Failed to fetch manifests');
  return res.json();
}

/**
 * Swap a retired connector's registry entry for its replacement's (manifest
 * `replaces`). The MCP server decides what is allowed; see
 * mcp-server/src/lib/connector-replacement.ts.
 */
export async function replaceIntegration(
  from: string, to: string, opts: { enableTarget: boolean },
): Promise<{ removedOld: boolean; targetAction: string }> {
  const res = await mcpFetch(`${MCP_BASE}/internal/replace-integration`, {
    method: 'POST',
        body: JSON.stringify({ from, to, enableTarget: opts.enableTarget }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Unknown error' }));
    throw new Error((err as { error: string }).error);
  }
  return res.json() as Promise<{ removedOld: boolean; targetAction: string }>;
}

export async function removeIntegration(id: string): Promise<unknown> {
  const res = await mcpFetch(`${MCP_BASE}/internal/remove-integration/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Unknown error' }));
    throw new Error((err as { error: string }).error);
  }
  return res.json();
}

/**
 * Set an integration's local read-age window (days), or null to clear it and
 * fall back to the signed grant bound.
 */
export async function setReadPolicy(id: string, readAgeDays: number | null): Promise<unknown> {
  const res = await mcpFetch(`${MCP_BASE}/internal/integration/${encodeURIComponent(id)}/read-policy`, {
    method: 'PATCH',
        body: JSON.stringify({ readAgeDays }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Unknown error' }));
    throw new Error((err as { error: string }).error);
  }
  return res.json();
}

export async function getGateContent(path?: string): Promise<unknown> {
  const qs = path ? `?path=${encodeURIComponent(path)}` : '';
  const res = await mcpFetch(`${MCP_BASE}/internal/gate-content${qs}`, {
  });
  if (!res.ok) throw new Error('Failed to fetch gate content');
  return res.json();
}

export async function getEnrichedAuthorizations(): Promise<unknown> {
  const res = await mcpFetch(`${MCP_BASE}/internal/authorizations`, {
  });
  if (!res.ok) throw new Error('Failed to fetch authorizations');
  return res.json();
}

/**
 * Committed proposals this gateway will not execute (no local submission
 * record) — see tools/commitments.ts's skip path. The UI's counterpart to
 * check-pending-commitments' list view.
 */
export async function getSkippedCommitments(): Promise<unknown> {
  const res = await mcpFetch(`${MCP_BASE}/internal/skipped-commitments`, {
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { code?: unknown } | null;
    throw new McpAnswerError(res.status, typeof body?.code === 'string' ? body.code : undefined, res.headers.get('retry-after') ?? undefined);
  }
  return res.json();
}

/** The MCP server answered, but not with 2xx: its status and code, so a route can pass "not yet" on as "not yet". */
export class McpAnswerError extends Error {
  constructor(readonly status: number, readonly code?: string, readonly retryAfter?: string) {
    super(`MCP server answered ${status}${code ? ` (${code})` : ''}`);
    this.name = 'McpAnswerError';
  }
}

/**
 * "Awaiting others" stand-in (2026-10-15) — see bin/http.ts's
 * `/internal/my-pending-proposals` doc comment for why this exists at all
 * (the AS has no creator-scoped proposal query yet).
 */
export async function getMyPendingProposals(): Promise<unknown> {
  const res = await mcpFetch(`${MCP_BASE}/internal/my-pending-proposals`, {
  });
  if (!res.ok) throw new Error('Failed to fetch my pending proposals');
  return res.json();
}

/**
 * Fetch the local evidence bundle: receipt archive (complete signed receipts,
 * attestation blobs, issuer keys) + gate entries (intent, context). This is
 * the copy that must survive the AS disappearing.
 */
export async function getLocalEvidence(): Promise<Record<string, unknown>> {
  const res = await mcpFetch(`${MCP_BASE}/internal/evidence`, {
  });
  if (!res.ok) throw new Error(`Failed to fetch local evidence: ${res.status}`);
  return res.json() as Promise<Record<string, unknown>>;
}

/**
 * UI spec §14 — one ticket's args check and retained result, from the MCP
 * server (which owns the journal hash and the result store). Null when the
 * MCP server has no archive entry for it.
 */
export async function getTicketContent(ticketId: string): Promise<{
  sentArgsCheck: 'match' | 'mismatch' | 'unchecked';
  result: { ok: boolean; text: string; structuredContent?: Record<string, unknown>; truncated?: boolean } | null;
} | null> {
  const res = await mcpFetch(`${MCP_BASE}/internal/evidence/ticket/${encodeURIComponent(ticketId)}`, {
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Failed to fetch ticket content: ${res.status}`);
  return res.json() as Promise<{
    sentArgsCheck: 'match' | 'mismatch' | 'unchecked';
    result: { ok: boolean; text: string; structuredContent?: Record<string, unknown>; truncated?: boolean } | null;
  }>;
}

/**
 * UI spec §13.4 — ticket headline values from this gateway's archive, keyed by
 * ticket id: `headlines` for automatic tickets (what was sent), `approved` for
 * review-path tickets (the approved toolArgs archived at execution).
 */
export async function getTicketHeadlines(): Promise<{
  headlines: Record<string, Record<string, unknown>>;
  approved: Record<string, Record<string, unknown>>;
}> {
  const res = await mcpFetch(`${MCP_BASE}/internal/evidence/headlines`);
  if (!res.ok) throw new Error(`Failed to fetch ticket headlines: ${res.status}`);
  const data = (await res.json()) as {
    headlines?: Record<string, Record<string, unknown>>;
    approved?: Record<string, Record<string, unknown>>;
  };
  return { headlines: data.headlines ?? {}, approved: data.approved ?? {} };
}

/** The approved toolArgs of a proposal this gateway executed, from its archive; `null` = no local copy. */
export async function getArchivedProposalArgs(proposalId: string): Promise<Record<string, unknown> | null> {
  const res = await mcpFetch(`${MCP_BASE}/internal/evidence/proposal/${encodeURIComponent(proposalId)}`, {
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Failed to fetch archived proposal: ${res.status}`);
  const data = (await res.json()) as { toolArgs?: Record<string, unknown> };
  return data.toolArgs ?? null;
}

// ─── Report (evidence-backed reports) ────────────────────────────────────

/**
 * Fetch the one current report, already verified — or `{ report: null }` if
 * the AI has not written one yet. Throws `MCP_LOCKED` (checked by the route)
 * when the MCP server reports the vault is locked, so the route can answer
 * 503 rather than a generic failure.
 */
export class McpLockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpLockedError';
  }
}

async function reportRequest(path: string, init?: RequestInit): Promise<unknown> {
  const res = await mcpFetch(`${MCP_BASE}${path}`, { method: init?.method, body: typeof init?.body === 'string' ? init.body : undefined });
  if (res.status === 503) {
    const err = await res.json().catch(() => ({ error: 'Vault locked' }));
    throw new McpLockedError((err as { error?: string }).error ?? 'Vault locked');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Unknown error' }));
    throw new Error((err as { error?: string }).error ?? `Request to ${path} failed: ${res.status}`);
  }
  return res.json();
}

export async function getReport(): Promise<unknown> {
  return reportRequest('/internal/report');
}

export async function saveReport(html: string): Promise<unknown> {
  return reportRequest('/internal/report', {
    method: 'POST',
    body: JSON.stringify({ html }),
  });
}

export async function recheckReport(): Promise<unknown> {
  return reportRequest('/internal/report/recheck', { method: 'POST' });
}

/**
 * "Export with proof" (work-plan R6) — unlike the other report calls this
 * returns raw `text/html`, not JSON, so it bypasses `reportRequest()`'s JSON
 * assumption. `gatewayVersion` is threaded through from the control plane's
 * own `RUNNING_VERSION` (the one place that already knows how to detect it —
 * see index.ts's `detectRunningVersion`) since the MCP server has no
 * equivalent of its own.
 */
export async function exportReport(gatewayVersion: string): Promise<{ html: string; filename: string }> {
  const res = await mcpFetch(`${MCP_BASE}/internal/report/export?gatewayVersion=${encodeURIComponent(gatewayVersion)}`, {
  });
  if (res.status === 503) {
    const err = await res.json().catch(() => ({ error: 'Vault locked' }));
    throw new McpLockedError((err as { error?: string }).error ?? 'Vault locked');
  }
  if (res.status === 404) {
    const err = await res.json().catch(() => ({ error: 'No report to export' }));
    throw new Error((err as { error?: string }).error ?? 'No report to export');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `Export failed: ${res.status}` }));
    throw new Error((err as { error?: string }).error ?? `Export failed: ${res.status}`);
  }
  const html = await res.text();
  const filename = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'suveren-report.html';
  return { html, filename };
}

/**
 * AU3 — the approver's pre-approval read. `toolArgs` carries the action's
 * FULL bound arguments (including any declared version arg); the MCP server
 * alone decides, from the manifest, which read tool (if any) may be called
 * and whether a second, version-less read is needed to detect staleness.
 */
export async function getToolPreview(data: {
  proposalId: string;
  tool: string;
  toolArgs: Record<string, unknown>;
}): Promise<InternalPreviewResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await mcpFetch(`${MCP_BASE}/internal/preview`, {
      method: 'POST',
      body: JSON.stringify(data),
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Unknown error' }));
      throw new Error(`MCP preview failed: ${(err as { error?: string }).error ?? res.status}`);
    }
    return res.json() as Promise<InternalPreviewResult>;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * AU10 — the approval card's Request + History blocks
 * (doc/au10-request-context.md). Same gateway-internal-only path as
 * `getToolPreview`: never ticketed, never read-gated, and (per the
 * contract) never counted against the AI's own read limits.
 */
export async function getToolRequestContext(data: {
  tool: string;
  toolArgs: Record<string, unknown>;
}): Promise<RequestContextResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await mcpFetch(`${MCP_BASE}/internal/request-context`, {
      method: 'POST',
      body: JSON.stringify(data),
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Unknown error' }));
      throw new Error(`MCP request-context failed: ${(err as { error?: string }).error ?? res.status}`);
    }
    return res.json() as Promise<RequestContextResult>;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * The line the gateway adds at the end of a message, as the MCP server's own function builds it
 * (the same one the send uses), or null when none applies. Gateway-internal only.
 */
export async function getAddedLinePreview(data: {
  tool: string;
  toolArgs: Record<string, unknown>;
  authorizationId?: string;
}): Promise<{ field: string; text: string } | null> {
  const res = await mcpFetch(`${MCP_BASE}/internal/added-line-preview`, {
    method: 'POST',
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`MCP added-line-preview failed: ${res.status}`);
  const body = await res.json() as { addedLine?: { field?: unknown; text?: unknown } | null };
  const l = body.addedLine;
  return l && typeof l.field === 'string' && typeof l.text === 'string' ? { field: l.field, text: l.text } : null;
}

/**
 * How long the card's attachment preview waits for the MCP server. It must be longer than the time the MCP
 * server itself allows a connector to hand over one document (DOCUMENT_READ_TIMEOUT_MS in
 * apps/mcp-server/src/lib/attachment-limits.ts, 60 s: an 18 MB file is about 24 MB of base64 over stdio),
 * plus its decoding, hashing and answer. With the former 12 s the card gave up while that read was still
 * allowed to run, and showed "MCP server unavailable" for a large file on a busy computer.
 */
export const ATTACHMENT_PREVIEW_TIMEOUT_MS = 75_000;

/**
 * UI spec §15.2 — the approval/ticket card's attachment preview. `ref` is
 * the connector/kind/id/sha256 ALREADY found on the proposal/ticket's own
 * sealed meta (see attachment-preview-types.ts's `findSealedAttachment`) —
 * never a caller-supplied connector/kind/id taken on faith.
 */
export async function getAttachmentPreview(ref: SealedAttachmentRef): Promise<AttachmentPreviewResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ATTACHMENT_PREVIEW_TIMEOUT_MS);
  try {
    const res = await mcpFetch(`${MCP_BASE}/internal/document-preview`, {
      method: 'POST',
      body: JSON.stringify(ref),
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Unknown error' }));
      throw new Error(`MCP document-preview failed: ${(err as { error?: string }).error ?? res.status}`);
    }
    return res.json() as Promise<AttachmentPreviewResult>;
  } finally {
    clearTimeout(timeout);
  }
}

/** Has a person's AI ever connected to this gateway — see mcp-server agent-contact.ts. */
export async function getAgentContact(): Promise<unknown> {
  const res = await mcpFetch(`${MCP_BASE}/internal/agent-contact`, {
  });
  if (!res.ok) throw new Error('Failed to fetch agent contact');
  return res.json();
}

export async function getMcpHealth(): Promise<unknown> {
  // `check=connectors`: the MCP server first runs each connector's own status
  // check, so the integration status carries what the connector says now.
  const res = await mcpFetch(`${MCP_BASE}/health?check=connectors`);
  if (!res.ok) throw new Error('MCP server unreachable');
  const body = await res.json() as Record<string, unknown>;
  // Only the control plane's own request carries the credential names: without them the secret was not taken (A4-5).
  if (!Array.isArray(body.serviceCredentials)) throw new Error('MCP server did not accept the internal secret');
  return body;
}

/**
 * Fetch the live mandate brief — exactly what the next MCP session will
 * receive as `instructions`. Used by the Agent Brief UI for the preview pane.
 */
export async function getBrief(): Promise<{ brief: string }> {
  const res = await mcpFetch(`${MCP_BASE}/internal/brief`, {
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Unknown error' }));
    throw new Error(`MCP getBrief failed: ${(err as { error: string }).error}`);
  }
  return res.json() as Promise<{ brief: string }>;
}

/** What the MCP server's own gating declares for `tool`: its action type, and whether it creates a mandate (and which kind). Null: no such tool. */
export async function getToolFacts(tool: string): Promise<{ actionType: string; createsMandate?: 'create' | 'change' } | null> {
  const res = await mcpFetch(`${MCP_BASE}/internal/tool-action-type?tool=${encodeURIComponent(tool)}`, { signal: AbortSignal.timeout(5_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`MCP tool-action-type failed: ${res.status}`);
  const b = await res.json() as { actionType?: unknown; createsMandate?: unknown };
  if (typeof b.actionType !== 'string') return null;
  return { actionType: b.actionType, ...(b.createsMandate === 'create' || b.createsMandate === 'change' ? { createsMandate: b.createsMandate } : {}) };
}
