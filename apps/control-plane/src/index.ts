/**
 * Suveren Control Plane — Express server that:
 * 1. Serves the built Vite UI
 * 2. Handles cookie-less API key authentication
 * 3. Proxies /api/* to the hosted SP (injecting server-side cookie, auth-guarded)
 * 4. Forwards gate-content to MCP server
 * 5. Provides encrypted vault endpoints
 * 6. Proxies AI assistant requests (keys never sent to browser)
 * 7. Proxies GitHub API requests (PAT never sent to browser)
 */

// First, before any other module: SIGUSR1 must not open this process's debugger (bundle/lib/no-debug-signal.mjs).
import '../../../bundle/lib/no-debug-signal.mjs';
import { TouchBrowsers } from './lib/touch-browsers';
import { noForeignFraming } from './lib/no-foreign-framing';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

// ─── One-shot data directory migration (.hap → .suveren) ────────────────────
// Run before anything that reads/writes the data dir.
(function migrateDataDir() {
  if (process.env.SUVEREN_DATA_DIR) return; // user explicitly set a path; skip
  const oldDir = join(homedir(), '.hap');
  const newDir = join(homedir(), '.suveren');
  if (!existsSync(newDir) && existsSync(oldDir)) {
    try {
      renameSync(oldDir, newDir);
      console.error(`[Control Plane] Migrated data directory: ${oldDir} → ${newDir}`);
    } catch (err) {
      console.error(`[Control Plane] FATAL: could not migrate data directory ${oldDir} → ${newDir}:`, err);
      process.exit(1);
    }
  }
})();
import express, { type Request, type Response, type NextFunction } from 'express';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { Vault } from './lib/vault';
import {
  groupOfMember, oauthApplies, effectiveCredentials, resolveGroupClient,
  groupCredentialName, credentialsToPush, missingScopes,
} from './lib/sign-in-group';
import { ShownSnapshotStore } from './lib/shown-snapshot';
import { detectInstallMethod as detectInstallMethodFrom } from './lib/install-method';
import { createAuthRouter, checkAsKeyBeforeLogin } from './routes/auth';
import { createVaultRouter } from './routes/vault';
import { createAIRouter } from './routes/ai';
import { createAIPromptsRouter } from './routes/ai-prompts';
import { requireAuth, requireAuthQueryOrHeader, closeStreamWhenSessionEnds, type PageSessionDeps } from './middleware/auth';
import { PageSessions } from './lib/page-session';
import { UnlockLimiter } from './lib/unlock-limiter';
import { ChangeConfirmations, type ChangeKind } from './lib/change-confirmation';
import { describeChange } from './lib/change-describe';
import { scrubProxyRequest } from './lib/proxy-headers';
import { OAuthStartTickets } from './lib/oauth-start-ticket';
import { RekeyRetrier } from './lib/rekey-retry';
import { mountDeviceKeyRoutes, deviceKeysHealth } from './routes/device-keys-mount';
import { signedProfileIdFor } from './lib/signed-profile';
import { asProxyRequestHandler } from './lib/as-proxy-request';
import { asProxyAllowed } from './lib/as-proxy-allowlist';
import type { UpdateBy } from '@hap/core/profile-choice';
import { AS_SILENT, readShippedList } from './lib/shipped-profiles';
import { legacyDecisionRefused, legacyDecisionNeedsBody } from './lib/legacy-decision-guard';
import { PlatformHelper, locateHelper } from './lib/platform-helper';
import { CheckKeyStore } from './lib/platform-checks';
import { DeviceChainStore } from './lib/device-chain-store';
import { createOAuthFlowRouter, type OAuthManifestEntry } from './routes/oauth-flow';
import { requireAllowedHost } from './middleware/host-guard';
import { refuseAmbiguousPath, isApiPath } from './middleware/request-path';
import { OAuthStateStore } from './lib/oauth-state';
import { mcpPublicPort } from './lib/mcp-public-port';
import { getToolFacts, getToolDisplay, mcpRekeyClient, pushGateContent, pushServiceCredentials, setInternalSecret, getManifests, getGateContent, getEnrichedAuthorizations, getSkippedCommitments, McpAnswerError, getMyPendingProposals, MCP_BASE, runCommittedProposals, setLiveStatus, resyncGates, setReadPolicy, configure as configureMcp, unconfigureSession, replaceIntegration, startPendingIntegrations, getProposalFacts, getHeldBack, getSignedMandate, getShippedProfiles, removeKeptMandate, recordReplacedMandate, listReplacedMandates, noteReplacedRevokeAttempt, clearReplacedMandate } from './lib/mcp-bridge';
import { createEstablish } from './lib/device-session-establish';
import { createSignInSweep } from './lib/device-signin-sweep';
import { createAsKeyCheck, asPinning } from './lib/device-as-trust';
import { AsVersionsCheck, compatNotServed, COMPAT_NOT_SERVED } from '@hap/core/as-versions';
import { SUPPORTED_VERSIONS } from '@hap/core';
import { refuseGrantsUntilAsVersionsConfirmed, judgeProxyChange, mandateRequestRefused } from './lib/as-versions-gate';
import { startReplacedRevokeRetry, type RetryDeps } from './lib/replaced-revoke-retry';
import { createReplacedMandatesRouter } from './routes/replaced-mandates';
import { backfillReadPolicyDefaults } from './lib/read-policy-defaults';
import { createMCPRouter } from './routes/mcp';
import { createAutostartRouter } from './routes/autostart';
import { notify, lockedNotification } from './lib/desktop-notify';
import { discardReason, signInFailedReason } from './lib/session-reasons';
import { trackLockedThisRun } from './lib/locked-this-run';
import { createEncryptIntentRouter } from './routes/encrypt-intent';
import { createEvidenceExportRouter } from './routes/evidence-export';
import { createProposalStatusRouter } from './routes/proposal-preview';
import { createEvidenceRouter } from './routes/evidence';
import { createReportRouter } from './routes/report';
import { createDecryptIntentRouter } from './routes/decrypt-intent';
import { createApprovedIntentsRouter } from './routes/approved-intents';
import { createDecryptProposalContentRouter } from './routes/decrypt-proposal-content';
import { createEncryptProposalNoteRouter } from './routes/encrypt-proposal-note';
import { createInternalContentCryptoRouter } from './routes/internal-content-crypto';
import { startUpdateChecker, getUpdateStatus, forceCheck, type InstallMethod } from './lib/update-checker';
import { createEventsHandler } from './routes/events';
import { createGatewaySettingsRouter } from './routes/gateway-settings';
import { createArchivedMandatesRouter } from './routes/archived-mandates';
import { createBlockedSeenRouter } from './routes/blocked-seen';
import { createTicketsSeenRouter } from './routes/tickets-seen';
import { createReportSeenRouter } from './routes/report-seen';
import { createInternalEventsRouter } from './routes/internal-events';
import { createMcpRestartHandover } from './lib/mcp-restart-handover';
import { createInternalMandateRouter } from './routes/internal-mandate';
import { createMandateRouter } from './routes/mandate';
import { createTeamJoinRouter } from './routes/team-join';
import { createTeamChangesRouter } from './routes/team-changes';
import { createTeamLeaveRouter } from './routes/team-leave';
import { TeamLeave } from './lib/team-leave';
import { completeWaitingGives, anyGiveWaiting, pageIsWaiting, type CeremonyDeps } from './lib/mandate-ceremony';
import { encryptIntentForRecipients } from './lib/intent-encryption';
import { LiveEventsClient, type LiveKind } from './lib/live-events-client';
import { fetchAs as fetchAsForMandate, AsTlsMismatchError as MandateTlsMismatch } from './lib/as-tls-pin';
import { proxiedFetch } from './lib/proxied-fetch';
import { startNotificationDispatcher } from './lib/notification-dispatcher';
import { eventBus } from './lib/event-bus';
import { createSessionLock, createAsKeyMismatchLock, createAsTlsMismatchLock, createManagedWrongTeamLock } from './lib/session-lock';
import { SessionExpiryScheduler } from './lib/session-expiry-scheduler';
import { activeTeamId, ManagedTeamScheduler } from './lib/managed-team';
import { asSessionEstablished, buildSessionHealth } from './lib/session-health';
import { loadDenials, selectDenials } from './lib/denials-reader';
import { AGENT_CONTEXT_MAX_BYTES, agentBriefPath, readAgentBrief } from './lib/agent-brief-store';
import { resolveAsUrl, resolvePinTls, validatePinTlsForUrl, AS_NOT_CONFIGURED_URL } from './lib/as-config';
import { refuseWithoutAuthorityServer } from './middleware/as-not-configured';
import { isSimulationMode } from './lib/simulation-mode';
import { readPolicy } from './lib/policy';
import { readPairing, clearPairing, fingerprintOf } from './lib/as-pairing';
import { applyPendingReset } from './lib/reset-data';
import { firstStartFragment, touchUnlockFragment, NOTIFY_OPENER_TTL_MS } from './lib/first-start-claim';
import { handoffUrl } from '../../../bundle/lib/handoff.mjs';
import { loadInternalSecret, internalSecret as internalSecretValue } from './lib/internal-secret';
import { watchSupervisor } from './lib/supervisor-watch';
import { InternalPeerUnproven, mountInternalAuth } from './lib/internal-auth';
import { inferPortHeld, listenForPortState, mcpPortHealth, mcpPortHeldBy } from './lib/mcp-port-state';
import { formatPinFingerprint, buildPinnedHttpsAgent, isPinCheckError, type AsFetchPinning } from './lib/as-tls-pin';
import { asAuthHeaders } from './lib/as-credential';
import { checkDataDir } from '../../../bundle/lib/data-format.mjs';
import { holdOtherLoopback, mainListenHost, otherLoopback } from './lib/loopback-listen';

// Same default every stateful module in this codebase uses (Vault, GateStore,
// …) — see as-config.ts's doc comment on why `resolveAsUrl` takes it
// explicitly rather than reading the env var itself.
const DATA_DIR = process.env.SUVEREN_DATA_DIR ?? join(homedir(), '.suveren');
// A data file saved by a newer gateway (or in a format this one does not know) stops the start, before anything opens or
// moves a file: nothing is read as empty, overwritten or set aside (V10, bundle/lib/data-format.mjs).
{
  const refused = checkDataDir(DATA_DIR);
  if (refused.length > 0) {
    for (const r of refused) console.error(`[Control Plane] Refusing to start: ${r.message}`);
    process.exit(1);
  }
}
// A reset the person confirmed waits as a marker; the supervisor applies it before anything starts. Started on its own (a test or dev stack), this does it, before any file is opened.
applyPendingReset(DATA_DIR);

// Resolution order: IT policy > env SUVEREN_AS_URL > saved <dataDir>/config.json
// > NOT SET (there is no default Authority Server). Throws (refusing to start)
// if an EXPLICITLY set source — including a bad policy value — is malformed;
// see as-config.ts and lib/policy.ts.
const AS_URL_SET = resolveAsUrl(DATA_DIR);
/** False: no Authority Server is set. The gateway starts, answers /health and its page, and refuses everything else. */
const AS_CONFIGURED = AS_URL_SET !== undefined;
// The routes below take a URL. Without a server they are never reached (refuseWithoutAuthorityServer, mounted first),
// and the stand-in never resolves (as-config.ts), so nothing can reach any server by mistake.
const SP_URL = AS_URL_SET ?? AS_NOT_CONFIGURED_URL;
// Refuses to start (throws) when pinTls is on for a non-https AS URL — not
// just a CLI-flag-time check, so a hand-edited config.json is caught too.
validatePinTlsForUrl(resolvePinTls(DATA_DIR), AS_URL_SET);
// B1 (gate G5): does the Authority Server speak a protocol version this gateway speaks? Checked at start, retried while it does
// not answer; until it answered with a version in common, nothing that hands out authority is let through (as-versions-gate.ts).
// The MCP server runs the same check for gated tool calls. No server set: no check (everything is refused anyway).
const asVersions = new AsVersionsCheck({
  fetchCompat: async () => {
    const { res } = await fetchAsForMandate(`${SP_URL}/api/as/compat`, { signal: AbortSignal.timeout(10_000) }, asPinning(SP_URL, DATA_DIR));
    if (res.status === 404) throw compatNotServed(404); // no endpoint: older than every version we speak (incompatible)
    if (!res.ok) throw new Error(`GET /api/as/compat answered ${res.status}`);
    return res.json();
  },
  ours: SUPPORTED_VERSIONS,
  onChange: (state, verdict) => {
    if (state === 'incompatible' && verdict && !verdict.compatible && verdict.answered === COMPAT_NOT_SERVED) console.error('[Control Plane] The Authority Server has no /api/as/compat (404): too old for this gateway. No change can be made until it is updated (asked again every 10 minutes).');
    else if (state === 'incompatible') console.error(`[Control Plane] The Authority Server speaks protocol [${verdict?.supported.join(', ') ?? ''}], none of [${SUPPORTED_VERSIONS.join(', ')}]: no change can be made until one side is updated (asked again every 10 minutes).`);
    else if (state === 'unreachable') console.error('[Control Plane] Authority Server versions not confirmed yet (no answer from /api/as/compat); retrying.');
  },
});
if (AS_CONFIGURED) asVersions.start();
// Keys IT policy has locked (see lib/policy.ts) — reported on /health and
// /as-pairing so the UI can show "set by your IT" instead of controls that
// would silently do nothing. readPolicy() is memoized, so this is cheap —
// it already ran above via resolveAsUrl/resolvePinTls.
const POLICY_LOCKED = [...readPolicy().locked];
const POLICY_LOCKED_INSTALL_METHOD = readPolicy().policy.installMethod;
// WS4 (work-plan "Added 2026-10-11 — an account is Personal OR in one
// team"): the team id this gateway is locked to, or undefined when IT has
// not set the `Team` policy — see lib/policy.ts / lib/managed-team.ts.
const POLICY_LOCKED_TEAM = readPolicy().policy.team;
const port = parseInt(process.env.SUVEREN_CP_PORT ?? '3402', 10);
const HAP_MODE = (process.env.HAP_MODE ?? 'personal') as 'personal' | 'team';

// UI dist path: in Docker it's /app/ui/dist, locally fall back to sibling
const UI_DIST = process.env.HAP_UI_DIST ?? join(import.meta.dirname ?? __dirname, '../../ui/dist');

// ─── Shared vault instance ───────────────────────────────────────────────

// Device keys (the unlock password and what follows) exist only where switched
// on, the same name the Authority Server uses. Off: none of the routes below
// are mounted and every path is the one the last release has.
const deviceKeys = process.env.SUVEREN_DEVICE_KEYS === 'on';
const vault = new Vault(DATA_DIR, { deviceKeys });

// ─── Unlock password: page session, attempt limit, change confirmations ──
// All in memory: a restart ends every page session. None of it is consulted
// on a gateway whose vault has no password (middleware/auth.ts).
const bindHost = process.env.SUVEREN_BIND_HOST?.trim() || '127.0.0.1';
const pageSessionDeps: PageSessionDeps = {
  sessions: new PageSessions(),
  listensOnLoopbackOnly: bindHost === '127.0.0.1' || bindHost === 'localhost' || bindHost === '::1',
  // Browsers that signed in with the password; only they may ask for a touch (lib/touch-browsers.ts, finding 1b).
  touchBrowsers: new TouchBrowsers(DATA_DIR),
};
vault.onLocked(() => pageSessionDeps.sessions.endAll());
// Was the vault locked while this process ran (Logout, an ended session, ...)? The unlock page then says "the gateway is
// locked", not "the computer restarted" (approved copy B3). A gateway that just started has never been locked by anyone.
const lockedThisRun = trackLockedThisRun(vault);
const unlockLimiter = new UnlockLimiter();
// Step 5a (native helper: unlock by Touch ID, this computer's check key): only where the switch is on.
const checkKeyStore = deviceKeys ? new CheckKeyStore(vault, new DeviceChainStore(vault)) : null;
const platformHelper = deviceKeys
  ? new PlatformHelper({ locate: () => locateHelper({ here: import.meta.dirname ?? __dirname }) })
  : null;
const loginChangeConfirmations = new ChangeConfirmations({
  // Only a Touch ID check key replaces the password here; on a computer with the password check key the password IS the check.
  ...(checkKeyStore ? { checkRequired: () => checkKeyStore.hasTouch() } : {}),
  // What the person's phone is shown of a change (plan 20.4): the connector's name and the fields it changes, no secret value.
  // Only a gateway with the switch on can send it to a phone; the description is built from the manifests read last.
  ...(deviceKeys ? { describe: (kind: ChangeKind, name: string, change: unknown) => describeChange(kind, name, change, manifestCache, (n) => vault.getCredential(n)) } : {}),
});

// AU10 §8.4 — "what you saw" snapshots, encrypted at rest with the same
// vault key as the credential store (shown-snapshot.ts).
const shownSnapshotStore = new ShownSnapshotStore(DATA_DIR);

// ─── Re-pair when the Authority Server URL changes ──────────────────────
//
// Boot-time only — the vault always boots locked, so there is no live
// session to end here; this just makes sure nothing cached from a
// since-abandoned AS survives to be trusted after the human signs back in.
// Clearing the pairing record is idempotent, so it's safe if the MCP server
// (started separately, sharing the same data dir) gets there first.
//
// What is KEPT, deliberately: vault credentials (service credentials aren't
// tied to the AS) and the local receipt archive (each entry already stores
// its own asUrl — see receipt-archive.ts).
(function repairIfAsUrlChanged() {
  // No server set: nothing to compare with, and a pairing is never cleared for that (bundle/server.js saved the
  // server an existing gateway already used before this ran; lib/as-url-migration.mjs).
  if (!AS_CONFIGURED) return;
  const pairing = readPairing(DATA_DIR);
  if (pairing && pairing.asUrl !== SP_URL) {
    console.error(
      `[Control Plane] Authority Server changed (${pairing.asUrl} → ${SP_URL}) — ` +
        'clearing the old pairing. Sign in again to re-pair.',
    );
    clearPairing(DATA_DIR);
    vault.markBootLockedAsUrlChanged();
  }
})();

// ─── CP↔MCP shared secret (generated once per process start) ────────────

loadInternalSecret(); // from the supervisor's pipe (bundle/server.js); an explicit env value still counts where an operator sets one
watchSupervisor('[Control Plane]'); // stop when bundle/server.js is gone (lib/supervisor-watch.ts)
listenForPortState(); // the supervisor says when another program holds the MCP port (lib/mcp-port-state.ts)
const internalSecret = internalSecretValue() || randomBytes(32).toString('hex');
setInternalSecret(internalSecret);

const app = express();
// Before every route and the /api proxy: no other site may frame this page.
app.use(noForeignFraming);
// Before every route and the /api proxy: one path, read one way. A path two
// parsers could read differently (`/api\as\pubkey`, `//api/x`) is refused
// here, so the API-key guard and the proxy can never disagree about it
// (middleware/request-path.ts).
app.use(refuseAmbiguousPath);
// Before every route: DNS-rebinding guard — the Host header must name this
// machine (middleware/host-guard.ts). A page on another domain that resolves
// to 127.0.0.1 is refused on /auth, /internal, /api, /mcp and the UI alike.
app.use(requireAllowedHost);
// Every /internal call between the two halves is signed, its body sealed and its answer signed under the shared secret;
// a program that took the other half's port learns nothing it can use (lib/internal-auth.ts, re-check R1 F1). Before
// the refusals below, so that a refusal reaches the MCP server signed (its code intact), not as "another program".
mountInternalAuth(app, () => internalSecret, 'cp');
// No Authority Server set: only /health and the page answer; everything else is refused with `as_not_configured`.
if (!AS_CONFIGURED) app.use(refuseWithoutAuthorityServer(UI_DIST));
// B1: before every route — giving, approving, team list changes and device pairing wait for a confirmed common version.
app.use(refuseGrantsUntilAsVersionsConfirmed({ check: asVersions }));

// Only parse JSON on routes we handle directly — NOT on /api/* which is proxied.
// express.json() consumes the request body stream, which prevents
// http-proxy-middleware from forwarding POST/PUT bodies to the SP.
const jsonParser = express.json();


// ─── Rate limiting for login ─────────────────────────────────────────────

const loginAttempts = new Map<string, { count: number; resetAt: number }>();
const LOGIN_WINDOW_MS = 60_000; // 1 minute
const LOGIN_MAX_ATTEMPTS = 10;

function loginRateLimit(req: Request, res: Response, next: NextFunction): void {
  const raw = req.ip ?? req.socket.remoteAddress ?? 'unknown';
  // Both loopback addresses are this computer: one budget, not one per address (the gateway holds [::1] too, A7-1).
  const ip = raw === '::1' || raw === '::ffff:127.0.0.1' ? '127.0.0.1' : raw;
  const now = Date.now();
  const entry = loginAttempts.get(ip);

  if (entry && now < entry.resetAt) {
    if (entry.count >= LOGIN_MAX_ATTEMPTS) {
      res.status(429).json({ error: 'Too many login attempts. Try again later.' });
      return;
    }
    entry.count++;
  } else {
    loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  }
  next();
}

// ─── Session-end handling: the gateway locks itself, visibly, exactly like
// logout — when the AS session ends (30-day expiry, or revoked earlier on
// suspension/deletion/key change), not just when nobody ever logged in.
// See lib/session-lock.ts and lib/session-expiry-scheduler.ts. ────────────

// The background work after a sign-in (credentials, connectors, gate re-sync): a device sign-in, and an MCP server that
// restarted on its own (row 34, below).
const signInSweep = createSignInSweep(vault, { getManifests, replaceIntegration, pushServiceCredentials, startPendingIntegrations, resyncGates });

// A device session's end (a bearer token) is answered by a new sign-in, never a lock: bound after the device routes exist.
let deviceSessionEnded: () => void = () => {};
let signsInByDeviceKey: () => boolean = () => false;
const lockExpiredSession = createSessionLock({ vault, port, onDeviceSessionEnded: () => deviceSessionEnded(), signsInByDeviceKey: () => signsInByDeviceKey() });
const lockAsKeyMismatch = createAsKeyMismatchLock({ vault, port });
const lockAsTlsMismatch = createAsTlsMismatchLock({ vault, port });
// After every sign-in (and its hourly renewal) the team's signed member list is read and remembered, not only when a mandate needs it: when
// the computer that signed it is removed later, a computer that remembers the list signs it again on its own; one that never read it needs
// the list code of a member. Answers from what it knows when that is younger than 5 minutes; a failure changes nothing, the next question reads it.
const rememberTeamList = (): void => { setTimeout(() => { if (deviceGrants?.active()) void deviceGrants.teamTrustStatus().catch(() => {}); }, 0); };
const lockManagedWrongTeam = createManagedWrongTeamLock({ vault, port });
const sessionExpiryScheduler = new SessionExpiryScheduler(
  () => vault.getSessionExpiresAt(),
  lockExpiredSession,
);

// ─── Auth routes (/auth/*) ──────────────────────────────────────────────

const { loginChangeGate, decisions: deviceDecisions, deviceChainState, signin: deviceSignin, grants: deviceGrants, teamJoin: deviceTeamJoin, teamChanges: deviceTeamChanges, readers: deviceReaders, rewrap: deviceRewrap } = mountDeviceKeyRoutes(app, {
  enabled: deviceKeys,
  vault,
  pageSession: pageSessionDeps,
  limiter: unlockLimiter,
  confirmations: loginChangeConfirmations,
  // A computer has a Touch ID check key once the native helper made one (step 5a); then the password is no confirmation.
  // The password check key (computers without Touch ID) does not count: its check is the password (owner decision 2026-11-30).
  hasCheckKey: checkKeyStore ? () => checkKeyStore.hasTouch() : () => false,
  platform: platformHelper && checkKeyStore ? { host: platformHelper, checkStore: checkKeyStore } : undefined,
  mcp: mcpRekeyClient,
  internalSecret: () => internalSecret,
  jsonParser,
  // Device-key set-up and sign-in (step 6): the same Authority Server, pin and key check the login uses.
  device: deviceKeys ? {
    asUrl: SP_URL,
    pinning: () => asPinning(SP_URL, DATA_DIR),
    checkAs: createAsKeyCheck(SP_URL, DATA_DIR, checkAsKeyBeforeLogin),
    establish: createEstablish({
      vault,
      mcpRekey: mcpRekeyClient,
      configure: configureMcp,
      onSessionEstablished: () => { sessionExpiryScheduler.reschedule(); rememberTeamList(); },
      // IT policy `Team`: the account's team is checked when the session is established (Connect, unlock), not only every 5 minutes.
      ...(POLICY_LOCKED_TEAM ? { managedTeam: { teamId: POLICY_LOCKED_TEAM, activeTeam: (credential: string) => activeTeamId(SP_URL, credential, asPinning(SP_URL, DATA_DIR)), lock: lockManagedWrongTeam } } : {}),
      sweep: signInSweep,
    }),
    onTlsMismatch: lockAsTlsMismatch,
    // While the vault stays open the gateway signs in again by itself: the AI is told it is reconnecting, never to unlock.
    // A discard after a lock (a sign-in that finished while locking) keeps the lock's own reason: Logout = `locked`.
    discard: () => { vault.clearSpCookie(); return unconfigureSession(discardReason(vault)); },
    reconnecting: () => unconfigureSession('reconnecting'),
    // A sign-in that failed with no session held: `reconnecting` while it can still work by itself (the Authority Server
    // unreachable, a 5xx, rate limited), `device-refused` when it will not (refused, chain invalid, device removed, ...),
    // `device-alarm` when this gateway refused the Authority Server's chain (rolled back, forked).
    onSignInFailed: (r) => {
      void unconfigureSession(signInFailedReason(r)).catch(err => console.error('[Control Plane] Failed to tell the MCP server why the sign-in failed:', err));
    },
    // A request for a new root DID is open (plan 10): tell the person once, the page shows the banner.
    notifyIdentityReset: (title, message) => notify(title, message, process.platform, `http://localhost:${port}`),
    // A decision on the gateway page is signed with this computer's device key (step 12). After the Authority
    // Server accepted it the same events and the same executor nudge follow as for a decision through the /api proxy below.
    decision: {
      facts: getProposalFacts,
      // The area the touch prompt names is the signed mandate's profile (null: this gateway does not hold the mandate).
      signedProfileId: (authorizationId) => signedProfileIdFor(authorizationId, { held: getEnrichedAuthorizations, signed: getSignedMandate }),
      onDecided: (route) => {
        if (route === 'resolve') { eventBus.emit('proposal-resolved'); void runCommittedProposals().catch(() => {}); }
        else if (route === 'approve') { eventBus.emit('proposal-approved'); void runCommittedProposals().catch(() => {}); }
        else if (route === 'reject') eventBus.emit('proposal-rejected');
      },
    },
  } : undefined,
});
if (deviceSignin) {
  deviceSessionEnded = () => deviceSignin.sessionLost();
  // `unreadable` counts too: a chain is stored here. The sign-in then says so; it never runs without one.
  signsInByDeviceKey = () => deviceChainState !== undefined && deviceChainState() !== 'none';
}
// An unfinished move to a fresh vault key is retried in the background, with backoff.
if (deviceKeys) new RekeyRetrier(vault, mcpRekeyClient, Date.now, async () => {
  // The sign-in that ran during the unfinished move gave the MCP server no session: give it now.
  const cookie = vault.getSpCookie();
  if (cookie && vault.isUnlocked()) await configureMcp(cookie, vault.getVaultKeyHex());
}, () => unconfigureSession(discardReason(vault))).start();
app.use('/auth', jsonParser, createAuthRouter(
  vault,
  requireAuth(vault, pageSessionDeps),
  loginRateLimit,
  () => sessionExpiryScheduler.reschedule(),
  { asUrl: SP_URL, dataDir: DATA_DIR },
  lockAsTlsMismatch,
  POLICY_LOCKED_TEAM,
  pageSessionDeps,
  deviceChainState,
));

// ─── WS4: periodic check for a managed gateway's signed-in account
// leaving/being removed from its locked team ─────────────────────────────
//
// The Authority Server has no channel to PUSH this to the gateway (the
// leave/removal happens in a browser, on a DIFFERENT device in general), so
// this polls — same reasoning as SessionExpiryScheduler's coarse timer.
// Fails OPEN on a check it could not perform (network blip): a managed
// gateway must not lock a working session over a transient outage, unlike
// the strict (fail-closed) version of this same check at sign-in time
// (routes/auth.ts) where nothing has been granted yet.
const managedTeamScheduler = POLICY_LOCKED_TEAM
  ? new ManagedTeamScheduler(async () => {
      if (!vault.isUnlocked()) return;
      const cookie = vault.getSpCookie();
      if (!cookie) return;
      try {
        const pin = readPairing(DATA_DIR);
        const team = await activeTeamId(SP_URL, cookie, {
          enforce: resolvePinTls(DATA_DIR),
          pinnedSpkiHex: pin && pin.asUrl === SP_URL ? pin.tlsSpkiPinHex : undefined,
        });
        if (team !== POLICY_LOCKED_TEAM) lockManagedWrongTeam(POLICY_LOCKED_TEAM);
      } catch (err) {
        console.error('[Control Plane] Managed-team check failed (will retry):', err);
      }
    })
  : null;
managedTeamScheduler?.start();

// ─── Origin helper (respects proxy headers) ─────────────────────────────

/** Resolve the public-facing origin, accounting for Vite dev proxy / reverse proxies. */
function resolveOrigin(req: Request): string {
  const fwdHost = req.get('x-forwarded-host');
  if (fwdHost) return `${req.protocol}://${fwdHost}`;
  // In dev, Vite's changeOrigin rewrites Host to the control-plane port.
  // Fall back to Referer which preserves the real browser origin.
  const referer = req.get('referer');
  if (referer) {
    try { return new URL(referer).origin; } catch { /* ignore */ }
  }
  return `${req.protocol}://${req.get('host')}`;
}

// ─── OAuth state: one random, single-use, short-lived value per sign-in,
// bound to the connector and to the redirect URI that start sent (which the
// token exchange must repeat exactly). See lib/oauth-state.ts. ────────────

const oauthStates = new OAuthStateStore();

// ─── Generic OAuth flow (driven by integration manifests) ───────────────

// Cache manifests in memory (refreshed on first OAuth request)
let manifestCache: OAuthManifestEntry[] | null = null;

/** Resolve a dot-path (e.g. "name.givenName") from a JSON object. */
function resolvePath(obj: unknown, path: string): string | undefined {
  const v = path.split('.').reduce<unknown>((acc, key) => {
    return acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[key] : undefined;
  }, obj);
  return v == null ? undefined : String(v);
}

async function loadManifestCache() {
  if (!manifestCache) {
    try {
      const data = await getManifests() as { manifests: typeof manifestCache };
      manifestCache = data.manifests;
    } catch {
      return null;
    }
  }
  return manifestCache;
}

async function getOAuthManifest(integrationId: string) {
  const list = await loadManifestCache();
  return list?.find(m => m.id === integrationId && m.oauth) ?? null;
}

/** A connector's credentials as it runs on them: own entry + its sign-in group's, if any. */
function memberCredentials(list: unknown, integrationId: string): Record<string, string> | null {
  const own = vault.getCredential(integrationId);
  const g = groupOfMember(list, integrationId);
  if (!g) return own;
  const m = g.members.find(x => x.id === integrationId)!;
  return effectiveCredentials(own, vault.getCredential(groupCredentialName(g.id)), m.oauth);
}

/** Push everything that follows from vault entry `name` to the MCP server. */
async function pushEffective(name: string, list: unknown) {
  for (const [id, creds] of credentialsToPush(name, list, n => vault.getCredential(n))) {
    try {
      await pushServiceCredentials(id, creds);
      console.log(`[Control Plane] ${id} credentials pushed to MCP`);
    } catch (err) {
      console.error(`[Control Plane] Failed to push ${id} credentials to MCP:`, err);
    }
  }
}

// Backward compatibility: redirect old Gmail OAuth URLs to new generic handler
app.get('/auth/gmail/start', (_req: Request, res: Response) => {
  res.redirect('/auth/oauth/mail/start');
});
app.get('/auth/gmail/callback', (req: Request, res: Response) => {
  const qs = new URLSearchParams(req.query as Record<string, string>).toString();
  res.redirect(`/auth/oauth/mail/callback${qs ? '?' + qs : ''}`);
});

// ─── Protected routes — require X-API-Key ────────────────────────────────

const authGuard = requireAuth(vault, pageSessionDeps);

// OAuth sign-in: start, callback, sign-out (routes/oauth-flow.ts). On a vault
// with an unlock password /start needs the page session and replacing or
// removing a stored sign-in needs a confirmation; otherwise as before.
app.use(createOAuthFlowRouter({
  vault,
  oauthStates,
  getOAuthManifest,
  manifestCache: () => manifestCache,
  resolveOrigin,
  pushEffective,
  authGuard,
  gate: loginChangeGate,
  pageSession: pageSessionDeps,
  tickets: new OAuthStartTickets(),
}));

/**
 * Auth-health probe — the truthful "can this integration actually authenticate"
 * signal for the Integrations UI. For refresh-token integrations (Google
 * calendar/gmail) it attempts a real `refresh_token` grant against the
 * provider; an `invalid_grant`/error means the saved token is dead → the UI
 * shows Auth FAILED with a Reconnect action. The probe does not persist the new
 * access token, so it doesn't mutate stored credentials (Google doesn't rotate
 * the refresh token by default). Access-token-only integrations (LinkedIn)
 * can't be refresh-probed, so they report `unverified`.
 *
 * Returns: { status: 'ok'|'failed'|'not_connected'|'not_configured'|'unverified', error?, account? }
 */
app.get('/auth/oauth/:integrationId/health', authGuard, async (req: Request, res: Response) => {
  const integrationId = String(req.params.integrationId);
  const manifest = await getOAuthManifest(integrationId);
  if (!manifest?.oauth) { res.json({ status: 'not_configured' }); return; }
  // Sign-in scoped to a data-source option that is not the saved one: nothing to probe.
  if (!oauthApplies(manifest, vault.getCredential(integrationId))) { res.json({ status: 'not_configured' }); return; }
  const oauth = manifest.oauth;
  const creds = memberCredentials(manifestCache, integrationId);
  const clientIdKey = oauth.credentialKeys.clientId ?? 'clientId';
  const clientSecretKey = oauth.credentialKeys.clientSecret ?? 'clientSecret';
  const account = creds?._oauthAccount;
  if (!creds?.[clientIdKey] || !creds?.[clientSecretKey]) { res.json({ status: 'not_configured', account }); return; }
  const token = creds[oauth.tokenStorage];
  if (!token) { res.json({ status: 'not_connected', account }); return; }

  // Access-token storage (e.g. LinkedIn) has no refresh grant to probe. If the
  // manifest declares a liveness endpoint, hit it with the stored token and
  // read ONLY the authentication signal:
  //   200 → token works; capture the display identity.
  //   401 → unauthenticated → token expired/revoked → genuinely failed.
  //   403 → authenticated but forbidden. The token is ALIVE; it just lacks
  //         scope for THIS endpoint (LinkedIn's w_member_social can't read
  //         /v2/me). Never "failed" — that would block a user who just
  //         reconnected a perfectly valid token. Report unverified.
  //   other / network → unverified (don't cry wolf on a non-token fault).
  if (!/refresh/i.test(oauth.tokenStorage)) {
    const hc = oauth.healthCheck;
    if (!hc?.url) { res.json({ status: 'unverified', account }); return; }
    try {
      const r = await proxiedFetch(hc.url, { headers: { Authorization: `Bearer ${token}` } });
      if (r.ok) {
        const data = await r.json().catch(() => ({})) as Record<string, unknown>;
        const probed = (hc.accountFields ?? [])
          .map(f => resolvePath(data, f))
          .filter((v): v is string => !!v)
          .join(' ')
          .trim();
        res.json({ status: 'ok', account: probed || account });
        return;
      }
      if (r.status === 401) {
        res.json({ status: 'failed', account, error: 'token expired or revoked (HTTP 401)' });
        return;
      }
      res.json({ status: 'unverified', account });
    } catch (err) {
      res.json({ status: 'unverified', account, error: err instanceof Error ? err.message : 'probe failed' });
    }
    return;
  }

  try {
    const r = await proxiedFetch(oauth.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: token,
        client_id: creds[clientIdKey],
        client_secret: creds[clientSecretKey],
      }),
    });
    const body = await r.json().catch(() => ({})) as { access_token?: string; error?: string; error_description?: string };
    if (r.ok && body.access_token) {
      // The token works, but does it cover everything this connector needs?
      // (A shared sign-in may have been granted fewer scopes than requested,
      // or the manifest may have gained one since.) Only judged where the
      // granted scopes were recorded - a legacy per-connector token has none.
      const missing = missingScopes(creds._oauthScopes, oauth.scopes);
      if (missing.length > 0) { res.json({ status: 'reconnect_needed', account, missingScopes: missing }); return; }
      res.json({ status: 'ok', account });
      return;
    }
    res.json({ status: 'failed', account, error: body.error_description || body.error || `HTTP ${r.status}` });
  } catch (err) {
    res.json({ status: 'failed', account, error: err instanceof Error ? err.message : 'probe failed' });
  }
});

// SSE event stream — auth-guarded, long-lived connection
// /events is reached by EventSource which can't send custom headers — use the
// query-string variant of the auth middleware so the API key can ride in ?key=.
// The host guard runs FIRST: a DNS-rebinding attempt should be refused before
// the API key in ?key= is even looked at.
// Host guard: app-wide, at the top (requireAllowedHost).
app.get('/events', requireAuthQueryOrHeader(vault, pageSessionDeps), closeStreamWhenSessionEnds(vault, pageSessionDeps), createEventsHandler());

// Sibling-process events (MCP server → control plane). Authenticated by the
// shared internal secret, NOT by a user session: the MCP server has none.
// Carries an event type and nothing else.
// Row 34: the MCP server restarted on its own while this process stayed open; it gets the session and the vault key again.
const handOverToRestartedMcp = createMcpRestartHandover({ vault, configure: configureMcp, sweep: signInSweep, undo: () => unconfigureSession(discardReason(vault)) });
app.use('/internal', jsonParser, createInternalEventsRouter(() => internalSecret, lockExpiredSession, lockAsKeyMismatch, lockAsTlsMismatch,
  () => { void handOverToRestartedMcp().catch(err => console.error('[Control Plane] Handing over to the restarted MCP server failed:', err instanceof Error ? err.message : err)); }));

// The gateway creating a mandate for the signed-in person after a person
// approved the AI's proposal (simulation setup S8) — the sign page's steps, run
// here with this process's AS session. See routes/internal-mandate.ts.
const mandateCeremonyDeps = (): Omit<CeremonyDeps, 'newAuthorizationId'> => ({
  user: vault.getSessionUser(),
  as: async (method, path, body) => {
    // B1: the one place a mandate is requested at the Authority Server, also for the callers no route gate sees (a give finished
    // from the phone in the background, or by the give page's GET). Thrown like a server that does not answer: a give waiting on the
    // phone stays waiting (RetryLater) and is requested once the versions are confirmed.
    if (mandateRequestRefused(method, path, asVersions.state)) throw new Error(`as_versions_${asVersions.state}: no mandate is requested until the Authority Server's protocol versions are confirmed`);
    const cookie = vault.getSpCookie();
    if (!cookie) return { status: 401, body: { error: 'not signed in' } };
    const pin = readPairing(DATA_DIR);
    try {
      const { res } = await fetchAsForMandate(
        `${SP_URL}${path}`,
        {
          method,
          headers: { ...asAuthHeaders(cookie), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(15_000),
        },
        { enforce: resolvePinTls(DATA_DIR), pinnedSpkiHex: pin && pin.asUrl === SP_URL ? pin.tlsSpkiPinHex : undefined },
      );
      if (res.status === 401 && vault.isUnlocked()) lockExpiredSession();
      return { status: res.status, body: await res.json().catch(() => ({})) };
    } catch (err) {
      if (err instanceof MandateTlsMismatch) lockAsTlsMismatch();
      throw err;
    }
  },
  shippedProfiles: () => getShippedProfiles(),
  updateBy: updateBy(),
  encrypt: encryptIntentForRecipients,
  deliverGateContent: (args) => pushGateContent(args),
  resyncGates: () => resyncGates(),
  signedMandate: async (authorizationId) => { const r = await getSignedMandate(authorizationId); return 'old' in r ? r.old : null; },
  // A gateway with a device chain grants the mandate on this computer first (step 13); undefined with the switch off.
  ...(deviceGrants ? { grants: deviceGrants } : {}),
  replaced: { record: recordReplacedMandate, noteAttempt: noteReplacedRevokeAttempt, clear: clearReplacedMandate },
});
app.use('/internal', jsonParser, createInternalMandateRouter(() => internalSecret, mandateCeremonyDeps, () => ({ pinnedKeyHex: () => readPairing(DATA_DIR)?.publicKeyHex ?? null, dataDir: DATA_DIR, toolFacts: getToolFacts })));

// A replaced mandate whose revoke at the AS failed stays recorded on the MCP
// server (not honoured here) and is retried until the AS confirms it.
const replacedRetryDeps = (): RetryDeps => ({
  as: (method, path, body) => mandateCeremonyDeps().as(method, path, body),
  signedIn: () => vault.isUnlocked() && !!vault.getSpCookie(),
  list: listReplacedMandates,
  noteAttempt: noteReplacedRevokeAttempt,
  clear: clearReplacedMandate,
  resyncGates: () => resyncGates(),
});
startReplacedRevokeRetry(replacedRetryDeps());

// Gives waiting on the person's phone (DEC-86/DEC-90) are finished here too, not only by the give page that polls: the person may
// have left that page before the phone gave it. Every 5 seconds, only while signed in with a device chain; one check per give at a time.
// While a give waits on the phone it is checked every second (the card on the page and the phone's own wait see it at once);
// with nothing waiting, every 5 seconds as before. (Dev lane 2026-11-23: the card stayed ~10 s after the phone gave it.)
const PHONE_GIVE_COMPLETE_MS = 5_000;
const PHONE_GIVE_WAITING_MS = 1_000;
let lastGiveCheck = 0;
let giveCheckRunning = false;
setInterval(() => {
  if (giveCheckRunning || !vault.isUnlocked() || !vault.getSpCookie()) return;
  const d: CeremonyDeps = { ...mandateCeremonyDeps(), newAuthorizationId: () => `authz_${randomUUID()}` };
  if (!d.grants?.active()) return;
  if (!anyGiveWaiting(d) && Date.now() - lastGiveCheck < PHONE_GIVE_COMPLETE_MS) return;
  lastGiveCheck = Date.now();
  giveCheckRunning = true;
  void completeWaitingGives(d,
    (r) => {
      const inForceAt = Date.now();
      console.log(`[Control Plane] a give from the phone is in force (${r.authorizationId})${r.proposalId ? ` for request ${r.proposalId}` : ''}`);
      eventBus.emit('attestation-changed');
      void resyncGates().catch(() => {});
      // The AI's request this give carried out is closed here as `replaced`, at once, signed with this computer's key — as the
      // page does after a give from its card. The list, the card and the badge then move on the same moment (the phone would
      // close it too, a few seconds later, once it sees the receipt; it finds it closed and leaves it).
      // (Not while a page on this computer waits for this give: it shows "Signed" first and closes the request itself.)
      if (r.proposalId && !pageIsWaiting(r.mandateId)) void closeGivenProposal(r.proposalId, inForceAt).catch((err) => console.warn(`[Control Plane] the request ${r.proposalId} given on the phone could not be closed here: ${err instanceof Error ? err.message : String(err)}`));
    },
    r => console.warn(`[Control Plane] a give waiting on the phone ended: ${r.message}`),
  ).catch(() => {}).finally(() => { giveCheckRunning = false; });
}, PHONE_GIVE_WAITING_MS).unref?.();

/** Close an AI proposal a give carried out (outcome `replaced`), by this computer's device decision; then tell the page. */
async function closeGivenProposal(proposalId: string, since: number): Promise<void> {
  if (!deviceDecisions) { console.warn(`[Control Plane] request ${proposalId} given on the phone: not closed here (no device decisions)`); return; }
  const userId = vault.getSessionUser()?.id ?? '';
  const d: CeremonyDeps = { ...mandateCeremonyDeps(), newAuthorizationId: () => '' };
  const got = await d.as('GET', `/api/proposals/${encodeURIComponent(proposalId)}`);
  const p = (got.body?.proposal ?? got.body) as { status?: string; pendingDomains?: string[]; pendingApprovers?: string[] } | undefined;
  if (got.status !== 200 || !p || p.status !== 'pending') { console.log(`[Control Plane] request ${proposalId} given on the phone: already ${p?.status ?? `unreadable (${got.status})`}`); return; }
  const approver = (p.pendingApprovers ?? []).includes(userId);
  const domains = p.pendingDomains ?? [];
  const domain = domains.includes(userId) ? userId : domains.includes('owner') ? 'owner' : null;
  if (!approver && !domain) { console.warn(`[Control Plane] request ${proposalId} given on the phone: not this person's to close here`); return; }
  const r = approver
    ? await deviceDecisions.decide(proposalId, 'reject', { outcome: 'replaced' })
    : await deviceDecisions.decide(proposalId, 'resolve', { action: 'reject', domain, outcome: 'replaced' });
  if (r.status >= 200 && r.status < 300) {
    eventBus.emit('proposal-resolved');
    console.log(`[Control Plane] request ${proposalId} closed as replaced ${Date.now() - since} ms after its give was in force`);
  } else throw new Error(`the Authority Server answered ${r.status}`);
}

// ─── Live events (0.46.1, DEC-107) ───────────────────────────────────────────
// One outbound stream to the Authority Server (GET /api/events) instead of the page and the MCP server asking every
// few seconds. The AS names what changed (a kind and an id); this process then re-reads it the ordinary way and tells
// its page (SSE `as-changed`) and the MCP server (the committed/outcome nudge). While the stream is up the page and the
// MCP server keep only a 5-minute backup poll; an AS that does not offer it (404) leaves everything as before.
const LIVE_STREAM_BOUND_MS = 15 * 60_000; // longer than any server's maxStreamS; the server ends a stream well before
const liveEvents = new LiveEventsClient({
  ready: () => vault.isUnlocked() && !!vault.getSpCookie(),
  open: async (signal, since) => {
    const cookie = vault.getSpCookie();
    if (!cookie) throw new Error('not signed in');
    const pin = readPairing(DATA_DIR);
    try {
      const { res } = await fetchAsForMandate(
        `${SP_URL}/api/events${since !== undefined ? `?since=${since}` : ''}`,
        { method: 'GET', headers: { ...asAuthHeaders(cookie), Accept: 'text/event-stream' }, signal },
        { enforce: resolvePinTls(DATA_DIR), pinnedSpkiHex: pin && pin.asUrl === SP_URL ? pin.tlsSpkiPinHex : undefined, boundMs: LIVE_STREAM_BOUND_MS },
      );
      if (res.status === 401 && vault.isUnlocked()) lockExpiredSession();
      return res;
    } catch (err) {
      if (err instanceof MandateTlsMismatch) lockAsTlsMismatch();
      throw err;
    }
  },
  onChange: (kind: LiveKind) => {
    if (!vault.isUnlocked()) return;
    eventBus.emit('as-changed', { kind });
    if (kind === 'proposal' || kind === 'resync') {
      // The MCP server reads committed and decided proposals now (its own poll is a backup while the stream is up).
      void runCommittedProposals().catch(() => {});
      lastGiveCheck = 0;
    }
    if (kind === 'mandates' || kind === 'resync') {
      lastGiveCheck = 0; // a give from the phone may be in force: the background completion looks at once
      eventBus.emit('attestation-changed');
      void resyncGates().catch(() => {});
    }
    if (kind === 'team' || kind === 'resync') eventBus.emit('team-membership-changed');
  },
  onStatus: (up) => {
    console.log(`[Control Plane] live events: ${up ? 'connected — polling drops to a 5-minute backup' : 'not connected — polling as before'}`);
    eventBus.emit('live-events', { up });
    void setLiveStatus(up).catch(() => {});
  },
  log: (line) => console.log(line),
});
liveEvents.start();
// The MCP server forgets the status when it restarts (it then polls every 5 s, the safe default): repeat it.
setInterval(() => { if (liveEvents.isUp) void setLiveStatus(true).catch(() => {}); }, 60_000).unref?.();

// PE1 — the MCP server sealing/opening proposal content (toolArgs, change-
// needed notes) for recipients it does not itself have key material for.
// See routes/internal-content-crypto.ts.
app.use('/internal', jsonParser, createInternalContentCryptoRouter(() => internalSecret, vault, SP_URL, DATA_DIR,
  // Step 8: with a device chain, proposals are encrypted to every device and re-wrapped for a later one; undefined with the switch off.
  deviceReaders && deviceRewrap ? { readers: deviceReaders, rewrap: deviceRewrap, store: new DeviceChainStore(vault) } : undefined));

// Vault routes
app.use('/vault', jsonParser, authGuard, createVaultRouter(vault, loginChangeGate));

// AI routes
app.use('/ai', jsonParser, authGuard, createAIRouter(vault));

// AI prompt overrides (Settings → Advanced)
app.use('/ai-prompts', jsonParser, authGuard, createAIPromptsRouter());

// MCP integration management routes
app.use('/mcp', jsonParser, authGuard, createMCPRouter({ version: () => RUNNING_VERSION }));

// "Keep the gateway running" — the CLI's `service` command as an HTTP
// surface, so the UI can offer it as a switch instead of a terminal command.
app.use('/autostart', jsonParser, authGuard, createAutostartRouter());

// E2EE intent encryption (P5.5)
// Local display preferences (desktop notifications). Never holds secrets.
// The web page signs mandates through the same steps as the AI path (lib/mandate-ceremony.ts).
app.use('/api/mandate', jsonParser, authGuard, createMandateRouter(mandateCeremonyDeps, { heldBack: getHeldBack, signedMandate: getSignedMandate }, { remove: removeKeptMandate }));
// The join screens (DEC-73 step 4): a gateway with a device chain only; without one the path stays the proxy's, unchanged.
if (deviceTeamJoin) app.use('/api/team-join', jsonParser, authGuard, createTeamJoinRouter(deviceTeamJoin));
if (deviceTeamChanges) app.use('/api/team-changes', jsonParser, authGuard, createTeamChangesRouter(deviceTeamChanges));
// A member leaves with their own signed leave (team approval S2).
if (deviceTeamJoin) app.use('/api/team-leave', jsonParser, authGuard, createTeamLeaveRouter(new TeamLeave(deviceTeamJoin)));
app.use('/api/replaced-mandates', jsonParser, authGuard, createReplacedMandatesRouter(listReplacedMandates));
app.use('/api/gateway-settings', jsonParser, authGuard, createGatewaySettingsRouter(DATA_DIR));
// The area catalog for the page: the Authority Server's list, split by what this gateway ships (lib/shipped-profiles.ts). The list is
// public there, so it is read without the session: it stays readable while the gateway signs in again.
app.get('/api/profiles', authGuard, async (_req, res) => {
  try {
    const r = await readShippedList({
      as: async (path) => {
        const { res: got } = await fetchAsForMandate(`${SP_URL}${path}`, { signal: AbortSignal.timeout(15_000) }, asPinning(SP_URL, DATA_DIR));
        return { status: got.status, body: await got.json().catch(() => ({})) };
      },
      shipped: () => getShippedProfiles(),
      updateBy: updateBy(),
    });
    res.status(r.status).json(r.body);
  } catch (err) {
    if (err instanceof MandateTlsMismatch) lockAsTlsMismatch();
    console.error('[Control Plane] the area list could not be read from the Authority Server:', err instanceof Error ? err.message : err);
    res.status(502).json({ error: 'as_unreachable', message: AS_SILENT });
  }
});
// Live events (0.46.1): whether the live connection to the AS is up — the page polls slowly while it is.
app.get('/api/live-status', authGuard, (_req, res) => { res.json({ up: liveEvents.isUp }); });

// Archived mandates: a local display flag (hides expired/revoked mandates; deletes nothing)
app.use('/api/archived-mandates', jsonParser, authGuard, createArchivedMandatesRouter());

// Blocked actions: local "last seen" flag, used by the Blocked page + the
// sidebar badge to tell new refusals from ones already looked at.
app.use('/api/blocked-seen', jsonParser, authGuard, createBlockedSeenRouter());
app.use('/api/tickets-seen', jsonParser, authGuard, createTicketsSeenRouter());
app.use('/api/report-seen', jsonParser, authGuard, createReportSeenRouter());

app.use('/api/encrypt-intent', jsonParser, authGuard, createEncryptIntentRouter());

// Evidence download — local receipt archive + gate store, merged with a
// best-effort AS export. Mounted BEFORE the /api proxy so it wins the route.
app.use('/api/evidence-export', authGuard, createEvidenceExportRouter(SP_URL, vault, DATA_DIR, lockAsTlsMismatch));

// AU3/AU5 — the approver's pre-approval preview + "what really happened"
// outcome. AU10 §8.4 adds the "what you saw" snapshot (POST to store +
// hash, GET to re-verify for the ticket view) — also local-only. Deliberately
// NOT under /api (that prefix proxies straight to the Authority Server) —
// every route here answers locally or via the MCP server. `jsonParser` is
// needed only by the new POST; GET requests carry no body, so this is a
// no-op for them.
app.use('/proposal-status', jsonParser, authGuard, createProposalStatusRouter(SP_URL, vault, DATA_DIR, lockAsTlsMismatch, shownSnapshotStore));

// Local evidence for the Receipts page (grant context/intent, archived
// receipts). Mounted BEFORE the /api proxy so it wins the route.
app.use('/api/evidence', authGuard, createEvidenceRouter());

// The one current evidence-backed report (Reports page). Mounted BEFORE the
// /api proxy so it wins the route.
app.use('/api/report', jsonParser, authGuard, createReportRouter(() => RUNNING_VERSION));

// E2EE intent decryption (P6.4) — approver-side, uses vault private key
app.use('/api/decrypt-intent', jsonParser, authGuard, createDecryptIntentRouter(vault));

// PE1 — proposal content encryption. Decrypt (approval cards, AU3 preview,
// "Edit before signing" prefill) uses the same vault private key as
// decrypt-intent above, generalized to toolArgs/notes. Encrypt (the
// change-needed note, G5) resolves recipients' keys via the AS, same as
// the internal route below.
app.use('/api/decrypt-proposal-content', jsonParser, authGuard, createDecryptProposalContentRouter(vault, deviceKeys ? new DeviceChainStore(vault) : undefined));
app.use('/api/encrypt-proposal-note', jsonParser, authGuard, createEncryptProposalNoteRouter(vault, SP_URL, DATA_DIR, deviceReaders));

// Approved intents local store (P6.4) — approver accountability record
app.use('/api/approved-intents', jsonParser, authGuard, createApprovedIntentsRouter(vault));

/**
 * PUT /integrations/:id/read-policy — set how far back the agent may read.
 *
 * Local, live policy: read enforcement never reaches the Authority Server, so
 * this needs no re-attestation and applies to the next read. Body:
 * `{ readAgeDays: number | null }` (null clears it → the signed grant bound
 * applies again).
 *
 * Auth: session-authenticated (gateway owner). NOT agent-reachable — an agent
 * must never be able to widen its own read window.
 */
// `jsonParser` is per-route by design (see the note at its definition) — there
// is no global body parser, so omitting it leaves `req.body` undefined.
app.put('/integrations/:id/read-policy', jsonParser, authGuard, async (req: Request, res: Response) => {
  const id = req.params.id as string;
  const { readAgeDays } = (req.body ?? {}) as { readAgeDays?: unknown };
  if (readAgeDays !== null && !(typeof readAgeDays === 'number' && Number.isInteger(readAgeDays) && readAgeDays >= 0)) {
    res.status(400).json({ error: 'readAgeDays must be a non-negative integer, or null to clear it' });
    return;
  }
  try {
    const result = await setReadPolicy(id, readAgeDays as number | null);
    res.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    res.status(502).json({ error: `Could not set read policy: ${message}` });
  }
});

/**
 * GET /integrations/:id/discover/:field — wizard-only resource discovery.
 *
 * Looks up the integration manifest's contextDiscovery[field] config, resolves
 * the integration's OAuth credentials from the vault, optionally exchanges a
 * refresh_token for an access_token, fetches the target service's endpoint,
 * and returns a normalized option list for the gate wizard to render as a
 * multi-select.
 *
 * Auth: session-authenticated (gateway owner). NOT agent-reachable — this is
 * a pre-auth helper for the wizard, not a gated tool.
 */
app.get('/integrations/:id/discover/:field', authGuard, async (req: Request, res: Response) => {
  const integrationId = req.params.id;
  const fieldName = req.params.field;
  try {
    // Locate manifest + discovery config
    const manifestsResp = (await getManifests()) as { manifests: Array<Record<string, unknown>> };
    const manifest = manifestsResp.manifests.find(m => m.id === integrationId);
    if (!manifest) {
      res.status(404).json({ error: `Unknown integration "${integrationId}"` });
      return;
    }
    const discovery = (manifest.contextDiscovery as Record<string, {
      baseUrl: string;
      endpoint: string;
      auth: 'bearer';
      credential?: string;
      responsePath: string;
      valueField: string;
      labelField: string;
      extraFields?: Record<string, string>;
    }> | undefined)?.[fieldName];
    if (!discovery) {
      res.status(404).json({ error: `No contextDiscovery declared for field "${fieldName}" on integration "${integrationId}"` });
      return;
    }

    // Resolve credentials from the vault
    const creds = memberCredentials((manifestsResp as { manifests: unknown }).manifests, integrationId);
    if (!creds) {
      res.status(400).json({ error: `Integration "${integrationId}" has no credentials in the vault — complete OAuth first.` });
      return;
    }
    const oauth = manifest.oauth as {
      tokenUrl: string;
      credentialKeys: Record<string, string>;
      tokenStorage: string;
    } | null;
    const credField = discovery.credential ?? oauth?.tokenStorage;
    const storedToken = credField ? creds[credField] : undefined;
    if (!storedToken) {
      res.status(400).json({ error: `Credential field "${credField}" not set on vault entry for "${integrationId}"` });
      return;
    }

    // Exchange refresh_token → access_token if this looks like a Google-style OAuth refresh flow.
    // Heuristic: if the manifest's tokenStorage matches credField and oauth is configured, assume
    // refresh and exchange. Callers that already hold a direct bearer can skip by declaring a
    // non-refresh credential field in contextDiscovery.credential.
    let accessToken = storedToken;
    if (oauth && credField === oauth.tokenStorage && oauth.tokenUrl) {
      const clientIdKey = oauth.credentialKeys?.clientId ?? 'clientId';
      const clientSecretKey = oauth.credentialKeys?.clientSecret ?? 'clientSecret';
      const tokRes = await proxiedFetch(oauth.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: creds[clientIdKey] ?? '',
          client_secret: creds[clientSecretKey] ?? '',
          refresh_token: storedToken,
          grant_type: 'refresh_token',
        }),
      });
      if (!tokRes.ok) {
        const body = await tokRes.text();
        res.status(502).json({ error: `OAuth refresh failed (${tokRes.status}): ${body}` });
        return;
      }
      const data = (await tokRes.json()) as { access_token?: string; error?: string };
      if (!data.access_token) {
        res.status(502).json({ error: `OAuth refresh returned no access_token: ${data.error ?? 'unknown'}` });
        return;
      }
      accessToken = data.access_token;
    }

    // Call the service endpoint
    const url = `${discovery.baseUrl.replace(/\/$/, '')}/${discovery.endpoint.replace(/^\//, '')}`;
    const apiRes = await proxiedFetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!apiRes.ok) {
      const body = await apiRes.text();
      res.status(502).json({ error: `Discovery call failed (${apiRes.status}): ${body.slice(0, 500)}` });
      return;
    }
    const payload = (await apiRes.json()) as unknown;

    // Extract array at responsePath (simple dotted path)
    let list: unknown = payload;
    for (const segment of discovery.responsePath.split('.').filter(Boolean)) {
      if (list && typeof list === 'object' && segment in (list as Record<string, unknown>)) {
        list = (list as Record<string, unknown>)[segment];
      } else {
        list = undefined;
        break;
      }
    }
    if (!Array.isArray(list)) {
      res.status(502).json({ error: `Discovery response did not contain an array at path "${discovery.responsePath}"` });
      return;
    }

    // Normalize items
    const options = list.map((raw) => {
      const item = raw as Record<string, unknown>;
      const extras: Record<string, unknown> = {};
      for (const [outKey, inKey] of Object.entries(discovery.extraFields ?? {})) {
        extras[outKey] = item[inKey];
      }
      return {
        value: item[discovery.valueField],
        label: item[discovery.labelField],
        ...(Object.keys(extras).length > 0 ? { extras } : {}),
      };
    });

    res.json({ options });
  } catch (err) {
    console.error(`[Control Plane] discover ${integrationId}/${fieldName} failed:`, err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Discovery failed' });
  }
});

// Gate content retrieval — protected
app.get('/gate-content', authGuard, async (req: Request, res: Response) => {
  try {
    const path = req.query.path as string | undefined;
    const data = await getGateContent(path);
    res.json(data);
  } catch (err) {
    console.error('[Control Plane] Gate content retrieval error:', err);
    res.status(500).json({ error: 'Failed to fetch gate content from MCP server' });
  }
});

// Enriched active authorizations (with local context) — the UI uses this to
// detect structural scope overlap when creating a grant. Path is deliberately
// NOT `/mandates` or `/authorizations` (UI page routes; the latter forwards).
app.get('/active-authorizations', authGuard, async (_req: Request, res: Response) => {
  try {
    const data = await getEnrichedAuthorizations();
    res.json(data);
  } catch (err) {
    console.error('[Control Plane] Authorizations retrieval error:', err);
    res.status(500).json({ error: 'Failed to fetch authorizations from MCP server' });
  }
});

// Committed proposals this gateway will not execute (no local submission
// record — see tools/commitments.ts's skip path). The UI's counterpart to
// the agent-facing check-pending-commitments list, so a human sees the same
// "approved, nothing will happen here" fact, not just an agent that asks.
app.get('/skipped-commitments', authGuard, async (_req: Request, res: Response) => {
  try {
    const data = await getSkippedCommitments();
    res.json(data);
  } catch (err) {
    // Right after an unlock the MCP server has no Authority Server session for a moment: "not yet", passed on as it is
    // (503 + Retry-After), so the page asks again shortly. Not an error of this gateway, and never an empty list.
    if (err instanceof McpAnswerError && err.status === 503 && err.code === 'as_session_pending') {
      res.setHeader('Retry-After', err.retryAfter && /^\d{1,3}$/.test(err.retryAfter) ? err.retryAfter : '2');
      res.status(503).json({ error: 'Not connected to the Authority Server yet.', code: 'as_session_pending' });
      return;
    }
    console.error('[Control Plane] Skipped-commitments retrieval error:', err instanceof Error ? err.message : err);
    res.status(502).json({ error: 'Failed to fetch skipped commitments from MCP server', code: 'mcp_answer_failed' });
  }
});

// "Awaiting others" stand-in (2026-10-15) — see mcp-bridge.ts's
// getMyPendingProposals doc comment for why this round-trips through the
// gateway's own local submission record instead of a single AS query.
app.get('/my-pending-proposals', authGuard, async (_req: Request, res: Response) => {
  try {
    const data = await getMyPendingProposals();
    res.json(data);
  } catch (err) {
    console.error('[Control Plane] My-pending-proposals retrieval error:', err);
    res.status(500).json({ error: 'Failed to fetch pending proposals from MCP server' });
  }
});

// Authority Server pairing info — protected. Read-only: the fingerprint is
// shown in Settings so an admin can compare it, over a second channel, with
// the one the AS admin page reports (see doc/self-hosted-as.md §9.3). There
// is deliberately no route to SET the pin from here — it is only ever
// established at sign-in (auth.ts) and only ever cleared by an AS-URL change
// or by re-pairing.
app.get('/as-pairing', authGuard, (_req: Request, res: Response) => {
  const pairing = readPairing(DATA_DIR);
  const paired = pairing !== null && pairing.asUrl === SP_URL;
  res.json({
    asUrl: SP_URL,
    paired,
    fingerprint: paired ? fingerprintOf(pairing!.publicKeyHex) : null,
    pairedAt: paired ? pairing!.pairedAt : null,
    // Opt-in TLS pinning (`config set pin-tls on`) — see as-tls-pin.ts.
    // `tlsPinFingerprint` uses the SAME display convention as the signing
    // key (formatPinFingerprint mirrors fingerprintOf's grouping), applied
    // to the already-computed SPKI digest rather than re-hashing a key.
    pinTlsEnabled: resolvePinTls(DATA_DIR),
    tlsPinFingerprint: paired && pairing!.tlsSpkiPinHex ? formatPinFingerprint(pairing!.tlsSpkiPinHex) : null,
    // IT policy (see lib/policy.ts) — read-only flags so Settings can show
    // "set by your IT" instead of the "change it via the CLI" hint, which
    // would be actively misleading for a locked value.
    asUrlLockedByPolicy: POLICY_LOCKED.includes('asUrl'),
    pinTlsLockedByPolicy: POLICY_LOCKED.includes('pinTls'),
  });
});

// Read-denial log — protected. The MCP server (read path) WRITES
// `denials.enc.json`; this reads + decrypts it for the "Recent blocks" UI so the
// owner can tell a limit they set from a malfunction (read-denial-recording §4).
// Records carry no message content — a reason, a sentence, and a coarse target.
app.get('/denials', authGuard, (req: Request, res: Response) => {
  try {
    const dataDir = process.env.SUVEREN_DATA_DIR ?? join(homedir(), '.suveren');
    const all = loadDenials(dataDir, blob => vault.decrypt(blob));
    const since = Number(req.query.since);
    const limit = Number(req.query.limit);
    res.json(selectDenials(all, {
      since: Number.isFinite(since) ? since : undefined,
      limit: Number.isFinite(limit) ? limit : undefined,
    }));
  } catch (err) {
    console.error('[Control Plane] Denial log read error:', err);
    res.status(500).json({ error: 'Could not read the denial log' });
  }
});

// Gate content forward — protected
app.post('/gate-content', jsonParser, authGuard, async (req: Request, res: Response) => {
  try {
    const { authorizationId, boundsHash, contextHash, context, contextLabels, path, gateContent } = req.body as {
      authorizationId?: string;
      boundsHash?: string;
      contextHash?: string;
      context?: Record<string, string | number>;
      contextLabels?: Record<string, Record<string, string>>;
      path?: string;
      gateContent: Record<string, string>;
    };

    await pushGateContent({ authorizationId, boundsHash, contextHash, context, contextLabels, path, gateContent });
    res.json({ ok: true });
  } catch (err) {
    console.error('[Control Plane] Gate content forward error:', err);
    res.status(500).json({ error: 'Failed to forward gate content to MCP server' });
  }
});

// Tool display info for the approval screen — argument schemas and the
// optional approvalView hints, keyed by namespaced tool name.
app.get('/tool-display', authGuard, async (_req: Request, res: Response) => {
  try {
    res.json(await getToolDisplay());
  } catch (err) {
    console.error('[Control Plane] tool-display error:', err);
    res.status(502).json({ error: 'MCP server unavailable' });
  }
});

// Resync gates — re-syncs every stored grant with the AS so revoked/deleted
// authorizations drop out of the MCP cache NOW instead of at next login.
// The UI fires this right after a revoke (incl. the Edit flow's auto-revoke):
// enforcement never depended on it (receipts are refused server-side), but
// without it the dead grant lingered in list-authorizations until re-login.
app.post('/resync-gates', authGuard, async (_req: Request, res: Response) => {
  try {
    const data = await resyncGates();
    res.json(data);
  } catch (err) {
    console.error('[Control Plane] Gate resync error:', err);
    res.status(500).json({ error: 'Failed to resync gates with MCP server' });
  }
});

// ─── Agent Brief (context.md + session-brief preview) ───────────────────
//
// User-authored standing orders for MCP-connecting agents. Plaintext on
// disk at $SUVEREN_DATA_DIR/context.md (default ~/.suveren/context.md) — see
// context-loader.ts in the MCP server and agent-brief-store.ts here.
//
// GET  /agent-brief/context   → { content: string }
// PUT  /agent-brief/context   (body: { content: string }) → { ok: true }
// GET  /agent-brief/preview   → { brief: string }

app.get('/agent-brief/context', authGuard, async (_req: Request, res: Response) => {
  try {
    res.json({ content: readAgentBrief() });
  } catch (err) {
    console.error('[Control Plane] agent-brief/context GET failed:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to read context' });
  }
});

app.put('/agent-brief/context', jsonParser, authGuard, async (req: Request, res: Response) => {
  try {
    const { content } = req.body as { content?: unknown };
    if (typeof content !== 'string') {
      res.status(400).json({ error: 'Missing or invalid "content" string' });
      return;
    }
    if (Buffer.byteLength(content, 'utf-8') > AGENT_CONTEXT_MAX_BYTES) {
      res.status(413).json({ error: `Context exceeds ${AGENT_CONTEXT_MAX_BYTES}-byte cap` });
      return;
    }
    const { mkdirSync, writeFileSync, renameSync } = await import('node:fs');
    const filePath = agentBriefPath();
    mkdirSync(dirname(filePath), { recursive: true });
    // Atomic write: tmp + rename, so a crash mid-save can't leave a half-written
    // file that the MCP loader would then broadcast to every agent.
    const tmpPath = `${filePath}.tmp`;
    writeFileSync(tmpPath, content, 'utf-8');
    renameSync(tmpPath, filePath);
    res.json({ ok: true });
  } catch (err) {
    console.error('[Control Plane] agent-brief/context PUT failed:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to write context' });
  }
});

// ─── Proxy /api/* to hosted SP (AUTH-GUARDED) ───────────────────────────

// Auth guard for /api — runs first, rejects with 401 if unauthorized
app.use('/api', authGuard);

// Opt-in TLS pinning (as-tls-pin.ts) for this proxy's own https.Agent — the
// UI's own path to the AS, and the one that carries the server-side session
// cookie on every call. http-proxy-middleware hands `options.agent` straight
// to Node's `https.request`, so a single long-lived Agent (NOT `fetchAs`,
// which has its own, per-call, equivalent) is used here. `getPinning` is
// read fresh on every NEW connection (see buildPinnedHttpsAgent), so a pin
// captured moments ago by THIS same sign-in already applies. `SP_URL` is
// also used, once, to decide whether a corporate proxy applies (see
// proxy-env.ts) — this agent tunnels via CONNECT when it does.
const pinnedProxyAgent = SP_URL.startsWith('https:')
  ? buildPinnedHttpsAgent((): AsFetchPinning => {
      const pin = readPairing(DATA_DIR);
      return {
        enforce: resolvePinTls(DATA_DIR),
        pinnedSpkiHex: pin && pin.asUrl === SP_URL ? pin.tlsSpkiPinHex : undefined,
      };
    }, SP_URL)
  : undefined;

const AS_PROXY_TIMEOUT_MS = 30_000;

// Proxy /api/* to SP — mounted at root so http-proxy-middleware sees the full path.
// The proxy attaches the signed-in person's AS session cookie, so it must
// never forward a request the API-key guard did not pass. Both decide with
// the same rule (isApiPath; `/apix` is not /api), and the guard runs again
// right in front of the proxy — not only on Express's `app.use('/api')`
// mount above, which reads the path differently from the proxy's own parser
// (security review 2026-11, finding B; see middleware/request-path.ts).
const asProxy = createProxyMiddleware({
    target: SP_URL,
    changeOrigin: true,
    pathFilter: (pathname: string) => isApiPath(pathname),
    ...(pinnedProxyAgent ? { agent: pinnedProxyAgent } : {}),
    on: {
      // Without a limit one lost answer kept the page on "Loading..." until a reload (= a new sign-in). The order inside is the point:
      // see lib/as-proxy-request.ts.
      proxyReq: asProxyRequestHandler({ timeoutMs: AS_PROXY_TIMEOUT_MS, spCookie: () => vault.getSpCookie() }),
      // A pin check failure means the connection never completed its TLS
      // handshake — nothing (not even this call's own cookie) reached the
      // network. Lock the gateway with the real reason, loudly; an ordinary
      // network error (AS outage) is NOT a pin failure (see isPinCheckError
      // / as-tls-pin.ts's module doc comment on outage misclassification).
      // Having this handler switches off http-proxy-middleware's own error
      // answer, so every path here must answer: an unanswered request left
      // the page on "Loading..." until a reload (= a new sign-in).
      error: (err, _req, res) => {
        if (!isPinCheckError(err)) {
          const code = (err as NodeJS.ErrnoException).code ?? 'unknown';
          console.error(`[Control Plane] /api proxy: Authority Server not reachable (${code})`);
          if (res && 'writeHead' in res) {
            if (!res.headersSent) {
              res.writeHead(code === 'ECONNREFUSED' || code === 'ENOTFOUND' ? 502 : 504, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'as_unreachable', message: 'The Authority Server did not answer.' }));
            } else {
              res.end();
            }
          } else if (res && 'destroy' in res) {
            res.destroy();
          }
          return;
        }
        console.error('[Control Plane] /api proxy: TLS pin mismatch — gateway LOCKED:', err.message);
        lockAsTlsMismatch();
        if (res && 'writeHead' in res && !res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'as_tls_mismatch', message: err.message }));
        }
      },
      proxyRes: (proxyRes, req) => {
        const status = proxyRes.statusCode ?? 0;

        // A 401 through this proxy, while we THOUGHT we were signed in, means
        // the AS session ended (30-day expiry, or revoked) — not a bad
        // request. We only inject a cookie when the vault holds one, so a 401
        // while locked (no cookie sent) is just "not signed in" and must not
        // re-trigger the lock procedure (it already no-ops via
        // vault.isUnlocked(), but checking here avoids the pointless work).
        if (status === 401 && vault.isUnlocked()) {
          lockExpiredSession();
        }

        // Emit bus events for mutating SP calls so SSE clients get push updates.
        // Only fire on successful (2xx) responses.
        if (status < 200 || status >= 300) return;

        const method = (req as Request).method?.toUpperCase();
        const url = (req as Request).url ?? '';

        if (method !== 'POST' && method !== 'DELETE') return;

        // Normalise URL to just the path (strip query string)
        const path = url.split('?')[0];

        if (
          (method === 'POST' && path === '/api/as/mandate') ||
          (method === 'POST' && /^\/api\/attestations\/[^/]+\/revoke$/.test(path)) ||
          (method === 'POST' && /^\/api\/authorizations\/[^/]+\/(revoke|delete)$/.test(path))
        ) {
          eventBus.emit('attestation-changed');
          // Re-sync the MCP server's attestation cache against the AS.
          //
          // That cache is in-memory with no background refresh, so a grant that
          // the AS has just superseded, revoked or deleted keeps being listed —
          // and, worse, keeps being MATCHED. Editing a grant creates a new
          // authorization and ends the old one, so without this the gateway
          // holds both: `list-authorizations` advertises authority that no
          // longer exists, and selection can route a call through the dead
          // twin. (Nothing unauthorized executes — the AS refuses a receipt
          // under a revoked grant, so it fails closed — but the agent is being
          // told something untrue about what it may do.)
          //
          // Fire-and-forget, exactly like the committed-proposal nudge below:
          // login's resync remains the fallback if this call is lost.
          void resyncGates().catch(() => {});
        } else if (method === 'POST' && path === '/api/proposals') {
          eventBus.emit('proposal-added');
        } else if (method === 'POST' && /^\/api\/proposals\/[^/]+\/resolve$/.test(path)) {
          eventBus.emit('proposal-resolved');
          // Nudge the MCP executor so an approval sends near-instantly instead of
          // waiting for the poll loop. Fire-and-forget; the poll is the fallback.
          void runCommittedProposals().catch(() => {});
        } else if (method === 'POST' && /^\/api\/proposals\/[^/]+\/approve$/.test(path)) {
          eventBus.emit('proposal-approved');
          // Same nudge as /resolve: the card waits for the outcome, so it must not wait for the poll.
          void runCommittedProposals().catch(() => {});
        } else if (method === 'POST' && /^\/api\/proposals\/[^/]+\/reject$/.test(path)) {
          eventBus.emit('proposal-rejected');
        } else if (
          (method === 'POST' && (
            path === '/api/groups' ||
            path === '/api/groups/join' ||
            /^\/api\/groups\/[^/]+\/(leave|disable|reactivate|admin-transfer)$/.test(path)
          )) ||
          // WS0 (work-plan "Added 2026-10-11"): withdrawing a pending join
          // request — the account stays Personal, but the onboarding UI's
          // waiting state ends, same as every other membership-affecting
          // call here.
          (method === 'DELETE' && path === '/api/groups/join')
        ) {
          eventBus.emit('team-membership-changed');
          // WS4: a leave/join/withdraw this gateway's OWN session just made
          // may have just created (or ended) a mismatch with a
          // policy-locked team — check immediately rather than waiting for
          // the next poll tick (managedTeamScheduler.runNow() is a no-op
          // call wrapper, not awaited: the HTTP response for the action
          // that triggered this must not wait on it).
          if (managedTeamScheduler) void managedTeamScheduler.runNow();
        }
      },
    },
  });
// The chain as the legacy-approval guard needs it: a chain that cannot be read counts as stored.
const chainNow = (): 'none' | 'present' | 'unreadable' => { if (!deviceChainState) return 'none'; try { return deviceChainState(); } catch { return 'unreadable'; } };
app.use((req: Request, res: Response, next: NextFunction) => {
  if (!isApiPath(req.path)) { next(); return; }
  // The session check comes first: an unauthenticated request is answered 401 and learns nothing about a chain.
  authGuard(req, res, () => {
    // Only the Authority Server routes the page itself uses are forwarded with the person's session (lib/as-proxy-allowlist.ts);
    // any other /api path is answered here and never reaches the Authority Server (security review 2026-12, finding 1a').
    if (!asProxyAllowed(req.method, req.originalUrl ?? req.url)) {
      res.status(404).json({ error: 'not_found', code: 'not_proxied' });
      return;
    }
    judgeProxyChange({ check: asVersions }, req, res, () => {
      // B3: with a device chain, approvals are made on /device-decision (a device check); the plain approve route is closed here,
      // and so is a resolve that is not an explicit reject (its body is read for that, then handed on to the proxy as it was).
      const chain = chainNow();
      const refuse = (): void => { res.status(409).json({ error: 'device_decision_required', code: 'device_decision_required', message: 'Approvals on this computer need the device check.' }); };
      // Judged on both spellings of the path (the proxy and Express read it differently); an approve is refused on either.
      const needsBody = legacyDecisionNeedsBody(req.method, req.originalUrl, chain) || legacyDecisionNeedsBody(req.method, req.path, chain);
      if (!needsBody && (legacyDecisionRefused(req.method, req.originalUrl, chain) || legacyDecisionRefused(req.method, req.path, chain))) { refuse(); return; }
      if (needsBody) {
        express.json({ limit: '1mb' })(req, res, (err?: unknown) => {
          if (err || legacyDecisionRefused(req.method, req.originalUrl, chain, req.body) || legacyDecisionRefused(req.method, req.path, chain, req.body)) { refuse(); return; }
          (req as Request & { bodyParsedForProxy?: boolean }).bodyParsedForProxy = true;
          void asProxy(req, res, next);
        });
        return;
      }
      void asProxy(req, res, next);
    });
  });
});

// ─── Health check (public) ──────────────────────────────────────────────

/**
 * Detect how the gateway was started, so the UI can show the right upgrade
 * command and the checker can look in the right place.
 *
 *   Docker → /.dockerenv
 *   npm    → resolves from inside a node_modules/@suveren/gateway/ subtree
 *   dev    → a git checkout
 *
 * `dev` is claimed ONLY when there is actually a .git above us. It used to be
 * the catch-all, and that made it the silent failure mode: dev checks how many
 * commits behind origin/main you are, so in a directory with no git it finds
 * nothing, reports no update, and never checks the registry again. An
 * unrecognised layout would therefore stop hearing about releases — including
 * security fixes — and look identical to being up to date.
 *
 * An unknown layout now falls back to the npm check. Being told about a
 * version you cannot one-click upgrade to is a far smaller problem than never
 * being told at all.
 *
 * `managed` pre-empts all of the above: an IT-provisioned install
 * (SUVEREN_INSTALL_METHOD=managed env, or policy InstallMethod=managed — see
 * lib/policy.ts) is still physically an npm install, but the update banner
 * must not offer the npm command an employee has no permission to run — see
 * update-checker.ts and docs/managed-settings.md.
 *
 * The rule lives in lib/install-method.ts (tested directly there).
 */
function detectInstallMethod(): InstallMethod {
  return detectInstallMethodFrom({
    dir: import.meta.dirname ?? __dirname,
    dockerEnv: existsSync('/.dockerenv'),
    managed: process.env.SUVEREN_INSTALL_METHOD === 'managed' || POLICY_LOCKED_INSTALL_METHOD === 'managed',
  });
}
const INSTALL_METHOD = detectInstallMethod();
/** Who updates this installation: the same signal as the update banner (`managed`: the person has no permission to). */
function updateBy(): UpdateBy { return INSTALL_METHOD === 'managed' ? 'administrator' : 'person'; }

/** Read the bundle's package.json#version when running under npm so
 *  the update-checker can semver-compare against registry.npmjs.org.
 *  Under Docker, prefer HAP_BUILD_SHA (the git SHA stamped at image
 *  build) — the Docker image embeds the same bundle package.json, so
 *  falling back to it would surface the npm version "0.1.5" against
 *  the GHCR :sha tag and falsely report an update is available.
 *  Otherwise 'dev'. */
function detectRunningVersion(): string {
  if (INSTALL_METHOD === 'docker') {
    return process.env.HAP_BUILD_SHA ?? 'dev';
  }
  const dir = import.meta.dirname ?? __dirname;
  // npm install layout: dist/control-plane/index.mjs → bundle root is two up.
  const bundlePkg = join(dir, '..', '..', 'package.json');
  if (existsSync(bundlePkg)) {
    try {
      const pkg = JSON.parse(readFileSync(bundlePkg, 'utf8'));
      if (pkg.name === '@suveren/gateway' && typeof pkg.version === 'string') {
        return pkg.version;
      }
    } catch {
      /* ignore */
    }
  }
  return process.env.HAP_BUILD_SHA ?? 'dev';
}
const RUNNING_VERSION = detectRunningVersion();

app.get('/health', async (req: Request, res: Response) => {
  // ?refresh=1 → force a GHCR re-check before responding. Used by the UI on
  // mount/login so a just-arrived user gets the true update state in the same
  // round-trip, without waiting for the next hourly background tick.
  if (req.query.refresh === '1') {
    await forceCheck();
  }
  const update = getUpdateStatus();
  res.json({
    status: 'ok',
    vaultUnlocked: vault.isUnlocked(),
    // Only while locked, and only after a lock in this run: absent after a restart, so older pages answer as before.
    ...lockedThisRun(),
    version: RUNNING_VERSION,
    latestVersion: update.latestVersion,
    updateAvailable: update.updateAvailable,
    installMethod: INSTALL_METHOD,
    // null when no Authority Server is set; `asConfigured` says the same for a page that checks it first.
    spUrl: AS_URL_SET ?? null,
    asConfigured: AS_CONFIGURED,
    // B1: whether the Authority Server's protocol versions are confirmed (checking | compatible | incompatible | unreachable).
    // Absent when no server is set. Additive: older pages ignore it.
    ...(AS_CONFIGURED ? { asVersions: { state: asVersions.state } } : {}),
    // Purely local — the Authority Server never learns this. UI reads it to
    // show a gateway-wide banner ("real systems are blocked").
    simulation: isSimulationMode(),
    // Only a gateway that set up device keys says so; absent otherwise, so every other gateway answers exactly as before.
    ...deviceKeysHealth(deviceChainState),
    // Settings IT has locked centrally (Windows registry policy, or a
    // policy file — see lib/policy.ts). Read-only here: there is no API
    // route that lets the UI change any of these (as-url/ca-file/pin-tls
    // are CLI-only; simulation has no UI control either), so this exists
    // purely so Settings can render "set by your IT" instead of controls
    // that would silently do nothing.
    policyLocked: POLICY_LOCKED,
    // Where AI assistants connect (the UI's setup snippet) — see
    // lib/mcp-public-port.ts for why the UI must not guess it.
    mcpPort: mcpPublicPort(process.env, MCP_BASE),
    // Another program holds the MCP port (lib/mcp-port-state.ts): only the state and the port number, so the sign-in
    // screen can say why signing in cannot finish. Absent otherwise. Additive.
    ...mcpPortHealth(),
    session: buildSessionHealth(vault),
    // Is the session with the Authority Server established (a credential is held), not only the vault open. Additive.
    asSession: asSessionEstablished(vault),
    security: {
      note: 'Gateway secures tool execution. Agent host isolation is the user\'s responsibility.',
    },
  });
});

// ─── Serve built UI ────────────────────────────────────────────────────────

if (existsSync(UI_DIST)) {
  // Hashed assets (Vite fingerprints them) may cache; the app shell must NOT,
  // or a reload after an upgrade can be served a stale index.html pointing at
  // old asset filenames — defeating the auto-reload-on-update flow.
  app.use(express.static(UI_DIST, {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-store, must-revalidate');
      }
    },
  }));

  // SPA fallback — serve index.html for unmatched routes (also never cached).
  app.get('*', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, must-revalidate');
    res.sendFile(join(UI_DIST, 'index.html'));
  });
} else {
  app.get('/', (_req: Request, res: Response) => {
    res.json({
      status: 'control-plane running',
      note: `UI not found at ${UI_DIST} — run 'pnpm build' first`,
    });
  });
}

// Default: this machine only. The Docker image sets SUVEREN_BIND_HOST=0.0.0.0
// (a container must listen on its own interface). Same variable as the MCP
// server's — see apps/mcp-server/src/lib/agent-access.ts.
// The other loopback address first (lib/loopback-listen.ts, A7-1): the page's address says `localhost`, which browsers
// try on [::1] too, so another program must not be able to answer there. Taken by someone else: do not start.
holdOtherLoopback(app, port, bindHost).then((held) => app.listen(port, mainListenHost(bindHost), () => {
  console.error(`[Control Plane] Listening on http://${bindHost}:${port}${held ? ` (also holds ${otherLoopback(bindHost)} on the same port)` : ''}`);

  // Started by the login service ⇒ nobody is watching a terminal. The gateway
  // is up and answering but the vault is locked, so the agent has no authority
  // — and without this nothing says so until someone asks the agent to act and
  // it reports being blocked, possibly hours later. Autostart made this failure
  // quieter, so it has to announce itself.
  if (process.env.SUVEREN_AUTOSTART === '1' && !vault.isUnlocked()) {
    const { title, message, url } = lockedNotification(port, process.env, vault.hasPassword());
    // Pass the URL so the notification is clickable where the platform allows
    // it — otherwise clicking the "unlock me" notice opens Finder.
    // A first start: its opener. A gateway with Touch ID / Windows Hello unlock on: an opener for one touch, so the
    // notification opens the page also in a browser that never typed the password there (routes/platform.ts).
    // The opener never goes on the notifier's command line (another OS user can read it there): a hand-off page in the
    // owner-only data folder carries it (bundle/lib/handoff.mjs).
    const fragment = firstStartFragment(DATA_DIR) || (vault.hasPlatformUnlock() ? touchUnlockFragment(DATA_DIR) : '');
    notify(title, message, process.platform, (fragment && handoffUrl(DATA_DIR, `${url}/${fragment}`, NOTIFY_OPENER_TTL_MS)) || url);
  }

  // Doorbell for pending reviews. Content-free and action-free by design — see
  // lib/notification-dispatcher.ts. Fires at most once a minute.
  startNotificationDispatcher({ url: `http://localhost:${port}` });

  // Session-expiry watchdog — locks the gateway at sessionExpiresAt even if
  // no 401 happens to arrive first (e.g. the agent simply isn't calling
  // anything right as the session ends). See lib/session-expiry-scheduler.ts.
  sessionExpiryScheduler.start();

  console.error(AS_CONFIGURED
    ? `[Control Plane]   SP proxy: ${SP_URL}`
    : '[Control Plane]   No Authority Server is set: sign-in and Connect are refused until one is set (suveren-gateway config set as-url <address>).');
  console.error(`[Control Plane]   UI dist:  ${UI_DIST}`);
  console.error(`[Control Plane]   Internal secret: configured`);
  console.error(`[Control Plane]   MCP server: ${MCP_BASE}`);
  // Startup self-check: fail LOUD if we can't load integration manifests from
  // the MCP server. Silent failure here (e.g. SUVEREN_MCP_INTERNAL_URL unset →
  // defaulting to the npm port :3430, which 403s) is what makes the UI show an
  // empty "No integrations" with no clue why.
  //
  // Retried for up to ~60 s: the control plane and the MCP server start side by
  // side, and on a fresh Windows install the MCP server is still starting its
  // connectors when this first runs — a single attempt printed a misleading
  // "Could not reach MCP server" and skipped the read-policy backfill below.
  void (async () => {
    const deadline = Date.now() + 60_000;
    let lastErr: unknown;
    for (let delay = 500; Date.now() < deadline; delay = Math.min(delay * 2, 5_000)) {
      try {
        const d = await getManifests();
        const n = (d as { manifests?: unknown[] })?.manifests?.length ?? 0;
        if (n === 0) {
          console.error(`[Control Plane] ⚠ MCP server at ${MCP_BASE} returned 0 integration manifests — wrong SUVEREN_MCP_INTERNAL_URL? (dev MCP is :3431, npm is :3430)`);
        } else {
          console.error(`[Control Plane]   Integrations: ${n} manifests loaded from ${MCP_BASE}`);
          void backfillReadPolicyDefaults(d as { manifests?: Array<Record<string, unknown>> });
        }
        return;
      } catch (err) {
        lastErr = err;
        await new Promise(r => setTimeout(r, delay));
      }
    }
    if (lastErr instanceof InternalPeerUnproven) inferPortHeld(Number(new URL(MCP_BASE).port) || null);
    if (mcpPortHeldBy() !== null) {
      console.error(`[Control Plane] ⚠ Another program uses port ${mcpPortHeldBy()}: it is not this gateway's MCP server, so the AI connection is not running and nothing is sent there. Find and stop that program, or choose another port (suveren-gateway config set mcp-port <number>).`);
      return;
    }
    console.error(`[Control Plane] ⚠ Could not reach MCP server at ${MCP_BASE} for manifests within 60 s — wrong SUVEREN_MCP_INTERNAL_URL? (dev=:3431, npm=:3430). ${lastErr instanceof Error ? lastErr.message : lastErr}`);
  })();
  startUpdateChecker(INSTALL_METHOD, RUNNING_VERSION);
}), (err: unknown) => {
  console.error(`[Control Plane] Refusing to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
