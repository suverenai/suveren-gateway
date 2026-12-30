#!/usr/bin/env node

/**
 * Suveren MCP Server — HTTP entry point (supports both SSE and Streamable HTTP).
 *
 * Listens on SUVEREN_BIND_HOST (default 127.0.0.1; the Docker image sets
 * 0.0.0.0). Internal requests are accepted only from the control-plane via
 * loopback. Who may connect as the agent: see src/lib/agent-access.ts.
 *
 * Environment variables:
 * - SUVEREN_AS_URL — AS server URL (no default: unset everywhere, the gateway starts unconfigured)
 * - SUVEREN_AS_API_KEY — AS API key for receipt requests (optional)
 * - SUVEREN_MCP_PORT — HTTP port (default: 3430)
 * - SUVEREN_BIND_HOST — listen address (default: 127.0.0.1)
 * - SUVEREN_MCP_TOKEN — when set, required to open an agent session
 */

// First, before any other module: SIGUSR1 must not open this process's debugger (bundle/lib/no-debug-signal.mjs).
import '../../../bundle/lib/no-debug-signal.mjs';
import { policyFileNotice } from '../src/lib/policy-file-notice';
import { checkDataDir } from '../../../bundle/lib/data-format.mjs';
import { MCP_PORT_HELD_EXIT, MCP_LISTENING_MSG } from '../../../bundle/lib/mcp-port-held.mjs';
import type { Server as HttpServer } from 'node:http';
import { loadGuides, builtinGuidesDir } from '../src/lib/guides';
import { randomUUID } from 'node:crypto';
import { internalSecret, loadInternalSecret, requireInternalSecret } from '../src/lib/internal-secret';
import { watchSupervisor } from '../src/lib/supervisor-watch';
import { internalAuth, isInternalCallerAuthed, peerChallengeHandler, sealedBodyParser, PEER_CHALLENGE_PATH } from '../src/lib/internal-auth';
import express, { Request, Response, NextFunction } from 'express';
// eslint-disable-next-line @typescript-eslint/no-deprecated
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SharedState } from '../src/lib/shared-state';
import { createMcpServer } from '../src/index';
import { AgentContactStore } from '../src/lib/agent-contact';
import { verifyGateContentHashes } from '../src/lib/gate-content';
import type { GateContent } from '../src/lib/gate-store';
import { IntegrationRegistry, type IntegrationConfig } from '../src/lib/integration-registry';
import { IntegrationManager, getIntegrationsBinDir, removeOldConnectorTrees } from '../src/lib/integration-manager';
import { isReservedCredentialName } from '../src/lib/reserved-credentials';
import { createConnectorExportRunner, renderReportHtml, glossaryUsage, sanitizeReport, buildTicketDetails, buildExportBundle, buildExportDocument, suggestedFilename } from '../src/lib/report';
import type { ReportSources, ReceiptArchiveReader } from '../src/lib/report';
import { scopeReportSources, scopeReportSourcesToStoredWindow } from '../src/lib/report/window';
import type { StoredReport } from '../src/lib/report/report-store';
import { isSimulationMode } from '../src/lib/simulation-mode';
import { agentAccess, bindRefusal, isLocalHost, resolveAgentToken, resolveBindHost } from '../src/lib/agent-access';
import { holdOtherLoopback, LoopbackTaken, mainListenHost, otherLoopback } from '../src/lib/loopback-listen';
import { readPairing } from '../src/lib/as-pairing';
import { isGatewayOwnCredential } from '../src/lib/gateway-own-credentials';
import { loadProfiles } from '../src/lib/profile-loader';
import { loadManifests, getAllManifests, getManifest, getSignInGroups, isCompanyManifest } from '../src/lib/manifest-loader';
import { loadCompanyConnectors, companyLoadResult, dropUntrustedSourceEnv } from '../src/lib/company-connectors';
import { planReplacement } from '../src/lib/connector-replacement';
import { checkRegistryAgainstManifests, entryFromRequest, customConnectorsAllowed } from '../src/lib/registry-check';
import { buildInternalPreview, getToolPreviewConfig } from '../src/lib/preview';
import { filedHere, requestContextFiledElsewhere, NOT_THIS_COMPUTER } from '../src/lib/card-reads-here';
import { buildRequestContext, SOURCE_LINK_ARG } from '../src/lib/request-context';
import { resolveAttachmentPreview } from '../src/lib/document-source';
import { registerBuiltins } from '../src/lib/builtins';
import { buildMandateBrief } from '../src/lib/mandate-brief';
import { decodeMandateBlob } from '@hap/core';
import { executeCommitted, installCommittedExecutor, buildSkippedProposalNote, recoverInterruptedProposals, newRecoveryMemo } from '../src/tools/commitments';
import { CommittedExecutor, ExecutorLock, describeAutoExecutionLog } from '../src/lib/committed-executor';
import { notifyControlPlane } from '../src/lib/cp-notify';
import type { SPProposal } from '../src/lib/sp-client';
import { resolveWhoLabel } from '../src/lib/who-label';
import { outcomeEntryFor } from '../src/lib/outcome-outbox';
import { controlPlaneProposalGive } from '../src/lib/cp-mandate';
import { decryptRejectionNote } from '../src/lib/proposal-content';
import { resolveProposalFacts, controlPlaneDevice } from '../src/lib/device-decisions';
import { readSignedMandate, latestSigned } from '../src/lib/mandate-change';
import { makeGrantGate } from '../src/lib/mandate-grants';
import { resyncStoredGates } from '../src/lib/gate-resync';
import { AsKeyMismatchError } from '../src/lib/attestation-cache';
import { checkSentArgs, resultView, headlineArgs, approvedHeadlineArgs, archivedApprovedArgs } from '../src/lib/ticket-content';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveAsUrl, resolvePinTls, validatePinTlsForUrl, AS_NOT_CONFIGURED_URL } from '../src/lib/as-config';
import { setAsConfigured } from '../src/lib/locked-notice-now';
import { readMcpPairedAsUrl, writeMcpPairedAsUrl } from '../src/lib/mcp-as-tracker';
import { setAsBaseUrl, addedLinePreview } from '../src/lib/receipt-footer';
import { VaultKeyControl } from '../src/lib/vault-key-control';

// The secret for /internal/* arrives on a pipe from the supervisor (bundle/server.js), never in the environment.
loadInternalSecret();
watchSupervisor('[Suveren MCP]'); // stop when bundle/server.js is gone (src/lib/supervisor-watch.ts)
// No secret, no start: /internal/* is never served without one.
try {
  requireInternalSecret();
} catch (err) {
  console.error(`[Suveren MCP] Refusing to start: ${(err as Error).message}`);
  process.exit(1);
}

// Same default every stateful module in this codebase uses (GateStore,
// ReceiptArchive, …) — see as-config.ts's doc comment.
const dataDir = process.env.SUVEREN_DATA_DIR ?? join(homedir(), '.suveren');

// A data file saved by a newer gateway (or in a format this one does not know) stops the start, before any store opens
// it: nothing is read as empty, overwritten or set aside (V10, bundle/lib/data-format.mjs).
{
  const refused = checkDataDir(dataDir, [join(process.env.SUVEREN_INTEGRATIONS_DIR ?? join(dataDir, 'integrations'), 'current-tree.json')]);
  if (refused.length > 0) {
    for (const r of refused) console.error(`[Suveren MCP] Refusing to start: ${r.message}`);
    process.exit(1);
  }
}

// Resolution order: IT policy > env SUVEREN_AS_URL > saved <dataDir>/config.json
// > NOT SET (there is no default Authority Server). Throws (refusing to start)
// if an explicitly set source is malformed.
const spUrlSet = resolveAsUrl(dataDir);
/** False: no Authority Server is set. Every tool then says so (locked-notice.ts, 'as-not-configured'). */
const asConfigured = spUrlSet !== undefined;
setAsConfigured(asConfigured);
// Where a URL is needed for typing: a stand-in that never resolves (as-config.ts). Nothing calls it: the control plane
// refuses every sign-in while no server is set, so this process never gets a session.
const spUrl = spUrlSet ?? AS_NOT_CONFIGURED_URL;
// Refuses to start (throws) when pinTls is on for a non-https AS URL — not
// just a CLI-flag-time check, so a hand-edited config.json is caught too.
validatePinTlsForUrl(resolvePinTls(dataDir), spUrlSet);
const port = parseInt(process.env.SUVEREN_MCP_PORT ?? '3430', 10);

// Who may connect as the agent — see agent-access.ts. Refuse to start rather
// than expose the agent port to the network without a token.
const bindHost = resolveBindHost();
const agentToken = resolveAgentToken();
const bindProblem = bindRefusal();
if (bindProblem) {
  console.error(`[Suveren MCP] Refusing to start: ${bindProblem}`);
  process.exit(1);
}

// The receipt footer's link uses the SAME resolved URL — see receipt-footer.ts. None set: no link can be made.
if (spUrlSet) setAsBaseUrl(spUrlSet);

// ─── Shared state (one instance for all connections) ───────────────────────

const state = new SharedState(spUrl, undefined, dataDir);
// Has a person's AI ever connected? Drives the dashboard's "Connect your AI" step.
const agentContact = new AgentContactStore(dataDir);

// What verifyReport (via ReportStore) reads evidence from: the local receipt
// archive, and each simulator's own `export` CLI — same bin dir / data dir
// integration-manager.ts uses to spawn these connectors as MCP servers, so
// `<bin> export` reads the SAME SQLite file the live connector writes to.
const reportSources: ReportSources = {
  archive: state.receiptArchive,
  runExport: createConnectorExportRunner({ integrationsBinDir: getIntegrationsBinDir, dataDir }), // a function, because an install switches the tree,
};

// ─── Re-pair when the Authority Server URL changes ──────────────────────
//
// Boot-time only, mirrors the control plane's own check (index.ts) — the two
// processes share the same data dir but each independently notices the
// change, since bundle/server.js starts them concurrently and either can come
// up first.
//
// Deliberately reads/writes mcp-as-tracker.ts's OWN file, not the control
// plane's `as-pairing.json` — reading that shared file here would race it:
// whichever process booted first and deleted it (see index.ts) would leave
// the other with nothing to compare against, and it would skip clearing
// stale mandates. This file is written and read ONLY by the MCP server, so
// neither process's timing can affect the other's decision, in either boot
// order.
//
// Kept: vault credentials (owned by the control plane, untouched here) and
// the local receipt archive (each entry already stores its own asUrl).
(function repairIfAsUrlChanged() {
  // No server set: nothing to compare with; cached mandates and the record are left as they are.
  if (!asConfigured) return;
  const lastKnown = readMcpPairedAsUrl(dataDir);
  // No tracker record at all (lastKnown === null) is deliberately NOT treated
  // as a change: every 0.8.7-and-earlier data dir has none, so clearing here
  // wiped every grant's intent/scope (the only copy of it — the AS never
  // holds it) on the first boot after upgrading, even when the Authority
  // Server never changed. That is a strictly worse outcome than the gap it
  // tried to close: an upgrade that ALSO switches the AS in the same restart
  // is still caught — not here, but by the post-sign-in resync: a gate the new
  // AS does not know is no longer honoured (it is kept on disk, unused, since a
  // server's "unknown" alone never deletes it: gate-resync.ts, recheck R4 F2).
  // Only a KNOWN prior URL that disagrees with the current one is grounds to
  // clear at boot.
  if (lastKnown !== null && lastKnown !== spUrl) {
    console.error(
      `[Suveren MCP] Authority Server changed (${lastKnown} → ${spUrl}) — ` +
        'clearing cached mandates. Sign in again to re-pair.',
    );
    state.gateStore.clearAll();
  }
  writeMcpPairedAsUrl(dataDir, spUrl);
})();

// V7 + B1 — check the Authority Server's protocol versions at start (GET /api/as/compat, unauthenticated), retried while it
// does not answer. Until it answered with a version in common, every gated call refuses (state.asVersionRefusal, read on every
// call in tool-proxy.ts). Not configured: no check, and every tool already says so (locked-notice.ts).
if (asConfigured) state.startAsVersionsCheck();

const spApiKey = process.env.SUVEREN_AS_API_KEY ?? '';
if (spApiKey) {
  state.spClient.setApiKey(spApiKey);
}

// ─── Service credentials held in memory for connector use ──────────────────

const serviceCredentials = new Map<string, Record<string, string>>();

// ─── Integration registry + manager ────────────────────────────────────────

const integrationRegistry = new IntegrationRegistry();
const integrationManager = new IntegrationManager(serviceCredentials);
integrationManager.setRegisteredIds(() => integrationRegistry.getAll().map(c => c.id));

// ─── Track active MCP sessions for refresh propagation ─────────────────────

interface ActiveSession {
  refreshTools: () => void;
  registerProxiedTools: () => void;
}

const activeSessions = new Map<string, ActiveSession>();

/** Refresh tools on all active MCP sessions */
function refreshAllSessions() {
  for (const [sessionId, session] of activeSessions) {
    try {
      session.registerProxiedTools();
      session.refreshTools();
    } catch (err) {
      console.error(`[Suveren MCP] Failed to refresh session ${sessionId}:`, err);
    }
  }
}

// When tools change (integration start/stop/crash), refresh all sessions
integrationManager.setOnToolsChanged(() => {
  refreshAllSessions();
});

// A pinned connector whose persisted config still uses the old `npx …
// @latest` shape gets its command/args corrected in-memory on every start
// regardless (see integration-manager.ts); this persists that fix to
// integrations.json ONCE, so it stops happening silently on every boot.
integrationManager.setOnConfigMigrated((id, updates) => {
  integrationRegistry.update(id, updates);
  console.error(`[Suveren MCP] ${id}: persisted config migrated (${Object.keys(updates).join(', ')})`);
});

const app = express();
app.use(express.json());
// Signed calls from the control plane: checked, their sealed body opened, their answer signed (lib/internal-auth.ts, R1 F1).
app.use(sealedBodyParser);
app.use(internalAuth(() => internalSecret(), 'mcp'));

// No CORS headers: no browser page calls this server (the UI talks to the
// control plane, which reaches us over /internal on loopback). The old
// `Access-Control-Allow-Origin: http://localhost:3000` named a port nothing
// uses; without any such header a browser cannot read our responses at all.

// ─── Internal-only middleware (loopback + shared secret) ──────────────────



/** Does this request pass {@link internalOnly}'s checks (loopback, Host, internal secret)? Answers nothing itself. */
function isInternalCaller(req: Request): boolean {
  const ip = req.ip ?? req.socket.remoteAddress ?? '';
  if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') return false;
  if (!isLocalHost(req.headers.host)) return false;
  return isInternalCallerAuthed(req, internalSecret());
}

function internalOnly(req: Request, res: Response, next: NextFunction): void {
  const ip = req.ip ?? req.socket.remoteAddress ?? '';
  const isLoopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  if (!isLoopback) {
    res.status(403).json({ error: 'Internal endpoint — loopback only' });
    return;
  }
  // A web page that rebinds its own name to 127.0.0.1 reaches this port but cannot make its Host header a local name.
  if (!isLocalHost(req.headers.host)) {
    res.status(403).json({ error: 'Internal endpoint — Host must be this machine' });
    return;
  }
  // A signed call (lib/internal-auth.ts) or the secret itself; with none configured nothing is accepted (the server does
  // not start without one).
  if (!isInternalCallerAuthed(req, internalSecret())) {
    res.status(403).json({ error: 'Invalid internal secret' });
    return;
  }
  next();
}

// ─── Internal endpoints (control-plane → MCP) ─────────────────────────────

// The control plane's fresh challenge before it hands over the session or a vault key: only a signed answer counts.
app.post(PEER_CHALLENGE_PATH, internalOnly, peerChallengeHandler(() => internalSecret()));

const keyControl = new VaultKeyControl(dataDir, [
  state.gateStore, state.denialLog, state.receiptArchive, state.reportStore,
  state.outcomeOutbox, state.changeLedger, state.executionResults, state.approvedArgs,
]);

app.post('/internal/configure', internalOnly, (req: Request, res: Response) => {
  const { sessionCookie, vaultKeyHex, apiKey } = req.body as {
    sessionCookie?: string;
    vaultKeyHex?: string;
    apiKey?: string;
  };
  if (!sessionCookie) {
    res.status(400).json({ error: 'Missing sessionCookie' });
    return;
  }
  state.spClient.setSessionCookie(sessionCookie);
  console.error('[Suveren MCP] Session cookie configured by control-plane');

  if (vaultKeyHex) {
    keyControl.setKey(Buffer.from(vaultKeyHex, 'hex'));
    console.error('[Suveren MCP] Vault key configured — gate store + denial log + receipt archive + report store + outcome outbox + execution results encryption active');
  }

  if (apiKey) {
    state.spClient.setApiKey(apiKey);
    console.error('[Suveren MCP] SP API key configured by control-plane');
  }

  res.json({ ok: true });
});

/**
 * The vault key changed (the control plane moved the vault to an unlock
 * password). Everything this process sealed with the old key is re-sealed with
 * the new one, and the stores switch to it, in one synchronous step: nothing
 * of ours can write between the two with the old key. Idempotent (lib/rekey.ts).
 */
app.post('/internal/rekey', internalOnly, (req: Request, res: Response) => {
  const r = keyControl.rekey(req.body ?? {});
  if (r.status === 200) console.error(`[Suveren MCP] Vault key replaced — ${r.body.reSealed} blob(s) re-sealed, ${r.body.unreadable} unreadable`);
  res.status(r.status).json(r.body);
});

/** Which of two keys this server's stores are sealed with (never the key). The control plane asks before it ever configures. */
app.post('/internal/key-state', internalOnly, (req: Request, res: Response) => {
  const r = keyControl.state(req.body ?? {});
  res.status(r.status).json(r.body);
});

/**
 * Push the "session ended" state to this process. Called by the control
 * plane's own session-lock procedure — whether IT detected the 401 (its own
 * AS proxy call), a sibling MCP process did (via /internal/event →
 * session-expired), or an AS key mismatch. Idempotent: a client that already
 * cleared itself on its own 401 just gets the same state written again.
 *
 * `reason`, when sent, is the REAL reason the control plane locked (see
 * session-lock.ts) — carried through so the agent is told the truth instead
 * of always hearing "your sign-in ended" (sp-client.ts's clearSession()
 * default), which for an AS key mismatch or URL change would send it toward
 * a sign-in that is itself refused. `locked` = Logout on the page; `reconnecting` = a device session
 * dropped while the vault stays open (the control plane signs in again by its key); `device-refused` = the vault is
 * open but the Authority Server refused this computer's sign-in for good.
 */
app.post('/internal/clear-session', internalOnly, (req: Request, res: Response) => {
  const reason = (req.body as { reason?: unknown })?.reason;
  const validReason =
    reason === 'locked' || reason === 'reconnecting' || reason === 'device-refused' ||
    reason === 'as-key-mismatch' || reason === 'as-tls-mismatch' || reason === 'as-url-changed' || reason === 'managed-wrong-team'
      ? reason
      : undefined;
  state.spClient.clearSession(validReason);
  console.error(`[Suveren MCP] Session cleared by control-plane (${validReason ?? 'expired'})`);
  res.json({ ok: true });
});

/**
 * Mandates this gateway holds back, with its own verdict code (the page's "held back" list; control plane only, read-only).
 * A check that could not be made (the Authority Server or control plane unreachable) is not a verdict and is not listed.
 */
const TRANSIENT_VERDICTS = new Set(['grants_unavailable', 'chain_unavailable', 'device_state_unavailable', 'body_unavailable']);
app.get('/internal/held-back', internalOnly, (_req: Request, res: Response) => {
  res.json({ held: state.cache.withheldList().filter(h => !TRANSIENT_VERDICTS.has(h.code)) });
});

/**
 * The signed mandate as this gateway read it, for a change the person starts on the page: the old mandate as the change flow takes
 * it, and the team terms the owner SIGNED (approvers as DIDs, the approval count, the caps). Control plane only.
 */
app.post('/internal/signed-mandate', internalOnly, (req: Request, res: Response) => {
  const id = (req.body as { authorizationId?: unknown } | undefined)?.authorizationId;
  if (typeof id !== 'string' || !id) { res.status(400).json({ error: 'Missing authorizationId' }); return; }
  const read = readSignedMandate(state, id);
  if ('refusal' in read) { res.status(409).json({ error: read.refusal, code: read.code }); return; }
  const p = latestSigned(read.authorization)?.payload;
  res.json({
    old: read.old, short: read.short,
    team: {
      approverDids: Array.isArray(p?.above_cap_approvers) ? p!.above_cap_approvers : [],
      approvals: typeof p?.above_cap_approvals === 'number' ? p!.above_cap_approvals : null,
      caps: p?.above_cap_caps && typeof p.above_cap_caps === 'object' ? p.above_cap_caps : {},
    },
  });
});

app.post('/internal/gate-content', internalOnly, async (req: Request, res: Response) => {
  try {
    const { authorizationId, boundsHash, contextHash, context, contextLabels, path: rawPath, gateContent } = req.body as {
      authorizationId?: string;
      boundsHash?: string;
      contextHash?: string;
      context?: Record<string, string | number>;
      contextLabels?: Record<string, Record<string, string>>;
      path?: string;
      gateContent: GateContent;
    };

    // v0.4: intent field. v0.3 compat: problem/objective/tradeoffs (not on the
    // current GateContent type — read via a legacy cast).
    const hasIntent = !!gateContent?.intent;
    const legacy = gateContent as { problem?: string; objective?: string; tradeoffs?: string } | undefined;
    const hasLegacy = !!legacy?.problem && !!legacy?.objective && !!legacy?.tradeoffs;
    if (!authorizationId || (!hasIntent && !hasLegacy)) {
      res.status(400).json({ error: 'Missing required fields: authorizationId, gateContent.{intent} or gateContent.{problem,objective,tradeoffs}' });
      return;
    }

    // Sync the authorization from the SP so we can verify hashes
    let auth: Awaited<ReturnType<typeof state.cache.syncAuthorization>>;
    try {
      auth = await state.cache.syncAuthorization(authorizationId);
    } catch (err) {
      // The Authority Server at the pinned address signs with another key: refused, and the gateway locks (cp-notify).
      if (err instanceof AsKeyMismatchError) { res.status(409).json({ error: err.message, code: 'as_key_mismatch' }); return; }
      throw err;
    }
    if (!auth) {
      // Device keys: a mandate the gateway does not honour (no grant of its owner's device) says why, and gates nothing.
      const why = state.cache.withheldReason(authorizationId);
      if (why) { res.status(409).json({ error: `Not honoured: ${why.text}`, code: why.code }); return; }
      res.status(404).json({ error: `No authorization found for ${authorizationId}` });
      return;
    }

    // Verify gate content hashes match attestation
    const verification = verifyGateContentHashes(gateContent, auth);
    if (!verification.valid) {
      res.status(400).json({ error: 'Gate content hash mismatch', details: verification.errors });
      return;
    }

    // The limits the person set (the control plane computes their hash itself) must be the ones the server signed: this is the
    // moment the pin is made, so a server that signed other limits is refused here, not only at the next re-check (review of #412).
    if (boundsHash !== undefined && boundsHash !== auth.boundsHash) {
      state.cache.invalidate(authorizationId);
      res.status(409).json({ error: 'Not honoured: the limits the Authority Server signed are not the ones set for this mandate.', code: 'bounds_mismatch' });
      return;
    }

    // Gate content is keyed by the per-ceremony id — twins can never collide.
    const path = rawPath || authorizationId;

    // Store gate content (encrypted if vault key is set), passing v0.4 fields through. The pinned bounds hash is the SIGNED one.
    state.setGateContent(path, authorizationId, auth.profileId, gateContent, {
      boundsHash: auth.boundsHash, contextHash, context, contextLabels, expiresAt: auth.signedExpiresAt,
    });
    console.error(`[Suveren MCP] Gate content accepted for ${path}`);

    // Refresh tools on all active MCP sessions
    for (const [sessionId, session] of activeSessions) {
      try {
        session.refreshTools();
      } catch (err) {
        console.error(`[Suveren MCP] Failed to refresh session ${sessionId}:`, err);
      }
    }

    res.json({ ok: true, path });
  } catch (err) {
    console.error('[Suveren MCP] Error handling /internal/gate-content:', err);
    res.status(500).json({ error: 'Internal error' });
  }
});

app.post('/internal/service-credentials', internalOnly, (req: Request, res: Response) => {
  const { serviceId, credentials } = req.body as {
    serviceId?: string;
    credentials?: Record<string, string>;
  };
  if (typeof serviceId !== 'string' || !serviceId || !credentials) {
    res.status(400).json({ error: 'Missing serviceId or credentials' });
    return;
  }
  // A1-1: the gateway's own credentials are never held here, whoever sends them.
  if (isGatewayOwnCredential(serviceId)) {
    res.status(400).json({ error: `"${serviceId}" is the gateway's own credential, not a connector's` });
    return;
  }
  // A5-4: any other gateway-internal slot (deviceSigningKey, ...) is not kept here either: the MCP server never needs
  // it, and no connector may receive it (reserved-credentials.ts).
  if (isReservedCredentialName(serviceId)) {
    console.error(`[Suveren MCP] Not storing ${serviceId}: reserved for the gateway itself, never a connector credential`);
    res.json({ ok: true, stored: false });
    return;
  }
  serviceCredentials.set(serviceId, credentials);
  console.error(`[Suveren MCP] Service credentials stored for ${serviceId}`);

  // Late-start: only the integration whose credentials just arrived, not
  // every enabled integration. Bulk-starting unrelated integrations surprises
  // users who only clicked Start on one. Boot-time restart still covers the
  // "resume previously running" case.
  void startIntegrationForService(serviceId);

  res.json({ ok: true });
});

/**
 * Belt-and-suspenders retry: call after the control-plane has pushed
 * all vault credentials on unlock/login. Covers the edge case where an
 * integration's envKeys reference a service id that doesn't match the
 * credId the CP pushed — so the per-credential startIntegrationForService
 * didn't catch it. Safe to call anytime; already-running integrations
 * are skipped.
 */
app.post('/internal/start-pending-integrations', internalOnly, async (_req: Request, res: Response) => {
  try {
    await startPendingIntegrations();
    const running = integrationManager.getStatus().filter(s => s.running).map(s => s.id);
    res.json({ ok: true, running });
  } catch (err) {
    console.error('[Suveren MCP] start-pending-integrations failed:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Handle to the committed-proposal executor (defined in the post-listen block).
// The control-plane calls /internal/run-committed right after a proposal
// resolves so approve→send is near-instant instead of waiting for the poll.
let triggerCommittedExecution: () => void = () => {};

// Live events (0.46.1): the control plane says whether its live connection to the AS is up. Up: the proposal poll is a
// 5-minute backup (changes arrive as /internal/run-committed nudges). The status lapses after 3 minutes without a
// repeat (the control plane repeats it every minute), so a control plane that went away never leaves this slow.
let liveUpUntil = 0;
function liveEventsUp(): boolean { return Date.now() < liveUpUntil; }
/** Set once the proposal poll starts: re-plans its next tick (used when the live connection goes away). */
let rescheduleProposalPoll: () => void = () => {};
app.post('/internal/live-status', internalOnly, (req: Request, res: Response) => {
  const up = (req.body as { up?: unknown } | undefined)?.up === true;
  const was = liveEventsUp();
  liveUpUntil = up ? Date.now() + 3 * 60_000 : 0;
  if (was && !up) rescheduleProposalPoll(); // back to every 5 s at once, not after the backup's 5 minutes
  res.json({ ok: true, up });
});

app.post('/internal/run-committed', internalOnly, (_req: Request, res: Response) => {
  triggerCommittedExecution();
  res.json({ ok: true });
});

/**
 * Replaced mandates (src/lib/replaced-mandates.ts). The control plane records
 * an old mandate here as soon as its replacement is delivered; from then on it
 * is not honoured on this gateway, whatever the Authority Server still serves.
 * The same record is the revoke outbox: the control plane retries the revoke,
 * notes each attempt, and clears the record once the AS confirmed it.
 */
app.get('/internal/replaced-mandates', internalOnly, (_req: Request, res: Response) => {
  res.json({ entries: state.replacedMandates.list() });
});

app.post('/internal/replaced-mandates', internalOnly, (req: Request, res: Response) => {
  const { authorizationId, replacedBy } = req.body as { authorizationId?: unknown; replacedBy?: unknown };
  if (typeof authorizationId !== 'string' || !authorizationId || typeof replacedBy !== 'string' || !replacedBy || authorizationId === replacedBy) {
    res.status(400).json({ error: 'authorizationId and replacedBy are required and must differ' });
    return;
  }
  const entry = state.replacedMandates.record(authorizationId, replacedBy);
  // Stop honouring it now, not at the next resync: drop the cached grant and
  // its local gate (intent). Tools are re-listed so the AI no longer sees it.
  state.cache.dropReplaced(authorizationId);
  state.gateStore.delete(authorizationId);
  for (const [, session] of activeSessions) {
    try { session.refreshTools(); } catch { /* a closed session refreshes on reconnect */ }
  }
  res.json({ ok: true, entry });
});

app.post('/internal/replaced-mandates/:id/attempt', internalOnly, (req: Request, res: Response) => {
  const { error } = req.body as { error?: unknown };
  state.replacedMandates.noteAttempt(req.params.id, typeof error === 'string' && error ? error : undefined);
  res.json({ ok: true });
});

app.delete('/internal/replaced-mandates/:id', internalOnly, (req: Request, res: Response) => {
  state.replacedMandates.clear(req.params.id);
  res.json({ ok: true });
});

app.post('/internal/resync-gates', internalOnly, async (_req: Request, res: Response) => {
  // WS3 defence-in-depth (work-plan "Added 2026-10-11 — an account is
  // Personal OR in one team"): refresh which workspace is active BEFORE
  // syncing each gate below, so a per-authorization groupId learned in
  // THIS pass is checked against the current workspace, not a stale one.
  // Always run, even with zero gates — the account may have changed
  // workspace with nothing cached yet, and the next cache write should
  // still see the current value.
  await state.cache.refreshActiveWorkspace();

  const gates = state.gateStore.getAll();
  if (gates.length === 0) {
    res.json({ ok: true, synced: 0 });
    return;
  }

  const { synced, orphaned, kept } = await resyncStoredGates({
    cache: state.cache,
    gates: state.gateStore,
    log: line => console.error(`[Suveren MCP] ${line}`),
    setGateContent: (gate, auth) => state.setGateContent(auth.path, gate.authorizationId, auth.profileId, gate.gateContent, {
      boundsHash: gate.boundsHash,
      contextHash: gate.contextHash,
      context: gate.context,
      // Preserve discovered display names across resyncs — the AS never
      // sees them, so the local copy is the only one.
      contextLabels: gate.contextLabels,
      // The end date signed into the mandate: past it, a later re-sync may remove the gate (gate-resync.ts).
      expiresAt: auth.signedExpiresAt ?? gate.expiresAt,
    }),
  });

  // Refresh tools on all active MCP sessions
  for (const [sessionId, session] of activeSessions) {
    try {
      session.refreshTools();
    } catch (err) {
      console.error(`[Suveren MCP] Failed to refresh session ${sessionId}:`, err);
    }
  }

  res.json({ ok: true, synced, orphaned, kept });
});

/**
 * AU3 — the approver's pre-approval read. Gateway-internal only (decision 1,
 * temp/briefs/au3-au5-brief.md): never exposed to an MCP client, no ticket,
 * no read gate. `tool` is the ACTION's namespaced tool name (as carried on
 * the proposal); the manifest alone decides which read tool (if any) may be
 * called for it — the control plane can never name an arbitrary tool here.
 *
 * Recorded locally with NO content (time, proposal id, integration, preview
 * tool, status) — see preview-log.ts.
 */
app.post('/internal/preview', internalOnly, async (req: Request, res: Response) => {
  const { proposalId, tool, toolArgs } = req.body as {
    proposalId?: string;
    tool?: string;
    toolArgs?: Record<string, unknown>;
  };
  if (!proposalId || !tool || typeof toolArgs !== 'object' || toolArgs === null) {
    res.status(400).json({ error: 'Missing proposalId, tool, or toolArgs' });
    return;
  }
  const sep = tool.indexOf('__');
  if (sep < 0) {
    res.status(400).json({ error: `Invalid tool name: ${tool}` });
    return;
  }
  const integrationId = tool.slice(0, sep);
  const toolName = tool.slice(sep + 2);

  // R3-1: read only for a request this gateway filed itself (its own submission record, same tool and arguments). A tool with no
  // declared preview reads nothing anyway and keeps its ordinary answer.
  if (!filedHere(state.proposalSubmissions.get(proposalId), tool, toolArgs) && getToolPreviewConfig(integrationManager, integrationId, toolName)) {
    state.previewLog.record({ ts: Date.now(), proposalId, integrationId, tool: toolName, status: 'unavailable' });
    res.json({ status: 'unavailable', reason: NOT_THIS_COMPUTER });
    return;
  }
  const result = await buildInternalPreview(integrationManager, integrationId, toolName, toolArgs);
  state.previewLog.record({
    ts: Date.now(),
    proposalId,
    integrationId,
    tool: toolName,
    status: result.status,
  });
  res.json(result);
});

/**
 * Device keys (plan 4.2, step 12): what a device-signed decision must name that the Authority
 * Server's proposal read does not carry — the signed `mandate_id` and the action type — from
 * THIS gateway's own data (its verified mandate, its submission record, its manifests).
 * Asked by the control plane only; never reaches an MCP client.
 */
app.post('/internal/proposal-facts', internalOnly, async (req: Request, res: Response) => {
  const { proposalId, authorizationId, tool, reportedActionType, approverDid } = (req.body ?? {}) as { proposalId?: unknown; authorizationId?: unknown; tool?: unknown; reportedActionType?: unknown; approverDid?: unknown };
  if (typeof proposalId !== 'string' || !proposalId || typeof authorizationId !== 'string' || !authorizationId || typeof tool !== 'string' || !tool) {
    res.status(400).json({ error: 'Missing proposalId, authorizationId, or tool' });
    return;
  }
  const out = await resolveProposalFacts({
    // device keys: a mandate without its owner's grant offers no decision (lib/mandate-grants.ts)
    // the decision path: a colleague's mandate this person confirmed by identity code may be decided on (the cache never holds one)
    grants: makeGrantGate({ sp: state.spClient, cp: controlPlaneDevice, allowConfirmedOwners: true }),
    // read-only: a grant this gateway does not hold is not fetched into its cache on a request from outside
    auth: async (id) => state.cache.getAllAuthorizations().find(a => a.authorizationId === id),
    // An approver's gateway never holds the owner's grant: its mandates are read for this one proposal, not cached.
    fetchAuth: async (id) => {
      const r = await state.spClient.getAttestations(id);
      return r.authorization_id === id ? { attestations: r.attestations.map(a => ({ blob: a.blob, domain: a.domain, expiresAt: a.expires_at })) } : undefined;
    },
    submission: (id) => state.proposalSubmissions.get(id),
    manifestActionType: (t) => {
      const a = integrationManager.getAllTools().find(x => x.namespacedName === t)?.gating?.staticExecution?.action_type;
      return typeof a === 'string' ? a : undefined;
    },
  }, {
    proposalId, authorizationId, tool,
    ...(typeof reportedActionType === 'string' && reportedActionType ? { reportedActionType } : {}),
    ...(typeof approverDid === 'string' && approverDid ? { approverDid } : {}),
  });
  if (!out.ok) {
    res.status(409).json({ error: out.code });
    return;
  }
  res.json({ mandateId: out.mandateId, actionType: out.actionType });
});

/**
 * The action type a tool's own gating declares (`staticExecution.action_type`), for the control plane to compare with a signed
 * ticket before it creates a mandate (control-plane lib/committed-mandate.ts). Read-only; names nothing the caller supplies back.
 */
app.get('/internal/tool-action-type', internalOnly, (req: Request, res: Response) => {
  const tool = typeof req.query.tool === 'string' ? req.query.tool : '';
  const gating = integrationManager.getAllTools().find(x => x.namespacedName === tool)?.gating as { staticExecution?: { action_type?: unknown }; createsMandate?: unknown } | undefined;
  const a = gating?.staticExecution?.action_type;
  if (typeof a !== 'string') { res.status(404).json({ error: 'unknown_tool' }); return; }
  // `createsMandate` ('create' | 'change'): the tool's own gating says it creates a mandate, and which kind. Absent: it does not.
  res.json({ actionType: a, ...(gating?.createsMandate === 'create' || gating?.createsMandate === 'change' ? { createsMandate: gating.createsMandate } : {}) });
});

/**
 * UI spec §15.2 — the approval/ticket card's attachment preview.
 * Gateway-internal only, same posture as `/internal/preview`: never exposed
 * to an MCP client, no ticket, no read gate. `sha256` is the fingerprint
 * ALREADY sealed on the proposal/ticket (the control plane looks it up from
 * the proposal/ticket's own `_attachmentsSealed` meta before ever calling
 * this — this route itself only re-resolves `{connector, kind, id}` and
 * checks the result against whatever `sha256` it was given); a mismatch is
 * reported as `changed`, never served as if it still matched.
 */
app.post('/internal/document-preview', internalOnly, async (req: Request, res: Response) => {
  const { connector, kind, id, sha256, proposalId, tool, toolArgs } = req.body as {
    connector?: string;
    kind?: string;
    id?: string;
    sha256?: string;
    /** R3-1: set by the approval card's route; the ticket evidence page (a ticket this gateway ran) sends none. */
    proposalId?: string;
    tool?: string;
    toolArgs?: Record<string, unknown>;
  };
  if (!connector || !kind || !id || !sha256) {
    res.status(400).json({ error: 'Missing connector, kind, id, or sha256' });
    return;
  }
  // R3-1: a proposal's attachment is read here only when this gateway filed the proposal; this computer's copy is not the one sent.
  if (proposalId !== undefined && !(typeof tool === 'string' && filedHere(state.proposalSubmissions.get(proposalId), tool, toolArgs))) {
    res.json({ status: 'unavailable', reason: NOT_THIS_COMPUTER, message: 'Not available on this computer.' }); // DRAFT text
    return;
  }
  const result = await resolveAttachmentPreview(integrationManager, { connector, kind, id }, sha256);
  res.json(result);
});

/**
 * AU10 — the approval card's Request + History blocks (doc/au10-request-
 * context.md). Gateway-internal only, same decisions as `/internal/preview`:
 * never exposed to an MCP client, no ticket, no read gate, never counted
 * against the AI's own read limits. `toolArgs` is the proposal's RESOLVED
 * content (decrypted if needed) — the control plane never hands this route
 * an encrypted envelope.
 */
app.post('/internal/request-context', internalOnly, async (req: Request, res: Response) => {
  const { tool, toolArgs, proposalId } = req.body as {
    tool?: string;
    toolArgs?: Record<string, unknown>;
    /** R3-1: set by the approval card's route; the mandate ceremony's own read (a Setup request being written here) sends none. */
    proposalId?: string;
  };
  if (!tool || typeof toolArgs !== 'object' || toolArgs === null) {
    res.status(400).json({ error: 'Missing tool or toolArgs' });
    return;
  }
  const sep = tool.indexOf('__');
  if (sep < 0) {
    res.status(400).json({ error: `Invalid tool name: ${tool}` });
    return;
  }
  const integrationId = tool.slice(0, sep);
  const toolName = tool.slice(sep + 2);
  const manifest = getManifest(integrationId);
  const actionGating = manifest?.toolGating?.overrides?.[toolName] as
    | { contextKeys?: Record<string, string>; sourceFromArg?: { kind: string; arg: string } }
    | null
    | undefined;

  // R3-1: a proposal this gateway did not file: nothing is read here; the rows say so only where they would have read something.
  if (proposalId !== undefined && !filedHere(state.proposalSubmissions.get(proposalId), tool, toolArgs)) {
    res.json(requestContextFiledElsewhere(toolArgs, actionGating, SOURCE_LINK_ARG));
    return;
  }

  // AU10 F4 — only connectors actually configured on THIS gateway (the
  // persisted registry, not every manifest this build happens to ship).
  const configuredConnectorIds = new Set(integrationRegistry.getAll().map((c) => c.id));
  const result = await buildRequestContext(
    integrationManager,
    state.executionJournal,
    integrationId,
    toolArgs,
    actionGating ?? undefined,
    configuredConnectorIds,
  );
  res.json(result);
});

/**
 * The line the gateway adds at the end of a message, for the gateway page to show on a proposal whose sealed card context
 * carries none (a v0.7 mandate has no context). The SAME function that builds the card context's line and appends it at
 * send (receipt-footer.ts addedLinePreview); the identity wording reads the mandate's signed subject when the mandate is known.
 * Gateway-internal only, never ticketed. `toolArgs` is the proposal's resolved content.
 */
app.post('/internal/added-line-preview', internalOnly, (req: Request, res: Response) => {
  const { tool, toolArgs, authorizationId } = (req.body ?? {}) as { tool?: unknown; toolArgs?: unknown; authorizationId?: unknown };
  if (typeof tool !== 'string' || !tool || typeof toolArgs !== 'object' || toolArgs === null || Array.isArray(toolArgs)) {
    res.status(400).json({ error: 'Missing tool or toolArgs' });
    return;
  }
  const found = integrationManager.getAllTools().find((t) => t.namespacedName === tool);
  if (!found) { res.json({ addedLine: null }); return; }
  const auth = typeof authorizationId === 'string' && authorizationId
    ? state.cache.getAllAuthorizations().find((a) => a.authorizationId === authorizationId)
    : undefined;
  res.json({ addedLine: addedLinePreview(found, toolArgs as Record<string, unknown>, auth?.subjects?.[0]) });
});

// ─── Integration management endpoints ──────────────────────────────────────

app.post('/internal/add-integration', internalOnly, async (req: Request, res: Response) => {
  try {
    // Only a connector this build ships a manifest for, run as that manifest says: the command, arguments,
    // environment and credential mapping come from the manifest, never from the request. (A local caller that
    // holds the internal secret must not be able to make the gateway spawn a program of its choosing.)
    // SUVEREN_ALLOW_CUSTOM_CONNECTORS=1 is for test and development stacks only.
    let config: IntegrationConfig;
    if (customConnectorsAllowed()) {
      config = req.body as IntegrationConfig;
      if (!config.id || !config.command) {
        res.status(400).json({ error: 'Missing required fields: id, command' });
        return;
      }
    } else {
      const built = entryFromRequest((req.body ?? {}) as Partial<IntegrationConfig>, getManifest);
      if (!built.ok) {
        res.status(400).json({ error: built.error });
        return;
      }
      config = built.config;
    }

    // Persist config
    integrationRegistry.add(config);
    console.error(`[Suveren MCP] Integration ${config.id} added to registry`);

    // Try to start if enabled and credentials are available
    if (config.enabled) {
      if (Object.keys(config.envKeys ?? {}).length === 0 || integrationManager.canResolveEnvKeys(config)) {
        try {
          const tools = await integrationManager.startIntegration(config);
          res.json({ ok: true, id: config.id, tools: tools.map(t => t.namespacedName) });
          return;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`[Suveren MCP] Failed to start integration ${config.id}:`, message);
          res.json({ ok: true, id: config.id, tools: [], warning: `Saved but failed to start: ${message}` });
          return;
        }
      } else {
        console.error(`[Suveren MCP] Integration ${config.id} saved but waiting for credentials`);
        res.json({ ok: true, id: config.id, tools: [], warning: 'Saved but waiting for service credentials' });
        return;
      }
    }

    res.json({ ok: true, id: config.id, tools: [] });
  } catch (err) {
    console.error('[Suveren MCP] Error adding integration:', err);
    res.status(500).json({ error: 'Internal error' });
  }
});

/**
 * A retired connector replaced by another (manifest `replaces`). Called by the
 * control plane at sign-in, after it copied the credentials. Only the pair the
 * replacement's own manifest names is accepted, and only while the old id is no
 * longer a manifest of its own.
 */
app.post('/internal/replace-integration', internalOnly, async (req: Request, res: Response) => {
  try {
    const { from, to, enableTarget } = req.body as { from?: string; to?: string; enableTarget?: boolean };
    const manifest = typeof to === 'string' ? getManifest(to) : undefined;
    if (typeof from !== 'string' || !manifest || !manifest.replaces?.some(r => r.id === from) || getManifest(from)) {
      res.status(400).json({ error: 'Not a declared replacement' });
      return;
    }
    const plan = planReplacement(integrationRegistry.getAll(), manifest, from, enableTarget === true);
    if (plan.removeOld) {
      await integrationManager.stopIntegration(from);
      integrationRegistry.remove(from);
    }
    if (plan.targetAction === 'added' && plan.add) integrationRegistry.add(plan.add);
    if (plan.targetAction === 'enabled') integrationRegistry.update(manifest.id, { enabled: true });
    console.error(`[Suveren MCP] ${from} replaced by ${to}: old ${plan.removeOld ? 'removed' : 'absent'}, new ${plan.targetAction}`);
    res.json({ ok: true, removedOld: plan.removeOld, targetAction: plan.targetAction });
  } catch (err) {
    console.error('[Suveren MCP] replace-integration failed:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Replace failed' });
  }
});

app.delete('/internal/remove-integration/:id', internalOnly, async (req: Request, res: Response) => {
  const id = req.params.id as string;

  // Stop if running
  await integrationManager.stopIntegration(id);

  // Remove from registry
  const removed = integrationRegistry.remove(id);
  if (!removed) {
    res.status(404).json({ error: `Integration "${id}" not found` });
    return;
  }

  console.error(`[Suveren MCP] Integration ${id} removed`);
  res.json({ ok: true, id });
});

/**
 * Set the LOCAL read-age window for an integration — how far back the agent
 * may read. Local and live: read policy is enforced only by the Gatekeeper, so
 * it needs no re-attestation and takes effect on the next read (see
 * `content/0.5/protocol.md` → *Bounds, Context, and Read Policy*).
 *
 * Body: `{ readAgeDays: number | null }` — a non-negative integer, or null to
 * clear the local setting and fall back to the signed grant bound.
 */
app.patch('/internal/integration/:id/read-policy', internalOnly, (req: Request, res: Response) => {
  const id = req.params.id as string;
  const raw = (req.body as { readAgeDays?: unknown }).readAgeDays;

  // Validate before touching state. `null` clears; anything else must be a
  // non-negative integer — reject NaN/Infinity/negatives/strings rather than
  // persisting a value the read path would treat as "unset" and silently
  // fall back on.
  let readAgeDays: number | null;
  if (raw === null) {
    readAgeDays = null;
  } else if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) {
    readAgeDays = raw;
  } else {
    res.status(400).json({ error: 'readAgeDays must be a non-negative integer, or null to clear it' });
    return;
  }

  const updated = integrationRegistry.update(id, { readAgeDays: readAgeDays ?? undefined });
  if (!updated) {
    res.status(404).json({ error: `Integration "${id}" not found` });
    return;
  }
  // Keep the running snapshot in step so the change applies without a restart.
  integrationManager.setReadAgeDays(id, readAgeDays);

  console.error(`[Suveren MCP] Read policy for ${id}: ${readAgeDays === null ? 'cleared' : `${readAgeDays}d`}`);
  res.json({ ok: true, id, readAgeDays });
});

app.get('/internal/integrations', internalOnly, (_req: Request, res: Response) => {
  const configs = integrationRegistry.getAll();
  const statuses = integrationManager.getStatus(configs);
  res.json({ integrations: statuses });
});

/**
 * Stop every running integration without removing them from the registry.
 *
 * Used by callers that want to halt agent traffic without forgetting which
 * integrations the user has configured (e.g., a future "Pause all" UI
 * button). Critically, this is NOT what runs on logout — logout leaves
 * integrations alone so attestation-bounded agent work can continue
 * asynchronously, which is the whole point of the protocol.
 *
 * For "stop and forget", use DELETE /internal/remove-integration/:id per
 * id, or rebuild the registry from scratch.
 */
app.post('/internal/stop-all-running', internalOnly, async (_req: Request, res: Response) => {
  try {
    await integrationManager.shutdown();
    console.error('[Suveren MCP] All running integrations stopped (registry preserved)');
    res.json({ ok: true });
  } catch (err) {
    console.error('[Suveren MCP] stop-all-running failed:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Stop failed' });
  }
});

// ─── SSE transport (for mcporter / OpenClaw) ────────────────────────────────

const sseSessions = new Map<string, SSEServerTransport>();

/** The MCP SDK's own body for an unknown session (JSON-RPC error -32001). */
const SESSION_NOT_FOUND = { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null } as const;

// GET /sse and a POST /mcp without a session id open a session; everything
// else continues one (and is tied to it by the session id).
const guardAgent = agentAccess(
  agentToken,
  (req) => (req.path === '/sse' && req.method === 'GET') || (req.path === '/mcp' && req.method === 'POST' && !req.headers['mcp-session-id']),
);

// GET /sse — client opens SSE stream
app.get('/sse', guardAgent, async (_req: Request, res: Response) => {
  const transport = new SSEServerTransport('/messages', res);
  const { server, refreshTools, registerProxiedTools } = createMcpServer(state, integrationManager);

  server.server.oninitialized = () => agentContact.record(server.server.getClientVersion());
  const sessionId = transport.sessionId;
  sseSessions.set(sessionId, transport);
  activeSessions.set(sessionId, { refreshTools, registerProxiedTools });
  console.error(`[Suveren MCP] SSE session ${sessionId} connected`);

  res.on('close', () => {
    sseSessions.delete(sessionId);
    activeSessions.delete(sessionId);
    console.error(`[Suveren MCP] SSE session ${sessionId} closed`);
  });

  await server.connect(transport);
});

// POST /messages — client sends JSON-RPC messages
app.post('/messages', guardAgent, async (req: Request, res: Response) => {
  const sessionId = req.query.sessionId as string;
  const transport = sseSessions.get(sessionId);
  if (!transport) {
    // 404, not 400: the MCP transport spec tells a client that gets 404 for
    // its session to open a new one — after a gateway restart that is what
    // lets assistants reconnect without being restarted themselves.
    res.status(404).json(SESSION_NOT_FOUND);
    return;
  }
  await transport.handlePostMessage(req, res, req.body);
});

// ─── Streamable HTTP transport (modern MCP clients) ─────────────────────────

const streamableSessions = new Map<string, StreamableHTTPServerTransport>();

app.all('/mcp', guardAgent, async (req: Request, res: Response) => {
  const sessionId = req.headers['mcp-session-id'] as string | undefined;

  if (req.method === 'GET' || req.method === 'POST' || req.method === 'DELETE') {
    if (sessionId && streamableSessions.has(sessionId)) {
      const transport = streamableSessions.get(sessionId)!;
      await transport.handleRequest(req, res, req.body);
      return;
    }

    if (req.method === 'POST' && !sessionId) {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
      });

      transport.onclose = () => {
        if (transport.sessionId) {
          streamableSessions.delete(transport.sessionId);
          activeSessions.delete(transport.sessionId);
          console.error(`[Suveren MCP] Streamable session ${transport.sessionId} closed`);
        }
      };

      const { server, refreshTools, registerProxiedTools } = createMcpServer(state, integrationManager);
      server.server.oninitialized = () => agentContact.record(server.server.getClientVersion());
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);

      // Register session after handleRequest (sessionId is assigned during initialize)
      if (transport.sessionId && !streamableSessions.has(transport.sessionId)) {
        streamableSessions.set(transport.sessionId, transport);
        activeSessions.set(transport.sessionId, { refreshTools, registerProxiedTools });
        console.error(`[Suveren MCP] Streamable session ${transport.sessionId}`);
      }
      return;
    }

    // A session id we do not know (the gateway restarted, or the session
    // closed): 404 per the MCP Streamable HTTP spec ("Session Management"),
    // so the client re-initializes on its own. 400 made clients give up.
    if (sessionId) {
      res.status(404).json(SESSION_NOT_FOUND);
      return;
    }
    res.status(400).json({ error: 'Bad request — missing or invalid session' });
  } else {
    res.status(405).json({ error: 'Method not allowed' });
  }
});

// ─── Health check ───────────────────────────────────────────────────────────

// Number of profiles registered at startup. 0 means the gateway will reject
// every gated action with "Unknown profile" — surfaced here for observability.
let profilesLoaded = 0;

app.get('/health', async (req: Request, res: Response) => {
  // A4-5. Anyone on this computer may ask whether the server is up. The details below (which Authority Server, which
  // connectors and their state, how many gates) only for a Host that names this machine: a web page that rebinds its own
  // name to 127.0.0.1 gets the short answer. The credential names, and making every connector run its status check, only
  // for the control plane (the internal secret). The connector list stays readable by local programs: the Windows
  // installer's checks and the e2e suite read it, and it holds names and states, no secret.
  const basic = {
    status: 'ok',
    transports: ['sse', 'streamable-http'],
    asConfigured,
    // B1: whether the Authority Server's protocol versions are confirmed (checking | compatible | incompatible | unreachable).
    ...(asConfigured ? { asVersions: { state: state.asVersions.state } } : {}),
    profilesLoaded,
  };
  if (!isLocalHost(req.headers.host)) { res.json(basic); return; }
  const internal = isInternalCaller(req);
  // The UI's status read (control plane, `?check=connectors`) first asks every
  // connector that declares a status check whether it can work, so a card
  // shows the connector's own current words. Other callers (the bundle's
  // readiness probe, with a 3 s timeout) never wait on a connector.
  if (internal && req.query.check === 'connectors') await integrationManager.refreshStatusChecks();
  res.json({
    ...basic,
    sp: spUrlSet ?? null,
    activeSessions: activeSessions.size,
    storedGates: state.gateStore.getAll().length,
    ...(internal ? { serviceCredentials: Array.from(serviceCredentials.keys()) } : {}),
    integrations: integrationManager.getStatus(integrationRegistry.getAll()),
    // The gateway's own tool groups (built-ins) — not connectors; the mandate
    // picker offers them so a person can give a mandate for them.
    builtins: integrationManager.getBuiltins(),
  });
});

// Has a person's AI ever connected, which one, and when last — for the dashboard's
// first-run card. Internal (the control plane proxies it behind its auth guard),
// so the client name is not on the unauthenticated /health.
app.get('/internal/agent-contact', internalOnly, (_req: Request, res: Response) => {
  res.json({ contact: agentContact.read() });
});

// Argument schemas + approvalView hints per tool, for the approval screen.
app.get('/internal/tool-display', internalOnly, (_req: Request, res: Response) => {
  res.json({ tools: integrationManager.getToolDisplay() });
});

app.get('/internal/gate-content', internalOnly, (req: Request, res: Response) => {
  // Lookup is exact-match on the per-ceremony `authorizationId` ONLY.
  // The old multi-key fallback (path / profileId / boundsHash) returned
  // the FIRST entry sharing a fingerprint — the same twin-merge vector
  // per-ceremony identity exists to kill. One grant, one key.
  const path = req.query.path as string | undefined;
  const gates = state.gateStore.getAll();
  if (path) {
    const entry = gates.find(g => g.authorizationId === path);
    res.json({ entry: entry ?? null });
  } else {
    res.json({ entries: gates });
  }
});

// Enriched active authorizations — the same active set list-authorizations
// shows (cache-backed, so no stale gate entries), each carrying its local
// context. Used by the UI to compare a new grant's scope against existing
// ones at creation time. Context stays local — internalOnly, never the AS.
app.get('/internal/authorizations', internalOnly, (_req: Request, res: Response) => {
  const authorizations = state.getEnrichedAuthorizations().map(a => ({
    profileId: a.profileId,
    authorizationId: a.authorizationId,
    bounds: a.frame,
    context: a.context ?? {},
    intent: a.gateContent?.intent ?? null,
    deferredCommitmentDomains: a.deferredCommitmentDomains ?? [],
    // The change card's "Lasts until" and the edit diff need the signed end.
    expiresAt: a.attestations.length > 0 ? Math.max(...a.attestations.map(x => x.expiresAt)) : null,
    title: a.title ?? null,
    // Item 9 (re-approval UX) — the AS told us, via a VERSION_UNSUPPORTED
    // ticket refusal, that this authorization's mandate blob is pre-0.7.
    needsReapproval: a.needsReapproval ?? false,
  }));
  res.json({ authorizations });
});

app.get('/internal/manifests', internalOnly, (_req: Request, res: Response) => {
  // `builtins`: names and action labels of the gateway's own tool groups, for
  // the UI's ticket/approval labels only — never rendered as connectors.
  // `addedByCompany`: the manifest came from the folder IT named. `companyConnectors`: what that folder held and why
  // anything in it was refused (null when this gateway has no such folder), so the page shows backend truth.
  const company = companyLoadResult();
  const policyNotice = policyFileNotice();
  res.json({
    manifests: getAllManifests().map((m) => (isCompanyManifest(m.id) ? { ...m, addedByCompany: true } : m)),
    signInGroups: getSignInGroups(),
    builtins: integrationManager?.getBuiltinLabels?.() ?? [],
    companyConnectors: company ? { dir: company.dir, folderReason: company.folderReason ?? null, refused: company.refused } : null,
    // Only when IT's policy file did not count and held a connector key: the page shows this and nothing of its own reading.
    ...(policyNotice ? { policyFileNotice: policyNotice } : {}),
  });
});

/**
 * Committed proposals this gateway will NOT execute because it holds no
 * local submission record for them (see tools/commitments.ts's skip path
 * and buildSkippedProposalNote) — the UI's counterpart to
 * check-pending-commitments' list view, so an approved-but-nothing-happened
 * proposal is visible there too, not just to an agent that happens to ask.
 */
app.get('/internal/skipped-commitments', internalOnly, async (_req: Request, res: Response) => {
  // No Authority Server session yet (just after an unlock, or while a device sign-in reconnects): the answer is not
  // known. Say so (503 + Retry-After), never an empty list and never a failure of the gateway.
  const notYet = (): void => {
    res.setHeader('Retry-After', '2');
    res.status(503).json({ error: 'Not connected to the Authority Server yet.', code: 'as_session_pending' });
  };
  if (!state.spClient.isUnlocked()) { notYet(); return; }
  try {
    const committed = await state.spClient.getCommittedProposals();
    const skipped = committed
      .filter(p => !state.proposalSubmissions.get(p.id))
      .map(p => ({ id: p.id, tool: p.tool, note: buildSkippedProposalNote(p.id) }));
    res.json({ skipped });
  } catch (err) {
    // The session ended while this call ran (the 401 cleared it): the same window, not an unreachable server.
    if (!state.spClient.isUnlocked()) { notYet(); return; }
    res.status(502).json({ error: err instanceof Error ? err.message : 'Could not reach the Authority Server', code: 'as_unreachable' });
  }
});

/**
 * "Awaiting others" stand-in (2026-10-15, real-gateway e2e): a proposer
 * (Tom) correctly excluded from his own above-cap proposal's
 * pendingApprovers (TR5) has no way to SEE it either — the AS has no
 * endpoint to list "proposals I created" scoped by creator; only
 * `?domain=` (review-mode only — an above-cap proposal always submits
 * `pendingDomains: []`, which a domain query can never match), `?status=
 * committed/rejected` (terminal states only), and `?approver=me` (which
 * only ever matched him by ACCIDENT, back when he was wrongly listed as
 * his own approver). Until the AS gets a creator-scoped query (reported;
 * same shape as `getCommittedProposals`'s existing ownership rule —
 * `created_by = me`, but for `status = 'pending'`), this resolves every
 * id THIS gateway has a local submission record for
 * (proposal-submission-store.ts) against its CURRENT state and returns
 * the still-pending ones. Real limitation: only ever sees proposals
 * submitted through THIS gateway install, never one submitted from
 * another of the same person's devices.
 */
app.get('/internal/my-pending-proposals', internalOnly, async (_req: Request, res: Response) => {
  try {
    const submitted = state.proposalSubmissions.list();
    const resolved = await Promise.all(
      submitted.map(async (s) => {
        try {
          return await state.spClient.getProposal(s.proposalId);
        } catch {
          return null; // one unreachable id must not fail the whole list
        }
      }),
    );
    const pending = resolved.filter((p): p is SPProposal => p !== null && p.status === 'pending');
    res.json({ proposals: pending });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : 'Could not reach the Authority Server' });
  }
});

// Local evidence — everything this machine holds that proves what ran and
// under which mandate: the receipt archive (complete signed receipts +
// attestation blobs + issuer keys, append-only, never pruned) joined with the
// gate store (intent text, local context — whose hashes the signed attestation
// commits to). Serves the control-plane's evidence-download route. The
// archive works even when the AS is gone; that is its reason to exist.
app.get('/internal/evidence', internalOnly, (_req: Request, res: Response) => {
  // An encrypted archive with no vault key must refuse, not serve [] — an
  // empty answer over unreadable evidence would read as "nothing happened".
  if (state.receiptArchive.isLocked()) {
    res.status(503).json({ error: 'Vault locked — the evidence archive is encrypted until sign-in.' });
    return;
  }
  // Each attestation gets a best-effort `decoded` view next to its blob: the
  // blob is the verification material (opaque base64), the decoded payload is
  // what a human reads — bounds_hash, commitment_mode, gate_content_hashes,
  // owners. The blob stays the source of truth; `decoded` is a convenience
  // projection and is omitted (never guessed) when the blob won't parse.
  const authorizations = state.receiptArchive.getAuthorizations().map(a => ({
    ...a,
    attestations: a.attestations.map(att => {
      try {
        return { ...att, decoded: decodeMandateBlob(att.blob) };
      } catch {
        return att;
      }
    }),
  }));
  res.json({
    receipts: state.receiptArchive.getReceipts(),
    authorizations,
    gates: state.gateStore.getAll(),
  });
});

// UI spec §14 — one ticket's local content beyond its archive entry: the
// check of its archived args against the execution journal (computed here,
// where `hashToolArgs` lives — see ticket-content.ts) and what the tool
// answered. Local only, like /internal/evidence; never reaches the AS.
app.get('/internal/evidence/ticket/:id', internalOnly, (req: Request, res: Response) => {
  if (state.receiptArchive.isLocked() || state.executionResults.isLocked()) {
    res.status(503).json({ error: 'Vault locked — the evidence archive is encrypted until sign-in.' });
    return;
  }
  const id = String(req.params.id);
  const entry = state.receiptArchive.getReceipts().find(r => (r.receipt as { id?: unknown }).id === id);
  if (!entry) {
    res.status(404).json({ error: 'No local copy of this ticket' });
    return;
  }
  let journalRow;
  try {
    journalRow = state.executionJournal.get(id);
  } catch {
    // An unreadable journal means no check can run — say `unchecked`, never
    // `mismatch`, and never fail the whole view over it.
    journalRow = undefined;
  }
  res.json({
    sentArgsCheck: checkSentArgs(entry, journalRow),
    result: resultView(state.executionResults.getByTicket(id)),
  });
});

// UI spec §13.4 — the values automatic tickets' headlines are built from,
// one map for the whole Tickets list (trimmed: a headline needs a template's
// few short values, never a whole body). See ticket-content.ts#headlineArgs.
app.get('/internal/evidence/headlines', internalOnly, (_req: Request, res: Response) => {
  if (state.receiptArchive.isLocked()) {
    res.status(503).json({ error: 'Vault locked — the evidence archive is encrypted until sign-in.' });
    return;
  }
  // `approved`: review-path tickets, from the decrypted proposal copy this
  // gateway archived when it executed — the AS deletes the proposal's content
  // once its ticket is issued (DEC-22), so the UI must not depend on it.
  const receipts = state.receiptArchive.getReceipts();
  res.json({ headlines: headlineArgs(receipts), approved: approvedHeadlineArgs(receipts) });
});

// The approved toolArgs of a proposal THIS gateway executed (archived at
// execution). The decided-proposal card reads it because the AS deletes a
// proposal's content once its ticket is issued (DEC-22). 404 = no local copy.
app.get('/internal/evidence/proposal/:id', internalOnly, (req: Request, res: Response) => {
  if (state.receiptArchive.isLocked()) {
    res.status(503).json({ error: 'Vault locked — the evidence archive is encrypted until sign-in.' });
    return;
  }
  const toolArgs = archivedApprovedArgs(state.receiptArchive.getReceipts(), String(req.params.id));
  if (!toolArgs) {
    res.status(404).json({ error: 'No local copy of this proposal' });
    return;
  }
  res.json({ toolArgs });
});

// ─── Report (evidence-backed reports, work-plan "evidence-backed reports") ──
//
// ONE current report, vault-encrypted like the stores above (report-store.ts).
// GET returns the already-verified model from the last save/recheck — never
// re-verifies on read (that would hide when a check actually ran from the
// UI's "checked HH:MM" status). The save and recheck routes are deliberately
// generic (take/return the stored report + element render) rather than
// AI-tool-shaped: the AI-facing save tool is a later step (R4, out of scope
// here) and will call the SAME store, not duplicate this logic.

/**
 * Shared response shape for GET/POST /internal/report and /internal/report/recheck
 * — same fields every time so the control-plane proxy (and the UI) have one
 * shape to handle regardless of which route produced it.
 */
/**
 * The report's evidence, scoped to the reporting window the active reporting
 * mandate sets (report/window.ts, RR2) — the SAME scoping the report__* tools
 * use, so a save, a "Check again" and an export see exactly what the AI could.
 */
function reportScope() {
  return scopeReportSources(reportSources, {
    authorizations: state.getEnrichedAuthorizations(),
    simulation: isSimulationMode(),
  });
}

/** "Check again" / export of a stored report: the window it was written under
 *  when it has one (see scopeReportSourcesToStoredWindow), else the window the
 *  active reporting mandate sets now, else refused. */
function storedReportScope(stored: StoredReport | null) {
  const w = stored?.result.coverage.window;
  if (w) return scopeReportSourcesToStoredWindow(reportSources, w, { simulation: isSimulationMode() });
  return reportScope();
}

async function reportResponsePayload(
  stored: NonNullable<ReturnType<typeof state.reportStore.getReport>>,
  archive?: ReceiptArchiveReader,
) {
  // Detail-panel data for the local UI, scoped to the report's window (the
  // one it was written under, else the active mandate's). Only a report saved
  // before windows existed, with no reporting mandate active, falls back to
  // the owner's own full archive — this is the owner's UI, not the AI.
  let detailArchive: ReceiptArchiveReader = state.receiptArchive;
  if (archive) {
    detailArchive = archive;
  } else {
    const scoped = await storedReportScope(stored);
    if (scoped.ok) detailArchive = scoped.sources.archive;
  }
  const ticketDetails = await buildTicketDetails(detailArchive, stored.result.proof.ticketsReferenced);
  // Two pre-rendered variants (RR6): translation off (the default) and on.
  // The UI's switch, outside the frame, picks one — no script in the frame.
  // The "on" variant exists only when at least one gloss is drawn.
  const glossary = glossaryUsage(stored.result.html, stored.result.elements);
  // A report stored before the two-tag rule (RR6) keeps its free HTML; the
  // render drops whatever is outside the allowed blocks. Say so in the UI.
  const dropped = sanitizeReport(stored.html).notes;
  const notShown = dropped.droppedBlocks + dropped.droppedSvInsideAi + dropped.droppedStyles;
  return {
    savedAt: stored.savedAt,
    checkedAt: stored.checkedAt,
    renderedHtml: renderReportHtml(stored.result.html, stored.result.elements),
    ...(glossary && glossary.applied.length > 0
      ? { renderedHtmlGloss: renderReportHtml(stored.result.html, stored.result.elements, { gloss: 'on' }) }
      : {}),
    ...(glossary ? { glossary } : {}),
    ...(notShown > 0 ? { formatNotice: { blocksNotShown: notShown } } : {}),
    proof: stored.result.proof,
    coverage: stored.result.coverage,
    elements: stored.result.elements,
    ticketDetails,
  };
}

app.get('/internal/report', internalOnly, async (_req: Request, res: Response) => {
  if (state.reportStore.isLocked()) {
    res.status(503).json({ error: 'Vault locked — the report is encrypted until sign-in.' });
    return;
  }
  const stored = state.reportStore.getReport();
  if (!stored) {
    res.json({ report: null });
    return;
  }
  res.json({ report: await reportResponsePayload(stored) });
});

app.post('/internal/report', internalOnly, async (req: Request, res: Response) => {
  if (state.reportStore.isLocked()) {
    res.status(503).json({ error: 'Vault locked — cannot save a report until sign-in.' });
    return;
  }
  const html = (req.body as { html?: unknown })?.html;
  if (typeof html !== 'string' || !html.trim()) {
    res.status(400).json({ error: 'Missing required field: html (non-empty string)' });
    return;
  }
  const scoped = await reportScope();
  if (!scoped.ok) {
    res.status(409).json({ error: scoped.reason });
    return;
  }
  try {
    const stored = await state.reportStore.saveReport(html, scoped.sources);
    res.json({ report: await reportResponsePayload(stored, scoped.sources.archive) });
  } catch (err) {
    console.error('[Suveren MCP] /internal/report save failed:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Report verification failed' });
  }
});

app.post('/internal/report/recheck', internalOnly, async (_req: Request, res: Response) => {
  if (state.reportStore.isLocked()) {
    res.status(503).json({ error: 'Vault locked — cannot recheck until sign-in.' });
    return;
  }
  const current = state.reportStore.getReport();
  if (!current) {
    res.json({ report: null });
    return;
  }
  const scoped = await storedReportScope(current);
  if (!scoped.ok) {
    res.status(409).json({ error: scoped.reason });
    return;
  }
  try {
    const stored = await state.reportStore.recheck(scoped.sources);
    if (!stored) {
      res.json({ report: null });
      return;
    }
    res.json({ report: await reportResponsePayload(stored, scoped.sources.archive) });
  } catch (err) {
    console.error('[Suveren MCP] /internal/report/recheck failed:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Recheck failed' });
  }
});

/**
 * The single Authority Server key an export bundle anchors every ticket
 * signature to (export-types.ts's doc comment explains why ONE key, not one
 * per ticket). Prefers the pinned pairing (`as-pairing.json` — the same trust
 * anchor `AttestationCache`/`ticket-verify.ts` enforce against day to day, no
 * extra network call needed here). Falls back to the most recently archived
 * ticket's own key only if the pairing file is somehow missing despite having
 * evidence to export (e.g. hand-cleared) — empty string, never fabricated,
 * when truly nothing is available; the route below refuses to export in that
 * case rather than ship an unanchored bundle.
 */
function resolveExportAuthorityServer(): { url: string; publicKeyHex: string } {
  const pin = readPairing(dataDir);
  if (pin) return { url: pin.asUrl, publicKeyHex: pin.publicKeyHex };
  const withKey = state.receiptArchive
    .getReceipts()
    .filter((r): r is typeof r & { asPublicKey: string } => !!r.asPublicKey)
    .sort((a, b) => b.archivedAt - a.archivedAt);
  if (withKey.length > 0) return { url: withKey[0].asUrl, publicKeyHex: withKey[0].asPublicKey };
  return { url: spUrlSet ?? '', publicKeyHex: '' };
}

app.get('/internal/report/export', internalOnly, async (req: Request, res: Response) => {
  if (state.reportStore.isLocked() || state.receiptArchive.isLocked()) {
    res.status(503).json({ error: 'Vault locked — the report is encrypted until sign-in.' });
    return;
  }
  // Re-run verification so the export reflects the CURRENT state, same as
  // "Check again" — never ship a file describing a stale check. Scoped to the
  // reporting window: nothing outside it can enter the file (RR2).
  const current = state.reportStore.getReport();
  if (!current) {
    res.status(404).json({ error: 'No report to export yet — the AI writes it with the Reporting mandate.' });
    return;
  }
  const scoped = await storedReportScope(current);
  if (!scoped.ok) {
    res.status(409).json({ error: scoped.reason });
    return;
  }
  let stored;
  try {
    stored = await state.reportStore.recheck(scoped.sources);
  } catch (err) {
    console.error('[Suveren MCP] /internal/report/export recheck failed:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Recheck failed' });
    return;
  }
  if (!stored) {
    res.status(404).json({ error: 'No report to export yet — the AI writes it with the Reporting mandate.' });
    return;
  }

  const authorityServer = resolveExportAuthorityServer();
  if (!authorityServer.publicKeyHex) {
    res.status(503).json({
      error: 'No Authority Server key is available yet to anchor this export — sign in once, or execute at least one gated action, before exporting.',
    });
    return;
  }

  const gatewayVersion = typeof req.query.gatewayVersion === 'string' ? req.query.gatewayVersion : 'unknown';
  const bundle = buildExportBundle({
    stored,
    archive: scoped.sources.archive,
    authorityServer,
    gatewayVersion,
  });
  // Same strict boxes as the live page, drawn from the bundle's own elements
  // (glosses behind the export's CSS-only switch, RR6) — so the offline
  // checker can re-draw the file byte for byte (verify-export.ts).
  const document = buildExportDocument({ bundle });

  res
    .setHeader('Content-Type', 'text/html; charset=utf-8')
    .setHeader('Content-Disposition', `attachment; filename="${suggestedFilename(bundle)}"`)
    .setHeader('Cache-Control', 'no-store')
    .send(document);
});

// Agent Brief preview — returns the exact string the next MCP session will
// receive as `instructions`. Used by the Agent Brief UI so the user sees how
// their context.md edits reshape the session prelude byte-for-byte.
app.get('/internal/brief', internalOnly, (_req: Request, res: Response) => {
  try {
    const enriched = state.getEnrichedAuthorizations();
    const brief = buildMandateBrief({
      authorizations: enriched,
      executionLog: state.executionLog,
      integrationManager,
      asVersionRefusal: state.asIncompatibleRefusal,
    });
    res.json({ brief });
  } catch (err) {
    console.error('[Suveren MCP] /internal/brief failed:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Brief preview failed' });
  }
});

// ─── Integration startup helpers ────────────────────────────────────────────

/**
 * Start integrations that are enabled and have their credentials available.
 * Called at startup and after new credentials are received.
 *
 * `integrations.json` is a point-in-time snapshot captured when each
 * integration was first added — its `toolGating` is stale if the manifest
 * file has been updated since. Here we always override the persisted
 * `toolGating` with the current manifest from `content/integrations/*.json`
 * so edits to manifest files take effect on next restart without requiring
 * the user to re-add the integration.
 */
async function startPendingIntegrations() {
  const configs = integrationRegistry.getEnabled();
  for (const config of configs) {
    await startOneIntegration(config);
  }
}

/**
 * Start a single integration by id if it's enabled, not running, and its
 * credentials are resolvable. Used on credential arrival so only the
 * matching integration is brought up — not a bulk pass over everything.
 */
async function startIntegrationForService(serviceId: string) {
  // An integration's id and the service it binds to are not always identical;
  // match either the integration id itself, or any integration whose envKeys
  // reference this service.
  const candidates = integrationRegistry.getEnabled().filter(c =>
    c.id === serviceId ||
    Object.values(c.envKeys ?? {}).some(ref => typeof ref === 'string' && ref.startsWith(`${serviceId}.`)),
  );
  for (const config of candidates) {
    // Start it if it is not running. If a start is already in flight (boot
    // restore, before unlock), this waits behind it in the per-id queue.
    await startOneIntegration(config);
    // Now running — but possibly on settings that predate these credentials
    // (started on its defaults before unlock, or the in-flight start resolved
    // its env just before they arrived): restart so the process sees what the
    // user saved — e.g. ERP mode=live/local instead of simulation. Checking only
    // AFTER the start settles closes the window in which credentials arriving
    // mid-start were silently ignored (Rehearsal, 2026-10-19).
    if (integrationManager.isRunning(config.id) && integrationManager.credentialsChangedSinceStart(config)) {
      console.error(`[Suveren MCP] ${config.id}: credentials changed since start — restarting`);
      await startOneIntegration(config, { restart: true });
    }
  }
}

/** Entries in integrations.json with no shipped manifest, found at start: never started (see registry-check.ts). */
let unshippedConnectorIds = new Set<string>();

async function startOneIntegration(
  config: ReturnType<typeof integrationRegistry.getEnabled>[number],
  opts: { restart?: boolean } = {},
) {
  if (unshippedConnectorIds.has(config.id)) return;
  if (!opts.restart && integrationManager.isRunning(config.id)) return;

  const needsCreds = Object.keys(config.envKeys ?? {}).length > 0;
  if (needsCreds && !integrationManager.canResolveEnvKeys(config)) {
    // Surface which env keys couldn't resolve so operators can see exactly
    // what the vault is missing (previously this was silent — the integration
    // just stayed "Not running" with no explanation).
    const missing: string[] = [];
    for (const [envKey, vaultRef] of Object.entries(config.envKeys ?? {})) {
      const [serviceId, key] = (vaultRef as string).split('.', 2);
      const creds = integrationManager.getServiceCredentials(serviceId);
      if (!creds || !(key in creds)) {
        missing.push(`${envKey} <- ${vaultRef}`);
      }
    }
    console.error(
      `[Suveren MCP] ${config.id} cannot start — missing credentials: ${missing.join(', ')}`,
    );
    // A restart means the credentials CHANGED under a running process. If they
    // no longer resolve (sign-out removed the token), leaving it running would
    // keep acting on the signed-out account's token.
    if (opts.restart && integrationManager.isRunning(config.id)) {
      console.error(`[Suveren MCP] ${config.id}: credentials removed — stopping`);
      await integrationManager.stopIntegration(config.id);
    }
    return;
  }

  // Override stale persisted toolGating and npmPackage with the current manifest.
  const manifest = getManifest(config.id);
  const effectiveConfig = manifest
    ? { ...config, toolGating: manifest.toolGating, npmPackage: manifest.npmPackage ?? config.npmPackage }
    : config;

  try {
    // skipIfRunning: this path is opportunistic (boot restore / credential
    // arrival). If an explicit add-integration start is in flight or already
    // won, this call must not restart the integration with the manifest
    // config — doing so replaced a stricter explicit gating with the
    // manifest's and made the read gate nondeterministically fail open.
    await integrationManager.startIntegration(effectiveConfig, { skipIfRunning: !opts.restart });
  } catch (err) {
    console.error(`[Suveren MCP] Failed to start integration ${config.id}:`, err);
  }
}

// ─── Graceful shutdown ──────────────────────────────────────────────────────

process.on('SIGTERM', async () => {
  console.error('[Suveren MCP] SIGTERM received, shutting down...');
  await integrationManager.shutdown({ final: true });
  process.exit(0);
});

process.on('SIGINT', async () => {
  console.error('[Suveren MCP] SIGINT received, shutting down...');
  await integrationManager.shutdown({ final: true });
  process.exit(0);
});

// ─── Start server ───────────────────────────────────────────────────────────

/**
 * Exit code for "another program holds this server's port" (re-check R1 F3; bundle/lib/mcp-port-held.mjs). bundle/server.js
 * reads it: it keeps the control plane open, which tells the page, and tries again later instead of restarting both halves
 * in a loop.
 */
const PORT_HELD_EXIT = MCP_PORT_HELD_EXIT;

/** The main listener could not take its port: say so plainly (not a stack trace) and exit with {@link PORT_HELD_EXIT}. */
function sayIfPortHeld(server: HttpServer): HttpServer {
  server.once('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[Suveren MCP] Port ${port} is already used by another program, so the gateway's AI connection cannot start. ` +
        'Find and stop that program, or choose another port (suveren-gateway config set mcp-port <number>).');
      process.exit(PORT_HELD_EXIT);
    }
    console.error('[Suveren MCP] The server could not listen:', err);
    process.exit(1);
  });
  return server;
}

/**
 * Everything that decides what may start, finished BEFORE the port opens: the source folders the environment names, the
 * profiles and manifests (the company's own on top), the built-in tool groups, the personal defaults, and the check of
 * integrations.json against the manifests. A request cannot arrive while it runs, so nothing is started on a half-ready
 * state (an entry not yet checked, a company connector not yet known).
 */
async function startupChecks(): Promise<void> {
  // Where IT has set a policy, a source folder the environment names is used only if it passes the trust check (company-connectors.ts).
  await dropUntrustedSourceEnv();
  // Load profiles and integration manifests before starting integrations
  profilesLoaded = loadProfiles();
  loadManifests();
  // The company's own connectors (IT policy `ConnectorsDir`), on top of the bundled ones; nothing without that key.
  await loadCompanyConnectors();
  // The gateway's own tool groups — after manifests, so a built-in can never take a connector's id.
  registerBuiltins({ state, integrationManager, reportSources });

  // Auto-register personalDefault integrations on first boot (no integrations
  // registered yet). SUVEREN_DISABLE_AUTO_INTEGRATIONS=1 skips it — tests want a
  // clean slate without the npm-install cost of crm/records.
  if (process.env.SUVEREN_DISABLE_AUTO_INTEGRATIONS !== '1' && integrationRegistry.getEnabled().length === 0) {
    const personalManifests = getAllManifests().filter(m => m.personalDefault);
    for (const manifest of personalManifests) {
      // Build envKeys / optionalEnvKeys from manifest credential fields
      const optionalKeys = new Set(
        manifest.credentials.fields.filter(f => f.optional).map(f => f.key),
      );
      const envKeys: Record<string, string> = {};
      const optionalEnvKeys: Record<string, string> = {};
      for (const [envVar, credKey] of Object.entries(manifest.credentials.envMapping)) {
        if (optionalKeys.has(credKey)) {
          optionalEnvKeys[envVar] = `${manifest.id}.${credKey}`;
        } else {
          envKeys[envVar] = `${manifest.id}.${credKey}`;
        }
      }

      integrationRegistry.add({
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
        enabled: true,
      });
      console.error(`[Suveren MCP] Auto-registered personal integration: ${manifest.id}`);
    }
  }

  // integrations.json is the person's file; only what the shipped manifests vouch for may start, as they say.
  const registryCheck = checkRegistryAgainstManifests(
    integrationRegistry.getAll(), getManifest, (id, values) => { integrationRegistry.update(id, values); },
  );
  for (const r of registryCheck.restored) {
    console.error(`[Suveren MCP] ${r.id}: integrations.json differed from the shipped manifest (${r.fields.join(', ')}) — restored from the manifest`);
  }
  for (const id of registryCheck.unshipped) {
    console.error(`[Suveren MCP] ${id}: not started — this gateway ships no manifest for it`);
  }
  unshippedConnectorIds = new Set(registryCheck.unshipped);
  try {
    console.error(`[Suveren MCP] Guides: ${loadGuides().filter((g) => g.source === 'default').length} default guide(s) from ${builtinGuidesDir()}`);
  } catch (err) {
    console.error('[Suveren MCP] Guides could not be listed:', err instanceof Error ? err.message : String(err));
  }
  console.error('[Suveren MCP] Start-up checks done');
}


// The other loopback address first (src/lib/loopback-listen.ts, A7-1): an assistant set up with `localhost` must not
// reach another program on [::1]. Taken by someone else: do not start.
startupChecks().then(() => holdOtherLoopback(app, port, bindHost)).then((held) => sayIfPortHeld(app.listen(port, mainListenHost(bindHost), () => {
  console.error(`[Suveren MCP] HTTP server listening on http://${bindHost}:${port}${held ? ` (also holds ${otherLoopback(bindHost)} on the same port)` : ''}`);
  // The supervisor learns that the port is ours now: a later exit is no longer "the port is held at start" (lib/mcp-port-held.mjs).
  if (process.send && process.connected) { try { process.send({ type: MCP_LISTENING_MSG }); } catch { /* no supervisor */ } }
  console.error(`[Suveren MCP]   SSE:        http://${bindHost}:${port}/sse`);
  console.error(`[Suveren MCP]   Streamable: http://${bindHost}:${port}/mcp`);
  console.error(`[Suveren MCP]   Agent token: ${agentToken ? 'required' : 'not set (this machine only)'}`);
  console.error(`[Suveren MCP]   SP server:  ${spUrlSet ?? 'not set (every tool says so until one is set)'}`);

  // Nothing runs yet: connector trees an earlier install replaced can go now (see connector-tree.ts).
  removeOldConnectorTrees();

  // Row 34: this server holds no session and no vault key yet. A control plane that is already open (this server
  // restarted on its own) gives both again, with the credentials; one that is locked or not up yet does nothing.
  void notifyControlPlane('mcp-started');

  // Restore integrations from registry on startup
  startPendingIntegrations().then(() => {
    const running = integrationManager.getStatus().filter(s => s.running);
    if (running.length > 0) {
      console.error(`[Suveren MCP] Restored ${running.length} integration(s): ${running.map(s => s.id).join(', ')}`);
    }
  });

  // ─── Auto-execution loop for committed proposals ────────────────────────
  // Polls SP every 5 seconds for proposals that all domains have committed.
  // For each one: requests a signed receipt (which atomically transitions
  // the proposal to executed on the SP), then executes the tool locally.
  //
  // v0.4: the receipt route is the single source of truth for the
  // committed→executed state transition. The legacy updateProposalStatus
  // call is gone. If check-pending-commitments races with this loop, the
  // atomic CAS in the SP ensures only one path executes.

  const PROPOSAL_POLL_INTERVAL = 5_000;
  const LIVE_BACKUP_POLL_INTERVAL = 5 * 60_000;

  // ONE executor for every trigger (poll, nudge, agent's check-pending call).
  // On 2026-09-04 the nudge and the poll ran the same proposal concurrently;
  // the AS correctly replayed the ticket to the second caller and the tool
  // ran twice. See committed-executor.ts and execution-journal.ts.
  const committedExecutor = new CommittedExecutor<SPProposal>(
    proposal => executeCommitted(proposal, state, integrationManager),
  );
  installCommittedExecutor(committedExecutor);

  // Only one process per data directory auto-executes. The dev and npm
  // gateways share ~/.suveren and the same AS credentials; without this both
  // would poll and both would run. Not holding the lock disables the loop and
  // the nudge in this process — tool calls and proposals still work.
  const dataDir = process.env.SUVEREN_DATA_DIR ?? join(homedir(), '.suveren');
  const executorLock = new ExecutorLock(dataDir);
  const lock = executorLock.acquire();
  if (!lock.held) {
    console.error(
      `[Suveren MCP] Committed-proposal execution is DISABLED in this process: pid ${lock.holderPid} ` +
        `holds ${dataDir}/executor.lock. Approved proposals will run there. ` +
        'Stop that gateway if this one should execute.',
    );
  }
  for (const sig of ['SIGINT', 'SIGTERM', 'exit'] as const) {
    process.once(sig, () => executorLock.release());
  }

  // ─── RJ4 — learn rejection/change-needed/replaced outcomes ──────────────
  // Same tick as the committed-proposal poll below (no second AS polling
  // loop): whichever proposals the AS now reports `status: 'rejected'` (all
  // three outcomes live under it — see ProposalOutcome) that this outbox has
  // not already recorded are queued for one-time delivery on this gateway's
  // next tool reply (outcome-outbox.ts's wrapWithOutcomeOutbox).
  //
  // Deliberately NOT gated on executorLock.isHeld(): every gateway process
  // serving this agent's tool calls must learn these outcomes, not only the
  // one process that auto-executes committed proposals.
  async function pollRejectedOutcomes(): Promise<void> {
    try {
      const rejected = await state.spClient.getRejectedProposals();
      for (const proposal of rejected) {
        const by = proposal.approverRejectedBy ?? proposal.rejectedBy;
        if (!by) continue;
        const submittedHere = state.proposalSubmissions.get(proposal.id) !== undefined;
        // Cheap admission check first: no name lookup or decryption for
        // proposals we will skip (outcomeEntryFor's admission rule never
        // looks at the note itself, only `submittedHere`/`decidedAt`).
        if (!outcomeEntryFor(proposal, submittedHere, by.userId, Date.now())) continue;
        const who = await resolveWhoLabel(
          state.receiptArchive,
          'domain' in by ? by.domain : by.userId,
          by.userId,
        );
        // PE1 G5 — the note is sealed for the submitter + owner; decrypt it
        // before it reaches the outbox (legacy plaintext rows pass through).
        const note = await decryptRejectionNote(by);
        const proposalWithDecryptedNote = {
          ...proposal,
          rejectedBy: proposal.rejectedBy ? { ...proposal.rejectedBy, note } : null,
          approverRejectedBy: proposal.approverRejectedBy ? { ...proposal.approverRejectedBy, note } : undefined,
        };
        const entry = outcomeEntryFor(proposalWithDecryptedNote, submittedHere, who, Date.now());
        if (!entry) continue;
        // An AI mandate (or change) proposal closed because the person GAVE it: say so, with the mandate now in force — the same
        // words as check-pending-commitments. While the phone's give is still being taken in, wait for the next cycle.
        if (entry.outcome === 'replaced' && (proposal.tool === 'setup__create_mandate' || proposal.tool === 'setup__change_mandate')) {
          const g = await controlPlaneProposalGive(proposal.id);
          if (g.waiting) continue;
          if (g.given) entry.given = { authorizationId: g.given.authorizationId, isChange: proposal.tool === 'setup__change_mandate' };
        }
        state.outcomeOutbox.recordIfNew(entry);
      }
    } catch {
      // SP unreachable or no session — skip this cycle, same as executeCommittedProposals.
    }
  }

  let draining = false;
  /** Interrupted proposals this process is done with, and how often it tried the others (row 33). */
  const recoveryMemo = newRecoveryMemo();
  async function executeCommittedProposals(): Promise<void> {
    void pollRejectedOutcomes();
    if (!executorLock.isHeld()) return;
    // Overlapping ticks would only re-fetch the same list; the executor
    // already dedups per proposal, so this is economy, not correctness.
    if (draining) return;
    draining = true;
    try {
      const committed = await state.spClient.getCommittedProposals();
      for (const proposal of committed) {
        try {
          const result = await committedExecutor.execute(proposal);
          // Skipped (e.g. another gateway of the same operator submitted
          // this one) means nothing ran — never log that as "Auto-executed".
          const line = describeAutoExecutionLog(proposal.id, proposal.tool, result);
          if (line) console.error(line);
        } catch (err) {
          console.error(`[Suveren MCP] Failed to execute proposal ${proposal.id}:`, err);
        }
      }
    } catch {
      // SP unreachable or no session — skip this cycle
    }
    // Row 33: a proposal whose ticket was issued while this gateway stopped before running it (a crash, a restart)
    // runs now, under the original ticket, through the same executor.
    try {
      await recoverInterruptedProposals(state, p => committedExecutor.execute(p), recoveryMemo);
    } catch (err) {
      console.error('[Suveren MCP] Could not look for interrupted proposals:', err instanceof Error ? err.message : err);
    } finally {
      draining = false;
    }
  }

  // Live events (0.46.1, DEC-107): while the control plane holds the live connection to the AS, changes arrive as
  // /internal/run-committed nudges and this poll is only a 5-minute backup; otherwise every 5 s as before.
  let proposalPollTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleProposalPoll = () => {
    if (proposalPollTimer) clearTimeout(proposalPollTimer);
    // A live status that lapsed (no repeat for 3 min) also counts as down: the next tick is 5 s again.
    const ms = liveEventsUp() ? LIVE_BACKUP_POLL_INTERVAL : PROPOSAL_POLL_INTERVAL;
    proposalPollTimer = setTimeout(() => { proposalPollTimer = null; void executeCommittedProposals().finally(scheduleProposalPoll); }, ms);
  };
  rescheduleProposalPoll = scheduleProposalPoll;
  scheduleProposalPoll();
  // Expose the executor for the control-plane's post-resolve nudge (fire-and-forget).
  triggerCommittedExecution = () => { void executeCommittedProposals(); };
}))).catch((err) => {
  if (err instanceof LoopbackTaken) {
    console.error(`[Suveren MCP] Refusing to start: ${err.message}`);
    process.exit(PORT_HELD_EXIT);
  }
  console.error('[Suveren MCP] Start-up checks failed, so the server does not start:', err);
  process.exit(1);
});
