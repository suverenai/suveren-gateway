/**
 * Integration Manager — spawns downstream MCP servers, discovers their tools,
 * manages lifecycle, and proxies tool calls.
 *
 * Each downstream server runs as a child process communicating via stdio.
 */

import { refuseDataFolderPaths } from './data-folder-guard';
import { isGatewayOwnCredential } from './gateway-own-credentials';
import { refuseTool, refuseToolCount } from './connector-limits';
import { companyHomeFor, companyStartRefusal } from './company-connectors';
import { checkShippedProgramForStart, dependencyClosure, ENFORCE_SHIPPED_FILE_CHECK, markOldFlatInstallRemoved } from './shipped-files';
import { connectorRunnerCommand } from './connector-runner';
import { PipedStdioTransport, type ConnectorTransport } from './connector-transport';
import { isReservedCredentialName } from './reserved-credentials';
import { homedir } from 'node:os';
import { join, delimiter } from 'node:path';
import { existsSync, writeFileSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { ProfileToolGating } from './tool-gating-types';
import type { IntegrationConfig, ToolGatingConfig, ApprovalView } from './integration-registry';
import { getManifest, isExactSemver } from './manifest-loader';
import { watchInactivity, npmInstallIdleMs } from './inactivity-watch';
import { remotePreflightTarget, preflightRemoteAuth } from './remote-auth-preflight';
import { isSimulationMode, connectorCurrentlySimulated, SIMULATION_BLOCK_REASON, PRODUCTION_BLOCK_REASON } from './simulation-mode';
import { inheritedConnectorEnv, npmInstallEnv } from './connector-env';
import { lockRefusal, placeLock, installedDiffersFromLock, installedRecord, treeDiffersFromLock } from './connector-install';
import { activeTreeRoot, newTree, switchTo, removeOldTrees } from './connector-tree';
import { customConnectorsAllowed } from './registry-check';
import { withSourceLink } from './request-context';
import { withAttachmentAndInsertSchema } from './attachment-reference';
import { CONNECTOR_STDIO_MAX_BUFFER_BYTES } from './attachment-limits';
import type { BuiltinIntegration, BuiltinStatus, MandateCandidate, BuiltinCallContext } from './builtin-integration';

const DEFAULT_DATA_DIR = process.env.SUVEREN_DATA_DIR ?? join(homedir(), '.suveren');
// Runtime INSTALL directory for downstream MCP npm packages (e.g. crm-mcp,
// records-mcp). We write package.json here and run `npm install` to land
// node_modules/.
//
// Must NOT be pointed at the checked-in manifest source dir
// (content/integrations/) — doing so leaks package.json, package-lock.json,
// and ~53 MB of node_modules/ straight into the repo. The two concerns used
// to share one env var; now manifest-loader uses SUVEREN_MANIFESTS_DIR and this
// module owns SUVEREN_INTEGRATIONS_DIR exclusively.
//
// Integration node_modules (native binaries like better-sqlite3) are arch-
// specific. In docker, SUVEREN_INTEGRATIONS_DIR should point outside the mounted
// host volume so a macOS ↔ Linux host never sees the other's .node files.
// Defaults to DEFAULT_DATA_DIR/integrations (~/.suveren-dev/integrations under `pnpm dev`) for local
// dev, which is fine because the host arch never changes.
const INTEGRATIONS_DIR = process.env.SUVEREN_INTEGRATIONS_DIR ?? join(DEFAULT_DATA_DIR, 'integrations');

/**
 * Offline mode — the Windows installer (and any other fully offline
 * installation) ships INTEGRATIONS_DIR pre-populated with every manifest's
 * pinned connector, installed with the SAME Node binary that will run them
 * (so native modules like better-sqlite3 get the matching prebuilt binary).
 * On a company laptop the public npm registry is typically unreachable, so
 * `npm install` must never even be attempted there — not "try npm, fall back
 * to the shipped copy", because a slow/odd failure from a half-blocked
 * registry (hangs, a captive portal page, a corporate proxy's HTML error
 * page) is worse than refusing instantly. With this on, `ensureInstalled`
 * either confirms the shipped connector is at the exact pinned version, or
 * refuses to start it with a clear reason — it never shells out to npm.
 */
const OFFLINE_MODE = process.env.SUVEREN_OFFLINE === '1';

/**
 * Serializes npm installs across ALL integrations.
 *
 * Every integration installs into the SAME prefix (`INTEGRATIONS_DIR`), and
 * `npm install` is not safe to run twice in one prefix: it rewrites the
 * dependency tree and the `node_modules/.bin` shims for the whole directory.
 * Two installs racing there means one can prune or relink the other's files
 * while that other package is being spawned.
 *
 * The per-id operation queue does not help — it serializes operations for one
 * integration, and this is a collision between DIFFERENT integrations.
 *
 * Observed as two faces of the same bug in CI: `Cannot find module
 * '…/node_modules/.bin/crm-mcp'` (the shim vanished mid-flight), and a
 * connector that connected, was restarted, and never came back
 * (`Connection closed`) while a second integration was installing. It hides
 * on a developer machine because the packages are usually already installed
 * and the fast path never reaches an install at all — the race needs a cold
 * directory, which is the state a real user's FIRST run is in, with boot
 * auto-restore starting several integrations at once.
 *
 * Module-scoped rather than instance-scoped because the directory is
 * process-wide: two managers in one process would still collide.
 */
let installLock: Promise<unknown> = Promise.resolve();

/** One npm install in flight (IntegrationManager.installs). */
interface InstallInFlight { child: ChildProcess; done: Promise<void>; endedByShutdown: boolean }

export function withInstallLock<T>(task: () => Promise<T>): Promise<T> {
  const run = installLock.then(task, task);
  // Settled-safe tail, so one failed install never wedges every later one.
  installLock = run.then(() => undefined, () => undefined);
  return run;
}
/**
 * The first package that `npmPackage` loads (itself included) whose recorded version or hash differs between two trees,
 * as "<lock key> <old> → <new>", or null. Read from npm's record in each tree; no record in either counts as a change.
 */
function closureChanged(oldRoot: string, newRoot: string, npmPackage: string): string | null {
  const before = installedRecord(oldRoot); const after = installedRecord(newRoot);
  if (before === null || after === null) return 'no record of the earlier install';
  const keys = new Set([...dependencyClosure({ packages: before }, `node_modules/${npmPackage}`), ...dependencyClosure({ packages: after }, `node_modules/${npmPackage}`)]);
  for (const key of [...keys].sort()) {
    const a = before[key]; const b = after[key];
    if (a?.version !== b?.version || a?.integrity !== b?.integrity) return `${key} ${a?.version ?? '(none)'} → ${b?.version ?? '(none)'}`;
  }
  return null;
}

/** The tree in use now (see connector-tree.ts); read each time, because an install switches it. */
function treeRoot(): string { return activeTreeRoot(INTEGRATIONS_DIR); }
function integrationsBin(): string { return join(treeRoot(), 'node_modules', '.bin'); }

/**
 * The same `node_modules/.bin` directory this module puts on PATH before
 * spawning a connector as an MCP server — exported so another caller that
 * needs to run a connector's own CLI (report/connector-export.ts's `<bin>
 * export`) resolves the SAME installed binary, without duplicating
 * `INTEGRATIONS_DIR`'s resolution logic (env override, docker note, etc.) a
 * second time.
 */
/** Remove connector trees an earlier install replaced. Call at start, before any connector runs. */
export function removeOldConnectorTrees(): void {
  removeOldTrees(INTEGRATIONS_DIR, (m) => console.error(`[IntegrationManager] ${m}`));
  // Only when the old flat install is really gone: then a node_modules at <integrations>/ can only have been placed there
  // later. Still there (the folder in use because no tree exists yet, or the removal failed): it stays the old install.
  if (!existsSync(join(INTEGRATIONS_DIR, 'node_modules'))) markOldFlatInstallRemoved();
}

export function getIntegrationsBinDir(): string {
  return integrationsBin();
}

/**
 * Build PATH that includes the managed integrations directory
 * so on-demand installed MCP server binaries are found.
 */
function buildPath(root: string = treeRoot()): string {
  const base = process.env.PATH ?? '';
  // Use the platform PATH separator (';' on Windows, ':' on POSIX). Hardcoding
  // ':' mangled PATH on Windows — drive letters (C:) contain colons — so
  // cross-spawn couldn't find the connector .cmd shims in the integrations
  // .bin folder, and every "Activate" silently failed to spawn.
  return [join(root, 'node_modules', '.bin'), base].join(delimiter);
}

/**
 * Ensure the integrations directory has a package.json.
 */
function ensureIntegrationsDir(): void {
  if (!existsSync(INTEGRATIONS_DIR)) {
    mkdirSync(INTEGRATIONS_DIR, { recursive: true });
  }
  const pkgPath = join(INTEGRATIONS_DIR, 'package.json');
  if (!existsSync(pkgPath)) {
    writeFileSync(pkgPath, JSON.stringify({ name: 'suveren-integrations', version: '1.0.0', private: true }, null, 2));
  }
}

// ─── Types ──────────────────────────────────────────────────────────────────

export interface DiscoveredTool {
  originalName: string;
  namespacedName: string;
  integrationId: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /**
   * The tool's declared structured-output schema (MCP `outputSchema`), when
   * the downstream server advertises one. AU3: the preview card renders a
   * read's `structuredContent` generically from this — field labels (schema
   * `title`), order, nesting — instead of raw JSON. Absent for a connector
   * that predates structured output. Since DL1 (Delegation outside
   * simulation) a built-in MAY also declare one — see
   * `BuiltinTool.outputSchema` — for its own internal preview tools.
   */
  outputSchema?: Record<string, unknown>;
  /** See `BuiltinTool.internal` — undefined (falsy) for every connector tool. */
  internal?: boolean;
  /** A built-in's tool that exists only in simulation mode (`BuiltinTool.simulationOnly`): outside it, never listed to an agent. */
  simulationOnly?: boolean;
  gating: ToolGatingConfig | null;
}

export interface IntegrationStatus {
  id: string;
  name: string;
  running: boolean;
  toolCount: number;
  /**
   * A REAL problem — the subprocess crashed, failed to spawn, etc. Never set
   * for the simulation block (see `paused` below): paused-by-design is not an
   * error, and collapsing the two made every blocked connector read as broken
   * in the UI (Dashboard "Needs your attention", red "Crashed" chip, a Start
   * button that could never succeed).
   */
  error?: string;
  /**
   * The connector's OWN words for why it cannot do its work — never the
   * gateway's and never the AI's. Two sources, both the connector's:
   *  - running: the answer of its manifest-declared status check
   *    (`status.tool`, e.g. Files: "The Files connector cannot use …");
   *  - not running: the last line it wrote to its error output before it
   *    stopped while starting or crashed (see `connectorLastWords`).
   * Absent when the connector reported nothing. The UI shows it as
   * "<connector> says", apart from `error` (the gateway's own sentence).
   */
  problem?: string;
  /**
   * Set instead of `error` when this connector is not running SOLELY because
   * simulation mode is on and its manifest carries no `simulation` marker —
   * the exact condition `startIntegrationLocked` refuses under. Structured
   * rather than text so the UI never has to parse `error` to tell "paused by
   * design" from "actually broken". The only value today is 'simulation';
   * typed as a union (not boolean) so a second cause, if one is ever added,
   * doesn't need a breaking shape change.
   */
  paused?: 'simulation' | 'production';
  /**
   * Local read-age window (days), or null when unset (the read path then falls
   * back to the signed grant bound). Null and 0 are different answers — 0 is
   * "read nothing" — so the UI must not collapse them.
   */
  readAgeDays: number | null;
}

/**
 * The one definition of "this config carries a usable local read age".
 *
 * Guards on type, not truthiness: `0` ("read nothing") is a real setting and
 * must not be read as "unset", which would silently fall back to the grant
 * bound and read MORE than the owner asked for.
 */
export function readAgeOf(config: Pick<IntegrationConfig, 'readAgeDays'>): number | null {
  const days = config.readAgeDays;
  return typeof days === 'number' && Number.isFinite(days) && days >= 0 ? days : null;
}

/**
 * A copy of `schema` with `blocked` properties removed, including any mention
 * in `required`. Non-destructive: the original belongs to the downstream
 * server, and a leftover `required` entry naming a property that no longer
 * exists makes the schema invalid for strict clients.
 */
/**
 * The approval card's label for each `settingArgs` argument: the label of the setting it comes from (the manifest's
 * credential field), so the card names it as the person named it in the settings. The argument is not in the schema
 * the AI sees, so the card has no other label for it. A label the manifest's own `approvalView` gives wins. The card
 * lists the view's keys first, so the schema's own arguments are listed before the setting (empty entries: no change
 * to how they show) — the setting reads last, not first.
 */
export function withSettingLabels(
  view: ApprovalView | undefined,
  settingArgs: Record<string, string> | undefined,
  fields: Array<{ key: string; label: string }> | undefined,
  inputSchema?: Record<string, unknown>,
): ApprovalView | undefined {
  if (!settingArgs || Object.keys(settingArgs).length === 0) return view;
  const out: ApprovalView = { ...(view ?? {}) };
  const props = (inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
  for (const k of Object.keys(props)) if (!(k in out) && !(k in settingArgs)) out[k] = {};
  for (const [arg, key] of Object.entries(settingArgs)) {
    const label = fields?.find(f => f.key === key)?.label;
    if (label && !out[arg]?.label) out[arg] = { ...(out[arg] ?? {}), label };
  }
  return Object.keys(out).length > 0 ? out : view;
}

export function withoutBlockedArgs(
  schema: Record<string, unknown>,
  blocked: string[] | undefined,
): Record<string, unknown> {
  if (!blocked?.length) return schema;

  const props = schema.properties as Record<string, unknown> | undefined;
  if (!props) return schema;

  const kept = Object.fromEntries(Object.entries(props).filter(([k]) => !blocked.includes(k)));
  const out: Record<string, unknown> = { ...schema, properties: kept };

  if (Array.isArray(schema.required)) {
    out.required = (schema.required as unknown[]).filter(
      r => typeof r !== 'string' || !blocked.includes(r),
    );
  }
  return out;
}

interface RunningIntegration {
  config: IntegrationConfig;
  client: Client;
  transport: ConnectorTransport;
  tools: DiscoveredTool[];
  respawnAttempts: number;
  /** The vault-resolved env this process was started with (see `credentialsChangedSinceStart`). */
  credentialEnv: string;
  /** The tail of the connector's error output, for its last words if it stops. */
  stderrTail?: StderrTail;
  /** Last answer of the manifest-declared status check (see `IntegrationStatus.problem`). */
  problem?: string;
  /** The gateway's sentence when the status check itself got no usable answer. */
  statusError?: string;
  /** When the status check last ran (ms since epoch); 0 = never. */
  statusCheckedAt?: number;
  /** The package version this process was started from (see `restartChangedConnectors`). */
  startedVersion?: string;
  /** The connector tree this process was started from (see `restartChangedConnectors`). */
  startedRoot?: string;
}

/** A start or crash that left a connector not running, as the person sees it. */
interface ConnectorFailure {
  /** The gateway's sentence. */
  error: string;
  /** The connector's own last words, when it wrote any. */
  problem?: string;
}

/** A start failure that carries the connector's own last words apart from the gateway's sentence. */
export class ConnectorStartError extends Error {
  constructor(readonly sentence: string, readonly connectorSays?: string) {
    super(connectorSays ? `${sentence} It said: ${connectorSays}` : sentence);
    this.name = 'ConnectorStartError';
  }
}

/** Longest connector sentence the card shows; longer text is cut with an ellipsis. */
export const CONNECTOR_TEXT_MAX = 500;

/**
 * A connector's sentence as the person may see it: control characters and
 * terminal colour codes removed, whitespace collapsed, at most
 * {@link CONNECTOR_TEXT_MAX} characters. Empty → undefined.
 */
/** The gateway's own line when the call to a connector threw (no answer, connection lost, time-out). Texts: N-22, decided 2026-12-18. */
export const CONNECTOR_CALL_FAILED = 'The call to the connector failed: ';

export function plainConnectorText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const text = raw
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return undefined;
  return text.length > CONNECTOR_TEXT_MAX ? `${text.slice(0, CONNECTOR_TEXT_MAX - 1)}…` : text;
}

/**
 * The connector's last words from its error output: the last line that is a
 * message, skipping what Node prints around an uncaught error (stack frames
 * "    at …", the "Node.js v22…" footer, the "^" marker and bare braces).
 * Undefined when it wrote nothing usable.
 */
export function connectorLastWords(stderr: string): string | undefined {
  const lines = stderr.split(/\r?\n/).map(l => l.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trimEnd());
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (/^\s+at\s/.test(line)) continue;
    if (/^Node\.js v\d/.test(line.trim())) continue;
    if (/^\s*[\^~]+\s*$/.test(line)) continue;
    if (/^\s*[{}\[\]],?\s*$/.test(line)) continue;
    return plainConnectorText(line);
  }
  return undefined;
}

/** The last 16 KB a connector wrote to its error output. */
class StderrTail {
  private text = '';
  private ended = false;
  private waiters: Array<() => void> = [];
  push(chunk: Buffer | string): void {
    this.text = (this.text + chunk.toString()).slice(-16_384);
  }
  end(): void {
    this.ended = true;
    for (const w of this.waiters.splice(0)) w();
  }
  /** The connector's last words, after its error output closed (or `waitMs` passed). */
  async lastWords(waitMs = 500): Promise<string | undefined> {
    if (!this.ended) {
      await new Promise<void>(resolve => {
        const t = setTimeout(resolve, waitMs);
        this.waiters.push(() => { clearTimeout(t); resolve(); });
      });
    }
    return connectorLastWords(this.text);
  }
  lastWordsNow(): string | undefined {
    return connectorLastWords(this.text);
  }
}

/** How long the gateway waits for a connector's status check. */
const STATUS_CHECK_TIMEOUT_MS = 3_000;

/** Order-independent fingerprint of a resolved env, for change detection only. */
function stableEnvKey(env: Record<string, string>): string {
  return JSON.stringify(Object.keys(env).sort().map(k => [k, env[k]]));
}

// ─── Manager ────────────────────────────────────────────────────────────────

const RESPAWN_DELAYS = [2000, 4000, 6000]; // backoff delays in ms
const MAX_RESPAWN_ATTEMPTS = 3;
// Upper bound on the MCP handshake. Generous because a just-installed server's
// first run can be slow (native module load, cold caches), but finite so a
// crashed child can't wedge the sequential boot loop forever.
const CONNECT_TIMEOUT_MS = 30_000;

/** Options for {@link IntegrationManager.startIntegration}. */
export interface StartIntegrationOptions {
  /**
   * When the queued start actually executes and the integration is ALREADY
   * running, keep the running instance (return its tools) instead of
   * restarting it. For opportunistic callers — boot restore, credential
   * arrival, crash respawn — whose config may be staler than whatever start
   * won the queue. An explicit start (add-integration, manual Start) omits
   * this and always wins by restarting.
   */
  skipIfRunning?: boolean;
}

/**
 * Gating fields only the gateway's own in-process tools may carry. A connector manifest that declares one has it removed:
 * `createsMandate` lets an approved call create a mandate (committed-mandate.ts), which no connector may claim.
 */
export function withoutBuiltinOnlyGating<T extends { createsMandate?: unknown } | null | undefined>(gating: T): T {
  if (gating && gating.createsMandate !== undefined) delete gating.createsMandate;
  return gating;
}

export class IntegrationManager {
  private running = new Map<string, RunningIntegration>();
  /**
   * The connector installs (npm) in flight. shutdown() ends them and waits: a gateway that stopped while npm was still
   * writing into integrations/trees/<tree> left npm running, orphaned, in a folder that its next user (a restart, a
   * clean-up) then raced.
   */
  private installs = new Set<InstallInFlight>();
  private shuttingDown = false;
  /** Set by a final shutdown (the process is ending); never reset. */
  private finalShutdown = false;
  /** In-process tool groups (see builtin-integration.ts) — kept apart from `running` on purpose. */
  private builtins = new Map<string, { def: BuiltinIntegration; tools: DiscoveredTool[] }>();
  private onToolsChanged: (() => void) | null = null;
  /**
   * Called when a persisted config was migrated to the manifest's command/args
   * (see `migrateNpxConfig`) so the caller can write the fix back to
   * `integrations.json` — the manager itself has no registry/persistence
   * handle, by design (mirrors `onToolsChanged`). Without a subscriber the
   * migration still takes effect for THIS start (the in-memory config is
   * still corrected before spawn); only the one-time persistence is skipped,
   * so every later start keeps re-migrating in memory, which is safe, if
   * redundant.
   */
  private onConfigMigrated: ((id: string, updates: Partial<IntegrationConfig>) => void) | null = null;
  /**
   * Per-integration operation queue. Start/stop for one id are serialized
   * through here; without it, a second start issued while the first is still
   * installing/handshaking sees `running.has(id) === false`, skips the stop,
   * and both children come up — last `running.set` wins, the loser's process
   * leaks, and the surviving GATING is whichever start happened to finish
   * last. That last-writer-wins gating is a fail-open: a permissive manifest
   * config can silently replace a stricter explicit one (observed as the
   * read-gate value-mismatch flake).
   */
  private opQueues = new Map<string, Promise<unknown>>();
  /** Why a connector that should run is not running: its last failed start or final crash. */
  private failures = new Map<string, ConnectorFailure>();

  /** The ids listed in the registry (http.ts owns it; this class has no handle, as with the other setters). */
  private registeredIds: (() => string[]) | null = null;

  constructor(private serviceCredentials: Map<string, Record<string, string>>) {}

  setRegisteredIds(read: () => string[]): void {
    this.registeredIds = read;
  }

  /** Listed on this gateway (activated once)? Undefined when nothing told this manager. */
  isRegistered(id: string): boolean | undefined {
    return this.registeredIds ? this.registeredIds().includes(id) : undefined;
  }

  /** Run `task` after every previously queued operation for `id` has settled. */
  private runExclusive<T>(id: string, task: () => Promise<T>): Promise<T> {
    const prev = this.opQueues.get(id) ?? Promise.resolve();
    const run = prev.then(task, task);
    // Store a settled-safe tail so one failed operation never wedges the queue.
    this.opQueues.set(id, run.then(() => undefined, () => undefined));
    return run;
  }

  /**
   * Register a callback invoked when the tool set changes
   * (integration started, stopped, or crashed).
   */
  setOnToolsChanged(cb: () => void): void {
    this.onToolsChanged = cb;
  }

  /**
   * Register a callback invoked when a persisted config is migrated off a
   * stale `npx` command to the current manifest's command/args (see
   * `migrateNpxConfig`). The caller is expected to persist `updates` against
   * `id` in `integrations.json` so the fix survives the next boot instead of
   * silently reapplying on every start.
   */
  setOnConfigMigrated(cb: (id: string, updates: Partial<IntegrationConfig>) => void): void {
    this.onConfigMigrated = cb;
  }

  /**
   * Is `npmPackage` present AND usable?
   *
   * The directory existing is not enough: an install that was interrupted
   * (timeout, Ctrl+C, antivirus lock) leaves the package directory behind
   * with no package.json and no bin shim. Treating that as "installed" made
   * every later start fail instantly on a missing binary, with no way to
   * self-repair — the user saw "Not running" and a Start button that did
   * nothing, forever. So we verify the manifest parses and its entry points
   * exist, and treat anything else as not-installed (and reinstallable).
   */
  private isUsableInstall(npmPackage: string, root: string = treeRoot()): boolean {
    const pkgDir = join(root, 'node_modules', ...npmPackage.split('/'));
    const pkgJson = join(pkgDir, 'package.json');
    if (!existsSync(pkgDir) || !existsSync(pkgJson)) return false;

    try {
      const pkg = JSON.parse(readFileSync(pkgJson, 'utf8')) as {
        name?: string;
        bin?: string | Record<string, string>;
        main?: string;
      };

      // A string bin is named after the package's last path segment.
      const defaultBinName = (pkg.name ?? npmPackage).split('/').pop() ?? '';
      const binMap: Record<string, string> = typeof pkg.bin === 'string'
        ? { [defaultBinName]: pkg.bin }
        : (pkg.bin ?? {});
      const binEntries = Object.entries(binMap);

      for (const [binName, target] of binEntries) {
        // 1. The package's own bin target must exist...
        if (!existsSync(join(pkgDir, target))) return false;
        // 2. ...AND so must the .bin shim npm links from it. The shim is what
        //    the integration is actually spawned through (config.command is
        //    resolved via PATH, which includes node_modules/.bin), so a missing
        //    shim — the archetypal half-finished install — means the spawn
        //    fails with ENOENT no matter how intact the package dir looks.
        if (!this.binShimExists(binName, root)) return false;
      }
      if (binEntries.length === 0 && pkg.main && !existsSync(join(pkgDir, pkg.main))) return false;
      return true;
    } catch {
      // Unparseable package.json — a truncated write. Reinstall.
      return false;
    }
  }

  /**
   * The installed version of `npmPackage`, or null if it isn't usably
   * installed at all (see `isUsableInstall`) or its package.json has no
   * parseable `version`. Never throws — an unreadable version is treated the
   * same as "not installed", which is the safe direction: it drives a
   * (re)install rather than a false "already pinned".
   */
  private readInstalledVersion(npmPackage: string, root: string = treeRoot()): string | null {
    if (!this.isUsableInstall(npmPackage, root)) return null;
    const pkgJson = join(root, 'node_modules', ...npmPackage.split('/'), 'package.json');
    try {
      const pkg = JSON.parse(readFileSync(pkgJson, 'utf8')) as { version?: string };
      return typeof pkg.version === 'string' ? pkg.version : null;
    } catch {
      return null;
    }
  }

  /**
   * Does the node_modules/.bin shim for `binName` exist? On Windows npm writes
   * `<name>`, `<name>.cmd`, and `<name>.ps1`; the .cmd variant is what actually
   * runs, so any of them present counts.
   */
  private binShimExists(binName: string, root: string = treeRoot()): boolean {
    if (!binName) return false;
    const candidates = process.platform === 'win32'
      ? [binName, `${binName}.cmd`, `${binName}.CMD`, `${binName}.ps1`]
      : [binName];
    return candidates.some(c => existsSync(join(root, 'node_modules', '.bin', c)));
  }

  /**
   * The exact version THIS gateway's CURRENTLY LOADED manifest pins
   * `config.npmPackage` to — or undefined when there's no npmPackage, no
   * manifest for this id, or the manifest's `npmPackage` no longer names the
   * same package as `config` (a manually re-pointed integration: nothing in
   * the manifest vouches for a version of config's actual package).
   *
   * Read fresh from `getManifest(config.id)` on every call, never from
   * anything persisted on `config` itself — manifests are reloaded fresh on
   * every boot, `integrations.json` is not, so this is what keeps the pin
   * from going stale the day after an integration was first activated. Used
   * both to decide the npm install/update (`ensureInstalled`) and to decide
   * whether a persisted `npx …` command must be refused/migrated
   * (`migrateNpxConfig`) — one definition of "pinned", so the two can't
   * disagree about which connectors it applies to.
   */
  private pinnedVersionFor(config: IntegrationConfig): string | undefined {
    if (!config.npmPackage) return undefined;
    const manifest = getManifest(config.id);
    return manifest?.npmPackage === config.npmPackage ? manifest.npmVersion : undefined;
  }

  /**
   * Install an npm package into the managed integrations directory if not
   * already present, and — when `config`'s manifest pins an exact
   * `npmVersion` for this same package — bring the installed copy to EXACTLY
   * that version, older or newer. Called automatically before spawning when
   * config.npmPackage is set.
   *
   * Asynchronous ON PURPOSE. This used to be execSync, which blocked the MCP
   * server's event loop for the entire install — the port stayed bound but
   * nothing was answered, so the control plane's /internal/manifests call
   * failed and the UI showed "Couldn't load integrations". Measured on clean
   * CI runners: ~3.6s (Linux), ~5.4s (macOS), ~14s (Windows), and far worse
   * on machines with real-time antivirus.
   */
  private async ensureInstalled(config: IntegrationConfig): Promise<void> {
    const npmPackage = config.npmPackage;
    if (!npmPackage) return;
    ensureIntegrationsDir();

    const pinnedVersion = this.pinnedVersionFor(config);

    if (OFFLINE_MODE) {
      // Never run npm — only verify what is already on disk. See OFFLINE_MODE
      // doc comment for why this refuses instead of attempting a fallback.
      const current = this.readInstalledVersion(npmPackage);
      if (pinnedVersion) {
        if (current === pinnedVersion) return;
        throw new Error(
          `${config.id}: connector ${npmPackage} version ${pinnedVersion} is not part of this installation ` +
          `(found ${current ?? 'nothing installed'} at ${INTEGRATIONS_DIR}; SUVEREN_OFFLINE=1 so no npm install was attempted).`,
        );
      }
      if (current !== null) return;
      throw new Error(
        `${config.id}: connector ${npmPackage} is not part of this installation ` +
        `(nothing installed at ${INTEGRATIONS_DIR}; SUVEREN_OFFLINE=1 so no npm install was attempted).`,
      );
    }

    if (pinnedVersion) {
      // Fast path: already at the pinned version, from the shipped lock as it is now. Deliberately outside the
      // lock — the common case (every subsequent start once pinned) must not
      // queue behind an unrelated install.
      if (this.readInstalledVersion(npmPackage) === pinnedVersion && this.treeOutdatedReason(npmPackage, pinnedVersion) === null) return;

      return withInstallLock(async () => {
        // Re-check inside the lock: a concurrent call (for this package or another one; an install from the lock
        // installs all of it) may have already brought the tree to the pin and the lock while this one waited.
        const current = this.readInstalledVersion(npmPackage);
        const outdated = current === pinnedVersion ? this.treeOutdatedReason(npmPackage, pinnedVersion) : null;
        if (current === pinnedVersion && outdated === null) return;
        console.error(
          outdated !== null
            ? `[IntegrationManager] ${npmPackage} ${pinnedVersion}: the installed connectors are not the shipped lock (${outdated}); reinstalling from the lock`
            : `[IntegrationManager] ${npmPackage} ${current ?? '(not installed)'} → ${pinnedVersion} (pinned by manifest)`,
        );
        // Only force-clean first when the on-disk copy is itself broken or
        // absent. A USABLE install that's merely the wrong version is left in
        // place for npm to update over — exactly how `npm install pkg@x.y.z`
        // normally works — so that if the install fails (offline, registry
        // hiccup), the previously-working version is still there on disk
        // afterward. It still won't be STARTED (the version check above would
        // still see it as the wrong version), which is the fail-closed half of
        // this: wrong-version-but-intact beats neither-version-at-all.
        const cleanFirst = !this.isUsableInstall(npmPackage);
        if (outdated === null) { await this.installNow(npmPackage, pinnedVersion, cleanFirst); return; }
        // The connector itself is at the pin; only packages in the tree differ from the lock. While the shipped-file check
        // only reports (ENFORCE_SHIPPED_FILE_CHECK), a failed reinstall (no network after an update) must not stop a
        // connector that ran before the update: it starts from the tree in use, and the next start tries again. Enforced, the
        // failure stops the start, as a failed version update does.
        try { await this.installNow(npmPackage, pinnedVersion, cleanFirst); } catch (err) {
          if (ENFORCE_SHIPPED_FILE_CHECK) throw err; // enforced: the old tree would be refused anyway
          console.error(
            `[IntegrationManager] ${npmPackage} ${pinnedVersion}: reinstalling from the lock failed, starting from the installed tree: ` +
            `${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });
    }

    // No pin (manually added integration, or a repointed package the
    // manifest no longer names) — unchanged legacy behaviour: install once,
    // then never touch it again on version grounds.
    if (this.isUsableInstall(npmPackage)) return;

    return withInstallLock(async () => {
      if (this.isUsableInstall(npmPackage)) return;
      await this.installNow(npmPackage);
    });
  }

  /**
   * Why the active tree must be installed again although `npmPackage` is at the pinned version, or null.
   *
   * The pinned version is not all a connector is: the shipped lock also fixes the version and hash of every package it
   * loads, and a gateway update can change those alone (a patched dependency, connector version unchanged). npm's record
   * in the tree says what was installed there; `treeDiffersFromLock` compares it with the lock this gateway ships now
   * (the whole tree: an install from the lock installs all of it). `installNow` accepts a fresh tree only when the same comparison passes, so a tree
   * it installed never counts as outdated again (no reinstall at every start). Nothing is hashed: two JSON files are read.
   *
   * Only when the shipped lock vouches for the pin: otherwise the install could not come from the lock at all, and the
   * version stays the only thing to compare (as before).
   */
  private treeOutdatedReason(npmPackage: string, pinnedVersion: string): string | null {
    if (lockRefusal(npmPackage, pinnedVersion) !== null) return null;
    return treeDiffersFromLock(treeRoot());
  }

  /**
   * The actual install. Callers MUST hold the install lock.
   *
   * `exactVersion`, when given, is a pin already validated as an exact semver
   * by the manifest loader (`isExactSemver`) — re-validated here anyway
   * because this method does not trust its caller's caller, and because the
   * version reaches a shell on Windows (see the package-name check below).
   *
   * `cleanFirst` (default true, i.e. today's behaviour for every caller
   * except a version-only pin correction): wipe any existing package
   * directory before installing. Needed for a genuinely broken/partial
   * install, where stale files can make the reinstall itself fail; skipped
   * for a USABLE install being corrected to a different pinned version, so a
   * failed update leaves the previously-working version on disk instead of
   * nothing at all.
   */
  private async installNow(npmPackage: string, exactVersion?: string, cleanFirst = true): Promise<void> {
    if (this.shuttingDown || this.finalShutdown) throw new Error(`Not installing ${npmPackage}: the gateway is shutting down.`);
    const willUseLock = exactVersion !== undefined && lockRefusal(npmPackage, exactVersion) === null;
    // An install from the lock goes into a fresh tree and never touches the one in use (connector-tree.ts).
    const pkgDir = join(treeRoot(), 'node_modules', ...npmPackage.split('/'));
    if (!willUseLock && cleanFirst && existsSync(pkgDir)) {
      console.error(`[IntegrationManager] Removing ${exactVersion ? 'outdated' : 'unusable'} install of ${npmPackage}`);
      try {
        rmSync(pkgDir, { recursive: true, force: true });
      } catch (err) {
        console.error(`[IntegrationManager] Could not clean ${pkgDir}:`, err);
      }
    }

    // npm is a batch script (npm.cmd) on Windows. Since the Node fix for
    // CVE-2024-27980, execFile refuses to spawn a .cmd without a shell and
    // throws EINVAL — which is exactly how the first async attempt failed on
    // windows-latest. So we run npm THROUGH a shell on Windows. That means the
    // package name reaches a command line, so validate it against the npm
    // package-name grammar first and refuse anything with shell metacharacters.
    if (!/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(npmPackage)) {
      throw new Error(`Refusing to install unsafe package name: ${JSON.stringify(npmPackage)}`);
    }
    if (exactVersion !== undefined && !isExactSemver(exactVersion)) {
      throw new Error(`Refusing to install ${npmPackage} at unsafe/non-exact version spec: ${JSON.stringify(exactVersion)}`);
    }

    const spec = exactVersion ? `${npmPackage}@${exactVersion}` : npmPackage;
    // From the lockfile that ships with the gateway, scripts off (connector-install.ts). Only a development stack
    // that runs its own connector (SUVEREN_ALLOW_CUSTOM_CONNECTORS=1) may still ask npm to resolve a bare name.
    const fromLock = exactVersion !== undefined && lockRefusal(npmPackage, exactVersion) === null;
    if (!fromLock && !customConnectorsAllowed()) {
      const why = exactVersion === undefined ? 'it is not pinned by a shipped manifest' : lockRefusal(npmPackage, exactVersion);
      throw new Error(`Refusing to install ${spec}: ${why}. Connectors install only from the lockfile that ships with the gateway.`);
    }
    const tree = fromLock ? newTree(INTEGRATIONS_DIR) : null;
    const installRoot = tree ? tree.root : INTEGRATIONS_DIR;
    if (tree) placeLock(tree.root);
    console.error(`[IntegrationManager] Installing ${spec}${fromLock ? ' from the shipped lockfile' : ''}...`);
    const startedAt = Date.now();
    const isWin = process.platform === 'win32';
    // npm sees the connector allowlist plus its own npm_config_* settings, not the gateway's secrets; scripts stay off even if a flag is lost.
    const npmEnv = npmInstallEnv(process.env);
    const npmArgs = fromLock
      ? ['ci', '--ignore-scripts', '--no-fund', '--no-audit', '--loglevel', 'http']
      // `--loglevel http`: one line per request, so a working install shows progress to the watch below.
      : ['install', '--ignore-scripts', '--no-fund', '--no-audit', '--loglevel', 'http', spec];

    const inFlight: { entry?: InstallInFlight } = {};
    try {
    await new Promise<void>((resolve, reject) => {
      let exited!: () => void;
      const done = new Promise<void>(r => { exited = r; });
      const child = execFile(
        'npm',
        npmArgs,
        {
          cwd: installRoot,
          env: npmEnv,
          // Windows: a shell so cmd.exe finds npm.cmd (see EINVAL note above).
          // POSIX: no shell — npm is a normal executable and keeping shell off
          // means the validated package spec is still passed as a bare argv.
          shell: isWin,
          // No TOTAL timeout: a slow install on a machine with antivirus is not
          // an error, and killing it midway is what created broken installs in
          // the first place. An INACTIVITY limit instead (below): it ends only an
          // install that shows no progress at all (a dead network).
          maxBuffer: 10 * 1024 * 1024,
          windowsHide: true,
        },
        (err, _stdout, stderr) => {
          watch.stop();
          if (inFlight.entry) this.installs.delete(inFlight.entry);
          exited();
          if (inFlight.entry?.endedByShutdown) {
            reject(new Error(`Installing ${spec} was stopped because the gateway is shutting down. Nothing was activated.`));
            return;
          }
          if (stalled) return;
          if (err) {
            const tail = stderr ? stderr.trim().slice(-2000) : '';
            reject(new Error(`Failed to install ${spec}: ${err.message}${tail ? ` — ${tail}` : ''}`));
            return;
          }
          resolve();
        },
      );
      inFlight.entry = { child, done, endedByShutdown: false };
      this.installs.add(inFlight.entry);
      let stalled = false;
      const modules = join(installRoot, 'node_modules');
      const limit = npmInstallIdleMs();
      const watch = watchInactivity({
        limitMs: limit,
        probe: () => { try { return statSync(modules).mtimeMs; } catch { return null; } },
        onIdle: () => {
          stalled = true;
          child.kill();
          reject(new Error(
            `Installing ${spec} made no progress for ${Math.round(limit / 60_000)} minute(s), so it was stopped. ` +
            'The network may be down or npm unreachable. Nothing was activated; try again when the connection is back.',
          ));
        },
      });
      child.stdout?.on('data', () => watch.touch());
      child.stderr?.on('data', () => watch.touch());
      child.on('error', err => { watch.stop(); if (inFlight.entry) this.installs.delete(inFlight.entry); exited(); reject(new Error(`Failed to run npm for ${spec}: ${err.message}`)); });
    });
    } catch (err) {
      // An install that shutdown ended never activates a tree; npm has exited, so the half-written tree can go now.
      if (inFlight.entry?.endedByShutdown && tree) this.discardTree(tree.root);
      throw err;
    }

    if (tree) {
      // The same comparison the next start makes (treeOutdatedReason): a tree accepted here is never reinstalled for it.
      const diff = installedDiffersFromLock(tree.root) ?? treeDiffersFromLock(tree.root);
      if (diff) { this.discardTree(tree.root); throw new Error(`Installed ${spec} but the result does not match the shipped lockfile: ${diff}.`); }
    }
    if (!this.isUsableInstall(npmPackage, installRoot)) {
      if (tree) this.discardTree(tree.root);
      throw new Error(
        `Installed ${spec} but it is not usable — package.json or its bin target is missing. ` +
        `Check ${installRoot} for a partial install.`,
      );
    }
    if (exactVersion !== undefined) {
      const installed = this.readInstalledVersion(npmPackage, installRoot);
      if (installed !== exactVersion) {
        if (tree) this.discardTree(tree.root);
        throw new Error(
          `Installed ${npmPackage} but got version ${installed ?? 'unknown'}, expected the pinned ${exactVersion}.`,
        );
      }
    }
    // Checked: from now on new starts use this tree. Running connectors stay in the tree they started in.
    if (tree) switchTo(INTEGRATIONS_DIR, tree.name);
    console.error(`[IntegrationManager] Installed ${spec} (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
    if (tree) void this.restartChangedConnectors();
  }

  /** A tree that failed its checks was never active; remove it now (nothing runs from it). */
  private discardTree(root: string): void {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* removed with the other old trees at the next start */ }
  }

  /**
   * After a switch to a new tree: restart only the running connectors whose package differs from what the active tree
   * holds: another version (their manifest pin changed), or the same version with another package below it (the shipped
   * lock changed). The others keep running untouched.
   */
  private async restartChangedConnectors(): Promise<void> {
    const root = treeRoot();
    for (const [id, entry] of [...this.running.entries()]) {
      const pkg = entry.config.npmPackage;
      if (!pkg || entry.startedVersion === undefined) continue;
      const now = this.readInstalledVersion(pkg, root);
      if (now === null) continue;
      if (now !== entry.startedVersion) {
        console.error(`[IntegrationManager] ${id}: ${pkg} ${entry.startedVersion} → ${now} — restarting it from the new install`);
      } else {
        const changed = entry.startedRoot === undefined || entry.startedRoot === root ? null : closureChanged(entry.startedRoot, root, pkg);
        if (changed === null) continue;
        console.error(`[IntegrationManager] ${id}: ${pkg} ${now}: ${changed} in the new install — restarting it from there`);
      }
      try { await this.startIntegration(entry.config); } catch (err) { console.error(`[IntegrationManager] ${id}: restart failed:`, err); }
    }
  }

  /**
   * Connect a client to its transport, but never wait indefinitely. Resolves
   * on a successful handshake; rejects if the transport errors (child crash /
   * spawn failure) or the handshake exceeds CONNECT_TIMEOUT_MS. On failure the
   * transport is closed so the child process can't linger.
   */
  private async connectWithGuard(
    client: Client,
    transport: ConnectorTransport,
    config: IntegrationConfig,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;

    const guard = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        if (settled) return;
        reject(new Error(
          `Timed out after ${CONNECT_TIMEOUT_MS}ms connecting to ${config.id} ` +
          `(${config.command} ${config.args.join(' ')}) — the downstream server ` +
          `did not complete the MCP handshake. It may have crashed on startup.`,
        ));
      }, CONNECT_TIMEOUT_MS);

      // If the child dies mid-handshake, the transport emits an error instead
      // of the connect promise ever resolving. Surface it as a rejection.
      transport.onerror = err => {
        if (settled) return;
        reject(new Error(`Transport error while connecting to ${config.id}: ${err.message}`));
      };
    });

    try {
      await Promise.race([client.connect(transport), guard]);
    } catch (err) {
      // Ensure the child is torn down on a failed/timed-out connect.
      try { await transport.close(); } catch { /* already gone */ }
      throw err;
    } finally {
      settled = true;
      if (timer) clearTimeout(timer);
      // Hand the crash watcher back over now that startup is done.
      transport.onerror = undefined;
    }
  }

  /**
   * Start a downstream MCP server integration.
   * Installs npm package on-demand if needed, resolves envKeys,
   * spawns the process, connects as MCP client, and discovers tools.
   *
   * Serialized per id: a start issued while another start/stop for the same
   * id is in flight waits for it, then applies its own semantics (restart, or
   * keep-if-running with `skipIfRunning`). See `opQueues`.
   */
  async startIntegration(
    config: IntegrationConfig,
    opts: StartIntegrationOptions = {},
  ): Promise<DiscoveredTool[]> {
    return this.runExclusive(config.id, async () => {
      try {
        const tools = await this.startIntegrationLocked(config, opts);
        this.failures.delete(config.id);
        return tools;
      } catch (err) {
        // Held back by the mode is `paused`, not a failure (see IntegrationStatus.paused).
        if (!this.modeBlock(config.id)) {
          this.failures.set(config.id, err instanceof ConnectorStartError
            ? { error: err.sentence, ...(err.connectorSays ? { problem: err.connectorSays } : {}) }
            : { error: err instanceof Error ? err.message : String(err) });
        }
        throw err;
      }
    });
  }

  private async startIntegrationLocked(
    config: IntegrationConfig,
    opts: StartIntegrationOptions,
  ): Promise<DiscoveredTool[]> {
    // A gateway-internal vault slot (the reading key 'e2eKey', ...) is never a connector (reserved-credentials.ts).
    if (isReservedCredentialName(config.id)) throw new Error(`${config.id}: this name is reserved for the gateway itself and cannot be a connector.`);
    // A company's connector: the folder is checked again right before every start (company-connectors.ts).
    const companyRefusal = await companyStartRefusal(config.id);
    if (companyRefusal) {
      if (this.running.has(config.id)) await this.stopIntegrationLocked(config.id);
      throw new Error(companyRefusal);
    }
    const existing = this.running.get(config.id);
    if (existing) {
      if (opts.skipIfRunning) return existing.tools;
      // Stop directly (not via the public queued method — that would deadlock
      // behind this very operation).
      await this.stopIntegrationLocked(config.id);
    }

    // Simulation mode: an integration whose CURRENT mode is not simulated is
    // not started at all — including one with no manifest at all (getManifest
    // returns undefined, which connectorCurrentlySimulated treats as "not
    // simulated"), and including one whose manifest DOES declare a simulated
    // mode but is currently SET to a real one (ERP's mode=live, CRM's
    // upcoming equivalent) — that must be refused exactly like a connector
    // with no simulation capability at all; real systems are off in
    // simulation mode, by current setting, not by capability. This is the
    // primary enforcement point; tool-proxy.ts refuses calls too (defence in
    // depth), in case some future path ever starts an integration without
    // going through here. Uses `isSimulationSafe` (below) so this decision
    // and the status/call-time ones can never disagree.
    const blocked = this.modeBlock(config.id);
    if (blocked === 'simulation') throw new Error(`${config.id}: ${SIMULATION_BLOCK_REASON}`);
    if (blocked === 'production') throw new Error(`${config.id}: ${PRODUCTION_BLOCK_REASON}`);

    // Install (or update to the manifest-pinned version) npm package on-demand
    // if specified. Throws — and the integration does not start — if the
    // manifest pins a version and bringing the install to it fails: running
    // whatever version happens to be on disk instead would be exactly the
    // "run a version nobody here vouches for" failure this feature exists to
    // prevent.
    // The tree is read ONCE here, after the install may have switched it, and used for the file check, the PATH and the
    // command that is spawned: reading the pointer again could name another tree than the one that was checked.
    let startRoot = treeRoot();
    if (config.npmPackage) {
      await this.ensureInstalled(config);
      startRoot = treeRoot();
    }

    // A pinned connector's spawn command must come from the CURRENT manifest,
    // never a persisted copy that may predate the pin. This was the actual
    // bug behind the first version of this feature: deploy-github's manifest
    // moved from `npx -y @humanagencyp/deploy-mcp@latest` to the installed
    // `deploy-mcp` bin + an exact `npmVersion` pin, but EXISTING installs kept
    // their old registry entry forever — ensureInstalled correctly updated
    // the on-disk package to the pin, and then the spawn below ran the old
    // persisted `npx …@latest` anyway, fetching unvetted "latest" on every
    // single start regardless of what had just been installed.
    //
    // Only migrate when the persisted command is EXACTLY `npx`: that is the
    // one shape the old `npx -y pkg@latest` pattern used, and it is safe to
    // replace wholesale with the manifest's own command/args. Anything else
    // (e.g. mollie's `mcp-remote` with manifest-declared args containing a
    // `${MOLLIE_ACCESS_TOKEN}` template, interpolated from vault credentials
    // at spawn time) is already the manifest's own shape — not a leftover
    // `npx` invocation — and must be left alone.
    const pinnedVersion = this.pinnedVersionFor(config);
    if (pinnedVersion && config.command === 'npx') {
      const manifest = getManifest(config.id)!; // pinnedVersionFor already confirmed this exists and matches npmPackage
      const migrated: Pick<IntegrationConfig, 'command' | 'args' | 'env'> = {
        command: manifest.mcp.command,
        args: manifest.mcp.args,
        env: manifest.mcp.env ?? config.env,
      };
      console.error(
        `[IntegrationManager] ${config.id}: command migrated to manifest (was npx ${config.args.join(' ')})`,
      );
      config = { ...config, ...migrated };
      // Let the caller (http.ts owns the registry; this class deliberately
      // does not — see `onConfigMigrated`'s doc comment) persist the fix so
      // integrations.json stops disagreeing with the manifest from here on.
      this.onConfigMigrated?.(config.id, migrated);
    }

    // Defense in depth, independent of the migration above: whatever the
    // config says at this point, a PINNED connector must never actually be
    // spawned via npx — that would silently ignore the installed, pinned
    // version and fetch the package fresh (possibly "latest") on every start,
    // which is exactly the failure this whole feature exists to prevent. The
    // only way to reach this with `pinnedVersion` set is a manifest that
    // itself still declares `npx` as its `mcp.command` — shipped manifests
    // can't (manifest-npm-pin.test.ts lints it), but nothing stops a
    // third-party one from trying.
    if (pinnedVersion && config.command === 'npx') {
      throw new Error(
        `${config.id}: refusing to spawn a pinned connector ("${config.npmPackage}"@${pinnedVersion}) via npx — ` +
        `this would ignore the pinned local install and fetch the package fresh on every start. ` +
        `The manifest's mcp.command must name the installed binary, not "npx".`,
      );
    }

    // The shipped connector's files must be the shipped ones, checked at every start and enforced (shipped-files.ts). Run
    // after the command migration above, so the command that is checked is the one that starts. `entry` is the connector's
    // own file in the checked tree: it is started through the loader (connector-runner.ts), credentials on a pipe.
    let checkedCommand: string | undefined;
    let checkedEntry: string | undefined;
    if (config.npmPackage) {
      const shipped = await checkShippedProgramForStart({ npmPackage: config.npmPackage, binName: config.command }, startRoot);
      if (shipped.reason) throw new Error(`${config.id}: ${shipped.reason}`);
      checkedCommand = shipped.command;
      checkedEntry = shipped.entry;
      // A shipped connector always starts by its own checked file through the loader. One whose command names none of its
      // own bins would start the old way, with its credentials in its environment: refused instead of a silent downgrade.
      if (shipped.shipped && !checkedEntry) {
        throw new Error(`${config.id}: the command "${config.command}" is not a program of ${config.npmPackage}; a shipped connector starts only by its own checked file.`);
      }
    }

    // Resolve environment variables from vault references
    const env = this.resolveEnvKeys(config);
    // A1-2: no setting the person gave may point into the gateway's data folder (vault copy, journal, databases).
    refuseDataFolderPaths(config.name || config.id, env, DEFAULT_DATA_DIR);
    const credentialEnv = stableEnvKey(env);

    // Normalize the mode env var to the literal "simulation" string. The
    // guard above already refused this start unless the connector's CURRENT
    // setting resolves to simulated, so this is no longer overriding a
    // disagreeing "live" setting — it only canonicalizes whatever got it
    // here (mixed case, surrounding whitespace, or the field simply being
    // unset and relying on `simulation.default`), so the spawned process
    // always sees the gateway's own canonical value rather than whatever is
    // literally on file.
    if (isSimulationMode()) {
      const manifest = getManifest(config.id);
      const simDecl = manifest?.simulation;
      if (simDecl) {
        const envVar = Object.entries(manifest!.credentials.envMapping)
          .find(([, credKey]) => credKey === simDecl.field)?.[0];
        if (envVar) env[envVar] = 'simulation';
      }
    }

    // A credential never goes onto a command line: `ps` shows every argument to anything that can list
    // processes. The manifest may name it as `${VAR}` in an argument (mcp-remote's header "Authorization: Bearer
    // ${MOLLIE_ACCESS_TOKEN}"); the connector reads that placeholder from ITS OWN environment (mcp-remote does),
    // so the spawned command line keeps the placeholder as written. The gateway fills the placeholder only to
    // check the credential against the remote before starting (below) — never into what it spawns.
    // Falls back only to the connector's inherited allowlist, never the full process env — a manifest arg must
    // not be able to name a gateway secret.
    const inherited = inheritedConnectorEnv(process.env, getManifest(config.id)?.mcp.passEnv);
    const interpolate = (s: string): string =>
      s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name) => env[name] ?? inherited[name] ?? '');
    const checkedArgs = config.args.map(interpolate);

    // A remote connector whose credential the remote rejects must not be
    // spawned: mcp-remote answers a 401 by opening the system browser on the
    // remote's login page (see remote-auth-preflight.ts). Fail here, named.
    const remote = remotePreflightTarget(config.command, checkedArgs);
    if (remote) {
      const verdict = await preflightRemoteAuth(remote);
      if (!verdict.ok) throw new Error(`${config.id}: ${verdict.reason}`);
    }

    // Create stdio transport (spawns child process)
    // PATH includes ~/.suveren/integrations/node_modules/.bin for on-demand installed packages.
    // HAP_DATA_DIR is the contract sub-MCPs (crm, records, linkedin) read — they are
    // HAP-tier reference integrations and don't know about the Suveren brand. We translate
    // our internal SUVEREN_DATA_DIR to HAP_DATA_DIR here so all sub-MCPs write their
    // SQLite DBs to the same directory the gateway uses — critical in docker where
    // HOME=/root but the mounted volume is /app/data.
    // Only an allowlist of the gateway's environment — never its own
    // secrets (connector-env.ts). The allowlist includes
    // NODE_EXTRA_CA_CERTS, which is how a saved `--ca-file` reaches an
    // integration: bundle/server.js sets it on THIS process before the MCP
    // server starts, and Node reads it only at process start.
    const baseEnv: Record<string, string> = {
      ...inherited,
      PATH: buildPath(startRoot),
      HAP_DATA_DIR: DEFAULT_DATA_DIR,
      ...(config.env ?? {}),
      // A company connector's home is its own folder (IT's, and covered by its fingerprint): Node looks for modules in
      // ~/.node_modules and ~/.node_libraries, which must not be the person's.
      ...(companyHomeFor(config.id) ? { HOME: companyHomeFor(config.id)!, USERPROFILE: companyHomeFor(config.id)! } : {}),
    };
    // A shipped connector (its file checked above) gets its credentials over a pipe, never in its environment, which any
    // same-user process can read with `ps eww` or /proc/<pid>/environ (connector-runner.ts). Every other connector (a
    // custom or company one, not necessarily a Node program) still gets them in its environment: stated in docs/security.md.
    let transport: ConnectorTransport;
    if (checkedEntry) {
      const run = connectorRunnerCommand(checkedEntry, config.args);
      transport = new PipedStdioTransport({
        command: run.command,
        args: run.args,
        // Nothing of `env` here: a credential name the manifest also sets statically must not sit in the environment.
        env: Object.fromEntries(Object.entries(baseEnv).filter(([k]) => !(k in env))),
        secrets: env,
        // The SDK default (10 MiB) closes the connection on a document reply of about 5 MiB or more — see attachment-limits.ts.
        maxBufferSize: CONNECTOR_STDIO_MAX_BUFFER_BYTES,
      });
    } else {
      transport = new StdioClientTransport({
        // The file that was checked, by its full path: never a name looked up on PATH or in the current folder.
        command: checkedCommand ?? config.command,
        args: config.args,
        maxBufferSize: CONNECTOR_STDIO_MAX_BUFFER_BYTES,
        // Piped, not inherited: the gateway keeps the tail to show the
        // connector's own last words if it stops (forwarded to the gateway's
        // error output unchanged below, so the logs read as before).
        stderr: 'pipe',
        env: { ...baseEnv, ...env },
      });
    }

    const stderrTail = new StderrTail();
    const stderr = transport.stderr;
    if (stderr) {
      stderr.on('data', (chunk: Buffer | string) => {
        process.stderr.write(chunk);
        stderrTail.push(chunk);
      });
      stderr.on('end', () => stderrTail.end());
      stderr.on('close', () => stderrTail.end());
    } else {
      stderrTail.end();
    }

    // Create MCP client
    const client = new Client(
      { name: 'suveren-gateway', version: '0.1.0' },
      { capabilities: {} },
    );

    // A downstream that dies DURING the handshake (e.g. the Windows EPIPE
    // crash in @modelcontextprotocol/sdk's stdio server transport) can leave
    // client.connect() awaiting forever. Because the boot loop starts
    // integrations sequentially, one wedged connect blocks every integration
    // after it — the user sees the first stuck on "Starting" and the rest
    // permanently "Not running". Reject on transport error or timeout so the
    // loop can move on and report a real failure.
    try {
      await this.connectWithGuard(client, transport, config);
    } catch (err) {
      const said = await stderrTail.lastWords();
      // The process ended before the handshake finished: say so plainly instead
      // of the SDK's "MCP error -32000: Connection closed".
      if (err instanceof McpError && err.code === ErrorCode.ConnectionClosed) {
        throw new ConnectorStartError(`${config.name} stopped while starting.`, said);
      }
      throw new ConnectorStartError(err instanceof Error ? err.message : String(err), said);
    }
    console.error(`[IntegrationManager] Connected to ${config.id} (${config.command} ${config.args.join(' ')})`);

    // Discover tools and resolve gating. The manifest's own `toolGating` is
    // the sole source now: hap-core 0.12 dropped `AgentProfile.toolGating`
    // (it was never a protocol concept — see tool-gating-types.ts), and no
    // profile on the live index.json (hap-profiles/index.json) carried one
    // anyway — only superseded 0.3 profile files did.
    const toolsResult = await client.listTools();
    const profileGating = config.toolGating ?? null;
    const statusTool = getManifest(config.id)?.status?.tool;

    // G5: count first, before any per-tool work. A connector that offers more tools than the limit is refused.
    const tooMany = refuseToolCount((toolsResult.tools ?? []).length);
    if (tooMany) throw new Error(`Connector "${config.id}" is refused: ${tooMany}.`);
    const tools: DiscoveredTool[] = (toolsResult.tools ?? []).filter(tool => {
      // A tool whose name or schema cannot be offered safely is left out (connector-limits.ts `refuseTool`).
      const why = refuseTool({ originalName: tool.name, integrationId: config.id, inputSchema: tool.inputSchema });
      if (why) console.error(`[IntegrationManager] Not offering ${config.id} tool: ${why}`);
      return !why;
    }).map(tool => {
      const gating = this.resolveToolGating(config.profile, profileGating, tool.name);
      withoutBuiltinOnlyGating(gating);

      // A downstream schema otherwise reaches the agent verbatim, so a
      // connector can offer a control-bypassing argument and we would pass it
      // straight on. Anything the manifest blocks is removed here, before the
      // agent ever sees it exists.
      let inputSchema = withoutBlockedArgs(
        (tool.inputSchema ?? {}) as Record<string, unknown>,
        [...(gating?.blockedArgs ?? []), ...Object.keys(gating?.injectArgs ?? {}), ...Object.keys(gating?.settingArgs ?? {})],
      );
      // AU10 — every non-read, non-disabled connector tool offers `_source`
      // (doc/au10-request-context.md §1), regardless of the mandate's
      // current commitment mode (that can change after tools/list).
      if (gating && gating.category !== 'read' && gating.category !== 'disabled') {
        inputSchema = withSourceLink(inputSchema);
      }
      // Documents/inserts by reference — narrows (or adds) the attachments/
      // insert argument schema to {connector, kind, id} pointers only, so
      // the AI is never OFFERED a bytes/typed-value field in the first
      // place (attachment-reference.ts; the runtime shape check in
      // tool-proxy.ts is the second, independent refusal).
      inputSchema = withAttachmentAndInsertSchema(inputSchema, gating ?? undefined);

      return {
        originalName: tool.name,
        namespacedName: `${config.id}__${tool.name}`,
        integrationId: config.id,
        description: tool.description ?? '',
        inputSchema,
        outputSchema: tool.outputSchema as Record<string, unknown> | undefined,
        // A connector's own `internal: true` override (tool-gating-types.ts
        // `ProfileToolGatingEntry.internal`) — same meaning and enforcement
        // as a built-in's `BuiltinTool.internal` above: never registered
        // with the MCP server (index.ts), never callable directly
        // (tool-proxy.ts); only the gateway's own code (e.g. a document
        // preview read — preview.ts) calls it, via `callTool` directly.
        // The manifest's status check is the gateway's own call, never the
        // AI's — internal even if a manifest forgot to say so (the loader
        // refuses such a manifest; this is the second, independent guard).
        ...(gating?.internal || tool.name === statusTool ? { internal: true } : {}),
        gating,
      };
    }).filter(tool => {
      // Now that the gating is known: a tool that acts and offers an argument name the gateway does not accept for one
      // is left out too (connector-limits.ts `refuseTool`, security review 2026-12, 5a). The AI never calls an internal tool.
      if (tool.internal) return true;
      const why = refuseTool(tool);
      if (why) console.error(`[IntegrationManager] Not offering ${config.id} tool: ${why}`);
      return !why;
    });

    console.error(`[IntegrationManager] Discovered ${tools.length} tools from ${config.id}`);

    const entry: RunningIntegration = {
      config,
      client,
      transport,
      tools,
      respawnAttempts: 0,
      credentialEnv,
      stderrTail,
      statusCheckedAt: 0,
      startedVersion: config.npmPackage ? (this.readInstalledVersion(config.npmPackage, startRoot) ?? undefined) : undefined,
      startedRoot: config.npmPackage ? startRoot : undefined,
    };
    this.running.set(config.id, entry);
    // Ask the connector at once whether it can work, so the card never shows
    // a plain "Running" for a connector that already knows it cannot.
    await this.checkStatus(entry);

    // Watch for crashes. Guard on transport identity: only the CURRENT
    // entry's transport may trigger crash handling — a replaced or stopped
    // child closing later must never tear down (or respawn over) its
    // successor.
    transport.onclose = () => {
      if (this.running.get(config.id)?.transport !== transport) return;
      console.error(`[IntegrationManager] Transport closed for ${config.id}`);
      this.handleCrash(config.id);
    };

    this.onToolsChanged?.();
    return tools;
  }

  /**
   * Stop a running integration, closing its transport and removing its tools.
   *
   * Serialized per id: a stop issued while a start is in flight waits and
   * then stops the just-started instance, instead of silently doing nothing
   * because the entry wasn't in `running` yet.
   */
  async stopIntegration(id: string): Promise<void> {
    return this.runExclusive(id, () => this.stopIntegrationLocked(id));
  }

  private async stopIntegrationLocked(id: string): Promise<void> {
    // A deliberate stop (or a removal) ends whatever failure was showing.
    this.failures.delete(id);
    const entry = this.running.get(id);
    if (!entry) return;

    // Prevent crash handler from firing during intentional stop
    entry.transport.onclose = undefined;

    try {
      await entry.client.close();
    } catch {
      // Transport may already be closed
    }

    this.running.delete(id);
    console.error(`[IntegrationManager] Stopped ${id}`);
    this.onToolsChanged?.();
  }

  /**
   * Register an in-process tool group (see builtin-integration.ts). Its tools are
   * listed, gated and executed through the same path as a connector's; only the
   * final call runs `handler` instead of a child MCP client. Refused when the id
   * is unusable or already taken, so a built-in can never shadow a connector.
   */
  registerBuiltin(def: BuiltinIntegration): void {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(def.id) || def.id.includes('__')) {
      throw new Error(`Built-in integration id "${def.id}" must be lowercase letters, digits and '-'.`);
    }
    if (this.builtins.has(def.id) || this.running.has(def.id) || getManifest(def.id)) {
      throw new Error(`Built-in integration id "${def.id}" is already in use.`);
    }
    const names = new Set<string>();
    const tools: DiscoveredTool[] = def.tools.map(tool => {
      if (names.has(tool.name)) throw new Error(`Built-in "${def.id}": tool "${tool.name}" is declared twice.`);
      names.add(tool.name);
      const gating = this.resolveToolGating(def.profile, def.toolGating, tool.name);
      return {
        originalName: tool.name,
        namespacedName: `${def.id}__${tool.name}`,
        integrationId: def.id,
        description: tool.description,
        inputSchema: withoutBlockedArgs(tool.inputSchema, gating?.blockedArgs),
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        ...(tool.internal ? { internal: true } : {}),
        ...(tool.simulationOnly ? { simulationOnly: true } : {}),
        gating,
      };
    });
    this.builtins.set(def.id, { def, tools });
    console.error(`[IntegrationManager] Built-in ${def.id}: ${tools.length} tool(s) under profile ${def.profile}`);
    this.onToolsChanged?.();
  }

  /** The built-in groups, for the mandate picker — never part of the connector status list. */
  getBuiltins(): BuiltinStatus[] {
    return Array.from(this.builtins.values()).map(({ def }) => ({
      id: def.id,
      name: def.name,
      description: def.description ?? '',
      profile: def.profile,
      ...(def.intentHint ? { intentHint: def.intentHint } : {}),
      available: !def.simulationOnly || isSimulationMode(),
    }));
  }

  /**
   * What the approval screen needs to show a proposal for each tool: its argument
   * schema (labels from the descriptions) and the optional approvalView hints.
   * Keyed by the namespaced tool name a proposal carries.
   */
  getToolDisplay(): Record<string, {
    inputSchema: Record<string, unknown>;
    approvalView?: import('./integration-registry').ApprovalView;
    /** Arguments sent but not sealed (manifest `nonContentArgs`) — shown apart on the card. */
    nonContentArgs?: string[];
    executionMapping?: Record<string, import('./tool-gating-types').ExecutionMappingValue>;
    /** UI spec §15.2/§15.3 — the manifest's `display.aiText`, the name of
     *  this tool's own argument that is AI-authored text. */
    aiTextArg?: string;
  }> {
    const out: ReturnType<IntegrationManager['getToolDisplay']> = {};
    for (const t of this.getAllTools()) {
      const mapping = t.gating?.executionMapping;
      const approvalView = withSettingLabels(t.gating?.approvalView, t.gating?.settingArgs, getManifest(t.integrationId)?.credentials?.fields, t.inputSchema);
      out[t.namespacedName] = {
        inputSchema: t.inputSchema,
        ...(approvalView ? { approvalView } : {}),
        ...(t.gating?.nonContentArgs?.length ? { nonContentArgs: t.gating.nonContentArgs } : {}),
        // UI spec §14.1 — which sent values the signed ticket also carries
        // (arg → executionContext field), for the "in the ticket" tag.
        ...(mapping && Object.keys(mapping).length > 0 ? { executionMapping: mapping } : {}),
        ...(t.gating?.aiTextArg ? { aiTextArg: t.gating.aiTextArg } : {}),
      };
    }
    return out;
  }

  /** Whether `id` names a built-in (in-process) integration. */
  isBuiltin(id: string): boolean {
    return this.builtins.has(id);
  }

  /**
   * Names only, for the UI's labels ("Report written", system "Reports"):
   * id, display name and per-tool action labels. Kept apart from the
   * connector manifests so a built-in never shows up as a connector card.
   */
  getBuiltinLabels(): Array<{ id: string; name: string; toolGating: { overrides: Record<string, { actionLabel?: string }> } }> {
    return [...this.builtins.values()].map(({ def }) => {
      const overrides: Record<string, { actionLabel?: string }> = {};
      for (const [tool, o] of Object.entries((def.toolGating as { overrides?: Record<string, unknown> })?.overrides ?? {})) {
        const label = (o as { actionLabel?: unknown } | null)?.actionLabel;
        if (typeof label === 'string') overrides[tool] = { actionLabel: label };
      }
      return { id: def.id, name: def.name, toolGating: { overrides } };
    });
  }

  /** A built-in that declares `alwaysListed` (see builtin-integration.ts). */
  builtinAlwaysListed(id: string): boolean {
    return this.builtins.get(id)?.def.alwaysListed === true;
  }

  /** A built-in whose answers are evidence: no gateway note may be appended to them. */
  builtinEvidenceOnly(id: string): boolean {
    return this.builtins.get(id)?.def.evidenceOnly === true;
  }

  /**
   * Whether `id` may run while simulation mode is on: a built-in that
   * declares `simulation: true`, or a connector whose CURRENT setting (the
   * credential/setting field its manifest's `simulation.field` names,
   * defaulting per `simulation.default` when unset) resolves to simulated —
   * NOT merely a connector whose manifest supports a simulated mode at all.
   * A connector set to a real mode (e.g. ERP's `mode=live`) is refused here
   * exactly like one with no simulation capability at all.
   *
   * Reads `serviceCredentials` directly, keyed by `id` — the same convention
   * `resolveEnvKeys`'s manifest-mapping fallback and `getServiceCredentials`
   * already rely on: a connector's OWN credential fields (mode, liveAdapter,
   * …) are pushed to this gateway under its own id (control-plane's
   * `pushServiceCredentials(id, fields)`), never a shared/other service id.
   */
  /**
   * Why this connector may not run in the gateway's CURRENT mode, or undefined.
   * Two worlds, never mixed (maintainer, 2026-11-05):
   * - simulation mode on  → only simulation-safe connectors ('simulation' = a
   *   real system is blocked);
   * - simulation mode off → no connector whose current setting is simulated
   *   ('production' = a simulated connector is blocked). Built-ins are the
   *   gateway's own tools, not simulated data; `simulationOnly` ones are
   *   already unavailable outside simulation mode.
   * The one decision start, status and every call use, so they never disagree.
   * While the vault is locked a connector's settings are not known yet and it
   * reads as its manifest default (simulated) → it waits; the post-unlock
   * sweep starts it with its real settings.
   */
  modeBlock(id: string): 'simulation' | 'production' | undefined {
    if (isSimulationMode()) return this.isSimulationSafe(id) ? undefined : 'simulation';
    if (this.builtins.has(id)) return undefined;
    return connectorCurrentlySimulated(getManifest(id), this.serviceCredentials.get(id)) ? 'production' : undefined;
  }

  /** Built-ins that bring their own "no mandate" text, with the profile it is about —
   *  so list-authorizations can say it even when their tools are not listed. */
  builtinNoMandateTexts(): Array<{ id: string; profile: string; text: string }> {
    return [...this.builtins.values()]
      .filter(b => !!b.def.noMandateText)
      .map(b => ({ id: b.def.id, profile: b.def.profile, text: b.def.noMandateText! }));
  }

  /** A built-in's own "no mandate" text (see BuiltinIntegration.noMandateText), or undefined. */
  noMandateText(id: string): string | undefined {
    return this.builtins.get(id)?.def.noMandateText;
  }

  isSimulationSafe(id: string): boolean {
    const builtin = this.builtins.get(id);
    if (builtin) return builtin.def.simulation === true;
    // A connector that touches only this computer is no real system.
    if (getManifest(id)?.localOnly === true) return true;
    return connectorCurrentlySimulated(getManifest(id), this.serviceCredentials.get(id));
  }

  /**
   * A built-in's own argument preparation (`BuiltinTool.prepare`), run before validation and
   * the gate. Returns the arguments to continue with, or a refusal.
   */
  async prepareBuiltin(tool: DiscoveredTool, args: Record<string, unknown>): Promise<{ args: Record<string, unknown> } | { refusal: string; code: string }> {
    const builtin = this.builtins.get(tool.integrationId);
    const def = builtin?.def.tools.find(t => t.name === tool.originalName);
    return def?.prepare ? def.prepare(args) : { args };
  }

  /** A built-in's own step once its call became a waiting proposal (`BuiltinTool.proposed`). Never throws, never waits for it. */
  builtinProposed(tool: DiscoveredTool, args: Record<string, unknown>, proposalId: string): void {
    const def = this.builtins.get(tool.integrationId)?.def.tools.find(t => t.name === tool.originalName);
    if (!def?.proposed) return;
    void def.proposed(args, proposalId).catch((err) => console.error(`[Suveren MCP] after proposal ${proposalId}: ${err instanceof Error ? err.message : String(err)}`));
  }

  /**
   * The built-in's own refusal for this call, checked before the gate (no proposal,
   * no ticket): an `internal` tool (defence in depth — `index.ts` already never
   * registers one with the MCP server, so an agent cannot reach this in the first
   * place), `simulationOnly` outside simulation mode (group-level OR this one
   * tool's — DL1: a group may now mix test-setup-only tools with ones that work
   * outside simulation), then the tool's `validate`. Null for connector tools and
   * for calls that may proceed.
   */
  async precheckBuiltin(tool: DiscoveredTool, args: Record<string, unknown>): Promise<string | null> {
    const builtin = this.builtins.get(tool.integrationId);
    if (!builtin) return null;
    const def = builtin.def.tools.find(t => t.name === tool.originalName);
    if (def?.internal) {
      return `Refused: "${tool.namespacedName}" is internal and cannot be called directly. No ticket was requested.`;
    }
    if ((builtin.def.simulationOnly || def?.simulationOnly) && !isSimulationMode()) {
      return `Refused: "${tool.namespacedName}" is not available. No ticket was requested.`;
    }
    const refusal = await def?.validate?.(args);
    return refusal ? `Refused: ${refusal} No ticket was requested.` : null;
  }

  /**
   * A built-in's own declared preview (AU3 — `BuiltinTool`/toolGating override's
   * `preview`, same shape a manifest declares for a connector tool). `preview.ts`'s
   * `getToolPreviewConfig` reads a connector's declared preview from its loaded
   * manifest (`getManifest`); a built-in has no manifest, so it reads it from here
   * instead — same override object, widened the same way `resolveToolGating`
   * already widens it for `approvalView`/`hideUnlessAuthorized`.
   */
  getBuiltinToolPreview(integrationId: string, toolName: string): import('./preview').ToolPreviewConfig | undefined {
    const builtin = this.builtins.get(integrationId);
    const override = builtin?.def.toolGating.overrides?.[toolName] as
      { preview?: import('./preview').ToolPreviewConfig } | null | undefined;
    return override?.preview;
  }

  /**
   * Why this tool's integration refuses the held mandate `auth`, or null when
   * it accepts it (always null for connectors and built-ins that declare no
   * `mandateRefusal`). tool-proxy.ts drops refused mandates before selection.
   */
  mandateRefusal(tool: DiscoveredTool, auth: MandateCandidate): string | null {
    const builtin = this.builtins.get(tool.integrationId);
    return builtin?.def.mandateRefusal?.(auth) ?? null;
  }

  /**
   * Proxy a tool call to a downstream MCP server (or a built-in's handler).
   */
  async callTool(
    integrationId: string,
    toolName: string,
    args: Record<string, unknown>,
    ctx?: BuiltinCallContext,
  ): Promise<{
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
    /**
     * The downstream's structured result (MCP `structuredContent`), when it
     * returned one. Only ever populated for a real connector call — a
     * built-in's handler predates structured output and returns prose only.
     * AU3's preview path is the first consumer; every other caller already
     * ignored this field by construction (it didn't exist), so adding it is
     * additive.
     */
    structuredContent?: Record<string, unknown>;
  }> {
    const builtin = this.builtins.get(integrationId);
    if (builtin) {
      const tool = builtin.def.tools.find(t => t.name === toolName);
      if (!tool) {
        return { content: [{ type: 'text', text: `Tool "${integrationId}__${toolName}" does not exist.` }], isError: true };
      }
      try {
        const result = await tool.handler(args, ctx);
        return {
          content: result.content.map(c => ({ type: c.type, text: c.text })),
          isError: result.isError,
          // DL1: a built-in's internal preview tools (describe_mandate_proposal /
          // describe_brief_proposal) return structuredContent, same as a connector's
          // declared-output-schema read — see the field's doc comment above.
          ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text', text: `${CONNECTOR_CALL_FAILED}${message}` }], isError: true };
      }
    }
    const entry = this.running.get(integrationId);
    if (!entry) {
      return {
        content: [{ type: 'text', text: `Integration "${integrationId}" is not running.` }],
        isError: true,
      };
    }

    try {
      const result = await entry.client.callTool({ name: toolName, arguments: args });
      // Normalize result content to text items
      const content = (result.content as Array<{ type: string; text?: string; [k: string]: unknown }>)
        .map(item => ({
          type: item.type,
          text: item.text ?? JSON.stringify(item),
        }));
      return {
        content,
        isError: result.isError as boolean | undefined,
        structuredContent: result.structuredContent as Record<string, unknown> | undefined,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: 'text', text: `${CONNECTOR_CALL_FAILED}${message}` }],
        isError: true,
      };
    }
  }

  /**
   * Get all discovered tools across all running integrations.
   */
  getAllTools(): DiscoveredTool[] {
    const tools: DiscoveredTool[] = [];
    for (const entry of this.running.values()) {
      tools.push(...entry.tools);
    }
    for (const entry of this.builtins.values()) {
      tools.push(...entry.tools);
    }
    return tools;
  }

  /**
   * The LOCAL read-age window (days) for a running integration, or null when
   * none is set here (the read path then falls back to the signed grant bound
   * — see `IntegrationConfig.readAgeDays`).
   *
   * 0 is a real value ("read nothing") and MUST survive this call, so the
   * guard tests the type, never truthiness.
   */
  getReadAgeDays(integrationId: string): number | null {
    const config = this.running.get(integrationId)?.config;
    return config ? readAgeOf(config) : null;
  }

  /**
   * Apply a new local read-age window to the RUNNING snapshot, so the change
   * takes effect on the next read without restarting the subprocess. Read
   * policy is enforced gateway-side and never reaches the downstream MCP
   * server, so nothing has to be re-spawned.
   *
   * Persistence is the registry's job — callers update both. Returns false if
   * the integration is not running (registry-only update still applies).
   */
  setReadAgeDays(integrationId: string, days: number | null): boolean {
    const entry = this.running.get(integrationId);
    if (!entry) return false;
    if (days === null) delete entry.config.readAgeDays;
    else entry.config.readAgeDays = days;
    return true;
  }

  /**
   * Get status info for all known integrations.
   */
  getStatus(allConfigs?: IntegrationConfig[]): IntegrationStatus[] {
    const statuses: IntegrationStatus[] = [];

    // Running integrations
    for (const entry of this.running.values()) {
      statuses.push({
        id: entry.config.id,
        name: entry.config.name,
        running: true,
        toolCount: entry.tools.length,
        readAgeDays: readAgeOf(entry.config),
        ...(entry.problem ? { problem: entry.problem } : {}),
        ...(entry.statusError ? { error: entry.statusError } : {}),
      });
    }

    // Add non-running configs if provided
    if (allConfigs) {
      for (const config of allConfigs) {
        if (!this.running.has(config.id)) {
          const paused = this.modeBlock(config.id);
          const failure = paused ? undefined : this.failures.get(config.id);
          statuses.push({
            id: config.id,
            name: config.name,
            running: false,
            toolCount: 0,
            readAgeDays: readAgeOf(config),
            // Computed fresh, not cached: true whenever simulation mode is on
            // AND this connector is not currently simulation-safe (see
            // `isSimulationSafe` — no capability at all, OR capability
            // declared but currently SET to a real mode), which is exactly
            // the condition startIntegrationLocked refuses under — so the UI
            // always reflects why a real connector never started, without
            // needing a separate tracking path for this one reason. This is
            // `paused`, NOT `error`: it is not a problem, it's the mode
            // working as designed (see IntegrationStatus.paused). Genuine
            // start failures still surface via the one-shot `warning` string
            // returned by /internal/add-integration — they never land here.
            paused,
            // Why it is not running: the gateway's sentence (`error`) and the
            // connector's own last words (`problem`), from its last failed start
            // or final crash. Never alongside `paused` — held back is not broken.
            ...(failure ? { error: failure.error } : {}),
            ...(failure?.problem ? { problem: failure.problem } : {}),
          });
        }
      }
    }

    return statuses;
  }

  /**
   * Ask one running connector its manifest-declared status check
   * (`status.tool`) and keep the answer for `getStatus`. Never throws: no
   * usable answer replaces the last one with the gateway's own sentence, so
   * an old "all is well" (or an old problem) is never shown as current.
   */
  private async checkStatus(entry: RunningIntegration): Promise<void> {
    const tool = getManifest(entry.config.id)?.status?.tool;
    if (!tool) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        entry.client.callTool({ name: tool, arguments: {} }),
        new Promise<never>((_r, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer within ${STATUS_CHECK_TIMEOUT_MS} ms`)), STATUS_CHECK_TIMEOUT_MS);
        }),
      ]);
      const structured = result.structuredContent as { problem?: unknown } | undefined;
      if (result.isError || !structured || typeof structured !== 'object') {
        throw new Error(result.isError ? 'the check answered with an error' : 'the check answered without structuredContent');
      }
      entry.problem = plainConnectorText(structured.problem);
      entry.statusError = undefined;
    } catch (err) {
      console.error(`[IntegrationManager] Status check of ${entry.config.id} failed:`, err instanceof Error ? err.message : err);
      entry.problem = undefined;
      entry.statusError = `${entry.config.name} did not answer when the gateway checked whether it works.`;
    } finally {
      if (timer) clearTimeout(timer);
      entry.statusCheckedAt = Date.now();
    }
  }

  /**
   * Run the status check of every running connector that declares one and
   * was last checked more than `maxAgeMs` ago, in parallel. Called before the
   * UI's status read (http.ts `/health?check=connectors`), so the card shows
   * what the connector says now — e.g. that a folder became usable.
   */
  async refreshStatusChecks(maxAgeMs = 10_000): Promise<void> {
    const now = Date.now();
    const due = Array.from(this.running.values()).filter(
      e => e.client && getManifest(e.config.id)?.status?.tool && now - (e.statusCheckedAt ?? 0) >= maxAgeMs,
    );
    await Promise.all(due.map(e => this.checkStatus(e)));
  }

  /**
   * Check if an integration is running.
   */
  isRunning(id: string): boolean {
    return this.running.has(id);
  }

  /**
   * True when the integration is running but the vault credentials would now
   * resolve to a different env than the one its process was started with.
   *
   * Why: at boot the gateway starts connectors whose settings are all optional
   * (ERP, CRM — mode/adapter/company file) BEFORE the vault is unlocked, so they
   * come up on their defaults (simulation). The settings arrive on unlock, and
   * without a restart the process keeps running on the wrong mode — the user's
   * live data silently disappears from view.
   */
  credentialsChangedSinceStart(config: IntegrationConfig): boolean {
    const entry = this.running.get(config.id);
    if (!entry) return false;
    return stableEnvKey(this.resolveEnvKeys(config)) !== entry.credentialEnv;
  }

  /**
   * Check if all required env keys for an integration can be resolved.
   */
  canResolveEnvKeys(config: IntegrationConfig): boolean {
    for (const vaultRef of Object.values(config.envKeys)) {
      const [serviceId, key] = vaultRef.split('.', 2);
      // A1-1 / A5-4: never the gateway's own credentials (reading key, AI provider key, group sign-ins, internal
      // vault slots), whatever the mapping says.
      const creds = isGatewayOwnCredential(serviceId) || isReservedCredentialName(serviceId) ? undefined : this.serviceCredentials.get(serviceId);
      if (!creds || !(key in creds)) return false;
    }
    return true;
  }

  /**
   * Read the credentials stored in memory for a given service id. Used by
   * startup diagnostics to report which keys are missing when an integration
   * cannot start — not a general read API.
   */
  getServiceCredentials(serviceId: string): Record<string, string> | undefined {
    return this.serviceCredentials.get(serviceId);
  }

  /**
   * The connector's own stored settings, for the values its manifest's `settingArgs` put into a call
   * (setting-args.ts). Undefined while none are known (vault locked): every setting then reads as empty.
   */
  connectorSettings(id: string): Record<string, string> | undefined {
    return this.serviceCredentials.get(id);
  }

  /**
   * Gracefully shut down all running integrations and end every install in flight. `final`: the process is ending; no
   * install may start afterwards.
   */
  async shutdown(opts: { final?: boolean } = {}): Promise<void> {
    this.shuttingDown = true;
    if (opts.final) this.finalShutdown = true;
    try {
      const ids = Array.from(this.running.keys());
      await Promise.allSettled([
        ...ids.map(id => this.stopIntegration(id)),
        this.endInstalls(),
      ]);
    } finally {
      // The gateway process is ending (a signal): installs still queued behind the one that was ended must never start npm
      // afterwards, so the refusal stays. Any other shutdown (/internal/stop-all-running) is followed by more starts.
      this.shuttingDown = false;
    }
    console.error(`[IntegrationManager] All integrations shut down`);
  }

  // ─── Private ──────────────────────────────────────────────────────────────

  /**
   * End every connector install in flight and wait (bounded) for npm to exit, so nothing is still writing into a tree
   * when the gateway is gone. Windows: npm runs through a shell, so the whole process tree is ended (taskkill /T /F, as
   * `suveren-gateway stop` does); elsewhere SIGTERM, then SIGKILL if npm has not exited after 3 s.
   */
  private async endInstalls(): Promise<void> {
    const all = [...this.installs];
    for (const entry of all) {
      entry.endedByShutdown = true;
      const pid = entry.child.pid;
      if (process.platform === 'win32' && pid !== undefined) {
        try { spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => entry.child.kill()); }
        catch { entry.child.kill(); }
      } else {
        try { entry.child.kill('SIGTERM'); } catch { /* already gone */ }
      }
    }
    const wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms).unref());
    await Promise.race([Promise.all(all.map(e => e.done)), wait(3000)]);
    const alive = all.filter(e => this.installs.has(e));
    for (const entry of alive) { try { entry.child.kill('SIGKILL'); } catch { /* already gone */ } }
    if (alive.length) await Promise.race([Promise.all(alive.map(e => e.done)), wait(5000)]);
  }

  /**
   * Resolve envKeys from serviceCredentials.
   * Format: { "STRIPE_API_KEY": "stripe.apiKey" } → looks up serviceCredentials.get("stripe")?.apiKey
   */
  private resolveEnvKeys(config: IntegrationConfig): Record<string, string> {
    const env: Record<string, string> = {};
    // Resolve required keys
    for (const [envVar, vaultRef] of Object.entries(config.envKeys)) {
      const [serviceId, key] = vaultRef.split('.', 2);
      // A1-1 / A5-4: never the gateway's own credentials (reading key, AI provider key, group sign-ins, internal
      // vault slots), whatever the mapping says.
      const creds = isGatewayOwnCredential(serviceId) || isReservedCredentialName(serviceId) ? undefined : this.serviceCredentials.get(serviceId);
      if (creds && key in creds) {
        env[envVar] = creds[key];
      }
    }
    // Resolve optional keys (best-effort, won't block startup)
    for (const [envVar, vaultRef] of Object.entries(config.optionalEnvKeys ?? {})) {
      const [serviceId, key] = vaultRef.split('.', 2);
      // A1-1 / A5-4: never the gateway's own credentials (reading key, AI provider key, group sign-ins, internal
      // vault slots), whatever the mapping says.
      const creds = isGatewayOwnCredential(serviceId) || isReservedCredentialName(serviceId) ? undefined : this.serviceCredentials.get(serviceId);
      if (creds && key in creds) {
        env[envVar] = creds[key];
      }
    }
    // The registry entry is a snapshot of the manifest taken when the
    // integration was activated. A credential field added to the manifest
    // later (deploy-github gained HAP_DEPLOY_ARTIFACT_PATH on 2026-09-05) is
    // therefore absent from envKeys/optionalEnvKeys on every existing install,
    // and the value the user saves in the vault never reaches the process —
    // silently, with the UI reporting "saved". So the CURRENT manifest's
    // mapping is consulted too, best-effort, for any env var the snapshot does
    // not already name. Required-ness is still judged from the snapshot
    // (canResolveEnvKeys), so this can only add variables, never block a start.
    const manifest = getManifest(config.id);
    for (const [envVar, credKey] of Object.entries(manifest?.credentials?.envMapping ?? {})) {
      if (envVar in env) continue;
      if (envVar in config.envKeys || envVar in (config.optionalEnvKeys ?? {})) continue;
      const creds = isGatewayOwnCredential(config.id) ? undefined : this.serviceCredentials.get(config.id);
      if (creds && credKey in creds) {
        env[envVar] = creds[credKey];
      }
    }
    return env;
  }

  /**
   * Resolve gating config for a tool from the profile's toolGating section.
   * Returns the runtime ToolGatingConfig that tool-proxy.ts consumes.
   *
   * Area per tool: an override may declare its OWN `profile`, gating that
   * one tool under a different area than the rest of the connector (e.g.
   * an ERP's `create_invoice` under `invoicing` while `create_quote` stays
   * under the manifest's own `sales`). `resolvedProfile` below is what every
   * downstream consumer reads as this tool's governing profile — falling
   * back to the manifest-level `profileId` when the override doesn't say.
   */
  private resolveToolGating(
    profileId: string | null,
    profileGating: ProfileToolGating | null,
    toolName: string,
  ): ToolGatingConfig | null {
    if (!profileId || !profileGating) return null;

    // Check overrides first
    if (profileGating.overrides && Object.hasOwn(profileGating.overrides, toolName)) {
      const override = profileGating.overrides[toolName];
      // Manifest entries may carry read-gate descriptors (boundField/
      // requiredValue) and a 'disabled' category that the base
      // ProfileToolGatingEntry type doesn't declare — read them from a
      // widened view (the base `override` keeps its type for the write return).
      const ext = (override ?? {}) as {
        profile?: string;
        category?: string;
        boundField?: string;
        requiredValue?: string;
        read?: import('./integration-registry').ReadAdapter;
        readGovernance?: 'none';
        readGovernanceReason?: string;
        contentField?: string;
        blockedArgs?: string[];
        nonContentArgs?: string[];
        sealedOnlyArgs?: string[];
        argDefaults?: Record<string, unknown>;
        injectArgs?: Record<string, string>;
        settingArgs?: Record<string, string>;
        createsMandate?: 'create' | 'change';
        completeArgs?: import('./tool-gating-types').ProfileToolGatingEntry['completeArgs'];
        argEncoding?: Record<string, string>;
        argNormalization?: Record<string, string>;
        hideUnlessAuthorized?: boolean;
        simulationOnly?: boolean;
        approvalView?: import('./integration-registry').ApprovalView;
        contextKeys?: Record<string, string>;
        sourceFromArg?: { kind: string; arg: string };
        internal?: boolean;
        attachmentsArg?: string;
        maxAttachmentBytes?: number;
        insertFields?: string[];
        display?: { aiText?: string };
        message?: import('./tool-gating-types').MessageGatingDeclaration;
        readAlsoUnder?: string[];
      };
      // Area per tool — an override's own `profile` wins over the manifest's.
      const resolvedProfile = ext.profile ?? profileId;
      // 'disabled' = declared unavailable → block at the gating layer.
      if (ext.category === 'disabled') {
        return { profile: resolvedProfile, executionMapping: {}, category: 'disabled' };
      }
      // null override or { category: "read" } = read-only tool (still requires
      // authorization, plus any declared static read gate + per-item read adapter).
      if (override === null || ext.category === 'read') {
        return {
          profile: resolvedProfile,
          executionMapping: {},
          category: 'read',
          boundField: ext.boundField,
          requiredValue: ext.requiredValue,
          read: ext.read,
          readGovernance: ext.readGovernance,
          readGovernanceReason: ext.readGovernanceReason,
          blockedArgs: ext.blockedArgs,
          hideUnlessAuthorized: ext.hideUnlessAuthorized,
          simulationOnly: ext.simulationOnly,
          approvalView: ext.approvalView,
          internal: ext.internal,
          // Further areas whose mandates may authorize this read (manifest).
          readAlsoUnder: ext.readAlsoUnder,
        };
      }
      return {
        profile: resolvedProfile,
        executionMapping: override.executionMapping,
        staticExecution: override.staticExecution,
        // Which argument the receipt binds to. This resolver is an explicit
        // whitelist, so a field added to the manifest and the type but not
        // copied here is silently dropped — the receipt is still issued and
        // simply carries no binding, which only surfaces when a verifier asks.
        contentField: ext.contentField,
        blockedArgs: ext.blockedArgs,
        nonContentArgs: ext.nonContentArgs,
        sealedOnlyArgs: ext.sealedOnlyArgs,
        argDefaults: ext.argDefaults,
        injectArgs: ext.injectArgs,
        settingArgs: ext.settingArgs,
        createsMandate: ext.createsMandate,
        completeArgs: ext.completeArgs,
        argEncoding: ext.argEncoding,
        argNormalization: ext.argNormalization,
        hideUnlessAuthorized: ext.hideUnlessAuthorized,
        simulationOnly: ext.simulationOnly,
        approvalView: ext.approvalView,
        contextKeys: ext.contextKeys,
        sourceFromArg: ext.sourceFromArg,
        // A WRITE override may ALSO declare a capability-gate (enum boundType,
        // e.g. records.json's archive_access/delete_access) — the same
        // mechanism the read branch uses, now generalized: hap-core's
        // Gatekeeper deliberately never compares an `enum` bound against
        // execution (gatekeeper.ts's 'enum' case: "the gateway tool-proxy
        // gates tool calls ... before they reach the Gatekeeper"), so if this
        // branch dropped it, nothing anywhere would ever enforce it. Before
        // this, boundField/requiredValue on a non-"read" override was silently
        // discarded here — the config in the manifest existed but did nothing.
        boundField: ext.boundField,
        requiredValue: ext.requiredValue,
        internal: ext.internal,
        attachmentsArg: ext.attachmentsArg,
        maxAttachmentBytes: ext.maxAttachmentBytes,
        insertFields: ext.insertFields,
        aiTextArg: ext.display?.aiText,
        message: ext.message,
      };
    }

    // No manifest entry ⇒ REFUSED. protocol.md → Tool-Gating Manifests: "The
    // Gatekeeper MUST refuse any tool that is not described in a loaded
    // manifest. There is no 'permissive default' and no ungated read access."
    //
    // `toolGating.default` used to answer here, which made it exactly that
    // permissive default: any tool a downstream server happened to expose —
    // including one added by a remote server after this manifest was written —
    // was gated by a generic entry nobody wrote for it. Its executionMapping is
    // empty by construction, so the call's real parameters (amount, recipient,
    // resource) mapped into nothing and were checked against nothing.
    //
    // `default` is NOT an inheritance template either: the override branch
    // above reads each entry's own executionMapping/staticExecution and merges
    // nothing. So nothing consumes it as a gate any more.
    return {
      profile: profileId,
      executionMapping: {},
      category: 'disabled',
      disabledReason: 'not described in manifest',
    };
  }

  /**
   * Handle a downstream process crash — attempt respawn with backoff.
   */
  private handleCrash(id: string): void {
    const entry = this.running.get(id);
    if (!entry) return;

    const attempts = entry.respawnAttempts;
    this.running.delete(id);
    this.onToolsChanged?.();

    if (attempts >= MAX_RESPAWN_ATTEMPTS) {
      console.error(`[IntegrationManager] ${id} crashed ${MAX_RESPAWN_ATTEMPTS} times, giving up`);
      // A failed restart already recorded why; otherwise the crash itself is the reason.
      if (!this.failures.has(id)) {
        const said = entry.stderrTail?.lastWordsNow();
        this.failures.set(id, {
          error: `${entry.config.name} stopped unexpectedly and was not restarted.`,
          ...(said ? { problem: said } : {}),
        });
      }
      return;
    }

    const delay = RESPAWN_DELAYS[attempts] ?? RESPAWN_DELAYS[RESPAWN_DELAYS.length - 1];
    console.error(`[IntegrationManager] ${id} crashed, respawning in ${delay}ms (attempt ${attempts + 1}/${MAX_RESPAWN_ATTEMPTS})`);

    setTimeout(async () => {
      try {
        // skipIfRunning: if a newer explicit start brought the integration
        // back while we waited, the respawn must not restart it with this
        // (possibly stale) config snapshot.
        await this.startIntegration(entry.config, { skipIfRunning: true });
        // Carry forward the respawn counter
        const newEntry = this.running.get(id);
        if (newEntry) {
          newEntry.respawnAttempts = attempts + 1;
        }
      } catch (err) {
        console.error(`[IntegrationManager] Failed to respawn ${id}:`, err);
        // Try again with incremented counter
        const fakeEntry: RunningIntegration = {
          config: entry.config,
          client: null as unknown as Client,
          transport: null as unknown as StdioClientTransport,
          tools: [],
          respawnAttempts: attempts + 1,
          credentialEnv: '',
        };
        this.running.set(id, fakeEntry);
        this.handleCrash(id);
      }
    }, delay);
  }
}
