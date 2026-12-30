#!/usr/bin/env node
/**
 * Production entry — supervises the control-plane (Express + UI static)
 * and the MCP server as two child processes. Both Docker (`CMD node
 * server.js`) and the npm CLI use this same entry point.
 *
 * Lives next to the bundled `dist/` produced by bundle/build.ts.
 */

// First, before any other module: SIGUSR1 must not open this process's debugger (lib/no-debug-signal.mjs).
import './lib/no-debug-signal.mjs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir, constants as osConstants } from 'node:os';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { resolveCaFile, resolveProxyUrl, resolveSimulation, resolveDeviceKeysWithReason, saveFreshDeviceKeys, resolveAsUrlWithSource } from './lib/config.mjs';
import { keepUsedAuthorityServer, keptAuthorityServerLine } from './lib/as-url-migration.mjs';
import { asInUseLine } from './lib/as-in-use-words.mjs';
import { readPolicy, isPolicyLocked, PolicyUnreadableError, policyUnreadableLine } from './lib/policy.mjs';
import { applyProxyEnv } from './lib/apply-proxy-env.mjs';
import { unsupportedNodeReason } from './lib/node-version.mjs';
import { applyPendingReset } from './lib/reset-pending.mjs';
import { resolveInstallSettings } from './lib/install-settings.mjs';
import { childEnv } from './lib/child-env.mjs';
import { tightenLogFile } from './lib/log-file.mjs';
import { childNodeFlags } from './lib/child-node-flags.mjs';
import { checkDataDir, isDataFileFormatError } from './lib/data-format.mjs';
import { secureDataDir, DataDirRefused } from './lib/data-dir-secure.mjs';
import { portHeldRetryMs, MCP_LISTENING_MSG, MCP_PORT_STATE_MSG, MCP_PORT_STATE_QUERY } from './lib/mcp-port-held.mjs';

// Docker and the login service start this file directly, not through the CLI,
// so it checks the Node version too (see lib/node-version.mjs).
const nodeReason = unsupportedNodeReason(process.versions.node);
if (nodeReason) {
  console.error(`[suveren-gateway] ${nodeReason}`);
  process.exit(1);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const THIS_FILE = fileURLToPath(import.meta.url);

/** Exit this process the way a shell reports a signal-terminated child: 128
 *  plus the signal number, so a caller (or a test) can tell "exited cleanly
 *  with code N" from "was killed by signal N" instead of both collapsing to
 *  a bare exit(1). */
function exitLikeChild(code, signal) {
  if (signal) {
    const num = osConstants.signals?.[signal];
    process.exit(128 + (typeof num === 'number' ? num : 0));
  }
  process.exit(code ?? 0);
}

// ─── Internal CA bundle (--ca-file / `config set ca-file`) ─────────────────
//
// `NODE_EXTRA_CA_CERTS` is read by Node ONLY at process start, before any of
// our own code runs — setting `process.env.NODE_EXTRA_CA_CERTS` here would be
// too late to affect THIS process's own TLS. It still needs to reach the
// control-plane and MCP-server children below (those are fresh processes, so
// setting it in the `env` object we spawn them with DOES work), but this
// process itself also makes its own outbound calls in a few paths.
//
// This is the ONE place that has to handle it for every way the gateway can
// start: `suveren-gateway start` (the CLI just spawns this same file),
// autostart (launchd/systemd/Task Scheduler spawn this file DIRECTLY,
// bypassing the CLI's own flag handling), and Docker (`CMD node server.js`).
// Re-exec once, here, before anything network-related happens, rather than
// have three separate top-level entry points each remember to do it.
//
// Guarded by SUVEREN_CA_REEXEC_DONE, not by comparing NODE_EXTRA_CA_CERTS to
// the saved path: when the caller's shell already has its OWN
// NODE_EXTRA_CA_CERTS set (a corporate proxy CA, say), overwriting it would
// silently break trust for everything else this process does (npm registry
// fetches for on-demand integrations, other HTTPS calls) — so the two are
// MERGED into one combined PEM file instead. Comparing against that combined
// path would never match the saved path alone, so the guard has to be a
// dedicated marker, not a value comparison (which would also re-exec forever).
// Ports + data folder: IT policy > env > saved install setting > default
// (see lib/install-settings.mjs). Resolved here, not just in the CLI,
// because the login service starts this file directly. Refuses to start on
// an invalid value rather than guessing a port or a folder.
let INSTALL;
try {
  INSTALL = resolveInstallSettings();
} catch (err) {
  if (err instanceof PolicyUnreadableError) {
    // IT's file: the person cannot change it, so no `config set` advice.
    console.error(`[suveren-gateway] ${policyUnreadableLine(err)}`);
  } else if (isDataFileFormatError(err)) {
    // Saved by a newer gateway: `config set` would not help, the line says what does.
    console.error(`[suveren-gateway] ${err.message}`);
  } else {
    console.error(`[suveren-gateway] ${err instanceof Error ? err.message : String(err)}`);
    console.error('[suveren-gateway] Fix it with `suveren-gateway config set …` (see `suveren-gateway config help`).');
  }
  process.exit(1);
}
const DATA_DIR = INSTALL.dataDir;

// The data folder is the person's alone (lib/data-dir-secure.mjs, A7-2/A7-6): owner-only, never another user's or one
// others can write to. This is the login-service path too, which never runs the CLI's check. First: nothing below
// reads a file in a folder another user owns or every user can write to (a planted file there could hang the start).
try {
  const changed = secureDataDir(DATA_DIR);
  if (changed) console.error(`[suveren-gateway] ${changed}`);
} catch (err) {
  if (!(err instanceof DataDirRefused)) throw err;
  console.error(`[suveren-gateway] ${err.message}`);
  process.exit(1);
}
// A data file saved by a newer gateway (or in a format this one does not know) stops the start here, before anything
// below opens, moves or writes a file in the data folder (the reset, the log, config.json): nothing is read as empty,
// overwritten or set aside (V10, lib/data-format.mjs). The control plane and the MCP server check again when started alone.
{
  const refused = checkDataDir(DATA_DIR, [join(process.env.SUVEREN_INTEGRATIONS_DIR ?? join(DATA_DIR, 'integrations'), 'current-tree.json')]);
  if (refused.length > 0) {
    for (const r of refused) console.error(`[suveren-gateway] ${r.message}`);
    process.exit(1);
  }
}

// Wherever IT has set a policy, the gateway does not start with NODE_OPTIONS set. Node applied it to this process
// before any gateway code ran, so `--use-openssl-ca` with SSL_CERT_FILE, `--use-system-ca` or `--require` would
// make the gateway trust a CA or run code IT did not choose (the CA lock, by another name). Refusing here is the
// only place it can still be stopped. The children never get these names either (POLICY_REMOVED_ENV, below).
// Without IT policy NODE_OPTIONS stays: it is the person's own computer, it already applies to this process, and
// it carries ordinary tuning such as --max-old-space-size.
const IT_POLICY_SET = readPolicy().locked.size > 0;
if (IT_POLICY_SET && (process.env.NODE_OPTIONS ?? '').trim() !== '') {
  console.error('[suveren-gateway] IT has set a policy on this computer, so the gateway refuses to run while NODE_OPTIONS is set. Remove NODE_OPTIONS and try again.');
  process.exit(1);
}
// Where connectors, profiles and guides are read from, and whether an unshipped connector may run. Under IT policy the
// environment does not decide these: the children never receive them (removed here) and the folders below are this
// install's own. Without IT policy they stay the person's (development, tests, Docker). SUVEREN_INTEGRATIONS_DIR (the
// writable install target, not a source) is not in the list: it only says where connector programs are installed. What
// runs from there is compared at every start with npm's record of the installed tree against the shipped lock, not with
// the files themselves (and with SUVEREN_OFFLINE=1 only the version is compared). Other variables that stay the person's
// under a policy are listed in docs/managed-settings.md (security review A7-4).
const POLICY_IGNORED_SOURCE_ENV = {
  SUVEREN_MANIFESTS_DIR: undefined,
  SUVEREN_PROFILES_DIR: undefined,
  SUVEREN_BUILTIN_GUIDES_DIR: undefined,
  SUVEREN_GUIDES_DIR: undefined,
  SUVEREN_CONNECTOR_LOCK_DIR: undefined,
  SUVEREN_ALLOW_CUSTOM_CONNECTORS: undefined,
  // The page the person approves in, and where the two halves find each other: not the environment's to choose.
  HAP_UI_DIST: undefined,
  SUVEREN_MCP_INTERNAL_URL: undefined,
  SUVEREN_CP_INTERNAL_URL: undefined,
};
const POLICY_REMOVED_ENV = IT_POLICY_SET
  ? { NODE_OPTIONS: undefined, SSL_CERT_FILE: undefined, SSL_CERT_DIR: undefined, NODE_COMPILE_CACHE: undefined, ...POLICY_IGNORED_SOURCE_ENV }
  : {};
if (IT_POLICY_SET) {
  const ignored = Object.keys(POLICY_IGNORED_SOURCE_ENV).filter((name) => process.env[name] !== undefined);
  if (ignored.length > 0) {
    console.error(`[suveren-gateway] IT has set a policy on this computer, so ${ignored.join(', ')} ${ignored.length === 1 ? 'is' : 'are'} ignored: connectors, profiles and guides come only from this install.`);
  }
}
// A reset the person confirmed on the page waits as a marker: the data is moved aside now, before anything opens a file.
applyPendingReset(DATA_DIR);
// The log is owner-only, also when launchd or systemd made it (with the umask) before this process ran.
tightenLogFile(DATA_DIR);

// A gateway set up while suveren.ai was the default keeps the server it already used: saved once into config.json,
// before the control plane and the MCP server read it (lib/as-url-migration.mjs). A fresh install stays unconfigured.
try {
  const kept = keepUsedAuthorityServer(DATA_DIR, { installAsUrl: INSTALL.asUrl });
  if ('kept' in kept) console.error(`[suveren-gateway] ${keptAuthorityServerLine(kept.kept)}`);
} catch (e) {
  console.error(`[suveren-gateway] could not save the Authority Server this gateway used: ${e?.message ?? e}`);
}

// The installer's Authority Server address (MSI AS_URL) ranks last (lib/config.mjs). The control plane and the MCP
// server do not read the installer's settings, so when it is the one in force it reaches them as SUVEREN_AS_URL.
// A bad value anywhere refuses the start, loudly, as a bad port does: never another server, never "unconfigured".
const INSTALL_AS_URL_ENV = (() => {
  let r;
  try {
    r = resolveAsUrlWithSource(DATA_DIR, INSTALL.asUrl);
  } catch (err) {
    console.error(`[suveren-gateway] ${err instanceof Error ? err.message : String(err)}`);
    console.error('[suveren-gateway] Fix it with `suveren-gateway config set as-url <address>` (see `suveren-gateway config help`).');
    process.exit(1);
  }
  // Every start names the server in use (or says none is set), before anyone signs in.
  const inUse = asInUseLine(r.url, r.source);
  if (inUse) console.error(`[suveren-gateway] ${inUse}`);
  if (r.source === 'install') return { SUVEREN_AS_URL: r.url };
  if (r.source === 'none') console.error('[suveren-gateway] No Authority Server is set. The gateway starts, but cannot sign in until one is set: suveren-gateway config set as-url <address>');
  return {};
})();

// Device keys for this run (see resolveDeviceKeys in lib/config.mjs). A new gateway starts with them on; that
// choice is saved now, before the vault file exists, so the next start keeps it.
const DEVICE_KEYS = (() => {
  const r = resolveDeviceKeysWithReason(DATA_DIR);
  if (r.fresh) {
    // A hand-broken config.json is never overwritten here: the control plane and the MCP server still refuse it at start (resolveAsUrl), as before.
    try { saveFreshDeviceKeys(DATA_DIR); } catch (e) { console.error(`[Suveren] could not save the device-keys setting: ${e?.message ?? e}`); }
  }
  return r.value;
})();
const savedCaFile = resolveCaFile(DATA_DIR);
// IT-locked CaFile: the child must trust exactly IT's file. The marker alone
// is not enough there — anyone starting the gateway can set it — so re-exec
// unless NODE_EXTRA_CA_CERTS already IS IT's file.
const caFileLockedByIt = isPolicyLocked('caFile');
const caReexecNeeded = savedCaFile && (
  !process.env.SUVEREN_CA_REEXEC_DONE ||
  (caFileLockedByIt && (process.env.NODE_EXTRA_CA_CERTS !== savedCaFile || process.env.NODE_USE_SYSTEM_CA !== undefined))
);
if (caReexecNeeded) {
  let effectiveCaFile = savedCaFile;
  /** Set only when a combined-CA temp dir was actually created, so it can be
   *  cleaned up on exit rather than left behind on every restart. */
  let combinedDirToClean = null;
  const existingCaFile = process.env.NODE_EXTRA_CA_CERTS;
  // Never merged when IT locked the CA file: an extra CA of one's own would
  // let a proxy of one's own read the gateway's traffic.
  // Newer Node versions add the user's own certificate store with this
  // variable; a user can add a CA of their own there.
  if (caFileLockedByIt && process.env.NODE_USE_SYSTEM_CA !== undefined) {
    delete process.env.NODE_USE_SYSTEM_CA;
    console.error('[suveren-gateway] IT has set the CA file on this computer, so NODE_USE_SYSTEM_CA is ignored.');
  }
  if (caFileLockedByIt && existingCaFile && existingCaFile !== savedCaFile) {
    console.error('[suveren-gateway] IT has set the CA file on this computer, so NODE_EXTRA_CA_CERTS is ignored.');
  }
  if (!caFileLockedByIt && existingCaFile && existingCaFile !== savedCaFile && existsSync(existingCaFile)) {
    try {
      const combined =
        readFileSync(existingCaFile, 'utf8').trimEnd() + '\n' + readFileSync(savedCaFile, 'utf8').trimEnd() + '\n';
      const combinedDir = mkdtempSync(join(tmpdir(), 'suveren-ca-'));
      const combinedPath = join(combinedDir, 'combined-ca-certs.pem');
      writeFileSync(combinedPath, combined, 'utf8');
      effectiveCaFile = combinedPath;
      combinedDirToClean = combinedDir;
      console.error(
        `[suveren-gateway] Merged --ca-file with the existing NODE_EXTRA_CA_CERTS (${existingCaFile}) ` +
          `so neither trust source is lost.`,
      );
    } catch (err) {
      console.error(
        `[suveren-gateway] Could not merge NODE_EXTRA_CA_CERTS with the saved --ca-file (${err.message}); ` +
          `using the saved --ca-file alone, which may break other HTTPS calls that relied on the existing one.`,
      );
    }
  }

  const child = spawn(
    process.execPath,
    [...childNodeFlags(), THIS_FILE, ...process.argv.slice(2)],
    { env: childEnv(process.env, { ...POLICY_REMOVED_ENV, NODE_EXTRA_CA_CERTS: effectiveCaFile, SUVEREN_CA_REEXEC_DONE: '1' }),
      // 'ipc': the re-executed supervisor stops its halves when this process dies (below, re-check R1 F2).
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'], windowsHide: true },
  );
  child.on('exit', (code, signal) => {
    if (combinedDirToClean) {
      try { rmSync(combinedDirToClean, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
    exitLikeChild(code, signal);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => child.kill(sig));
  }
  // Stop here — the re-executed child (which now has NODE_EXTRA_CA_CERTS set
  // from its own start) is the one that spawns control-plane + mcp-server;
  // this parent's only job from here is to relay its exit code and signals,
  // both wired above. Top-level await pauses the rest of THIS module's
  // evaluation (the spawns below) until that promise settles, which only
  // happens via the exit handler calling process.exit().
  await new Promise(() => {});
}

// Reached only in the re-executed child (or when no --ca-file is set at
// all). SUVEREN_CA_REEXEC_DONE is bookkeeping for the block above — internal
// to this file, and meaningless (worse, confusing) to anything downstream —
// so it must not ride along in the env every child process below inherits
// via `...process.env`, all the way down to individual integrations.
delete process.env.SUVEREN_CA_REEXEC_DONE;

// ─── Corporate proxy (`config set proxy <url>` / `--proxy` / IT policy) ────
//
// `HTTP_PROXY`/`HTTPS_PROXY` are read fresh on every outbound call (see
// proxy-env.ts in both apps) — unlike NODE_EXTRA_CA_CERTS above, there is no
// Node-startup-time requirement, so no re-exec dance is needed here.
//
// Two different precedence rules apply, because `resolveProxyUrl` already
// folds IT policy ahead of the saved value (see config.mjs):
//   - IT policy LOCKED (`Proxy` — see lib/policy.mjs): OVERRIDES an
//     operator's own HTTP_PROXY/HTTPS_PROXY unconditionally — "locked"
//     means locked even against a pre-existing env var, the one case among
//     all the policy-able settings where there IS a meaningful env tier to
//     override (every other locked key has none to begin with). This is
//     the Windows-company-laptop case: the proxy lives in system settings,
//     not an env var an employee thinks to set.
//   - Otherwise (a plain saved `config set proxy`): fills in whichever of
//     HTTP_PROXY/HTTPS_PROXY is still unset — an operator's own value
//     always wins, same as every other env-vs-saved precedence here.
// The rules themselves live in lib/apply-proxy-env.mjs, shared with `suveren-gateway verify-install`.
//
// `NoProxy` has no saved-config/CLI counterpart at all (see policy.mjs) —
// NO_PROXY stays env-only except for this one IT-policy override, which (like
// `Proxy` above) overrides an operator's own NO_PROXY unconditionally when set.
// With `Proxy` locked and no `NoProxy` from IT, nothing bypasses IT's proxy:
// an own NO_PROXY=* would otherwise send everything around it. (Loopback
// never goes through a proxy anyway — see proxy-env.ts.)
applyProxyEnv(process.env, {
  proxyUrl: resolveProxyUrl(DATA_DIR),
  proxyLocked: isPolicyLocked('proxy'),
  policyNoProxy: readPolicy().policy.noProxy,
});

// Wherever IT has set a policy, the gateway always checks TLS certificates:
// NODE_TLS_REJECT_UNAUTHORIZED=0 would switch that off for every connection.
if (readPolicy().locked.size > 0 && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== undefined) {
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  console.error('[suveren-gateway] IT has set a policy on this computer, so NODE_TLS_REJECT_UNAUTHORIZED is ignored.');
}

const CP_PORT = String(INSTALL.cpPort);
const MCP_PORT = String(INSTALL.mcpPort);
const UI_DIST = (IT_POLICY_SET ? undefined : process.env.HAP_UI_DIST) ?? join(__dirname, 'dist', 'ui');
// Integration manifests + profile catalog ship inside the bundle so a
// fresh `npm install -g` install has working integrations and profiles
// without the user needing to clone anything. Env-var overrides still
// win for advanced users / Docker.
const MANIFESTS_DIR = (IT_POLICY_SET ? undefined : process.env.SUVEREN_MANIFESTS_DIR) ?? join(__dirname, 'content', 'integrations');
const PROFILES_DIR = (IT_POLICY_SET ? undefined : process.env.SUVEREN_PROFILES_DIR) ?? join(__dirname, 'profiles');
// Default setup guides; SUVEREN_GUIDES_DIR (an override folder) is read on top.
const BUILTIN_GUIDES_DIR = (IT_POLICY_SET ? undefined : process.env.SUVEREN_BUILTIN_GUIDES_DIR) ?? join(__dirname, 'content', 'guides');

// childEnv: on Windows a lower- or mixed-case copy of any name set here
// (`suveren_simulation`, say) is dropped, so only the gateway's value reaches the children.
const env = childEnv(process.env, {
  ...POLICY_REMOVED_ENV,
  NODE_ENV: 'production',
  ...INSTALL_AS_URL_ENV,
  SUVEREN_CP_PORT: CP_PORT,
  SUVEREN_MCP_PORT: MCP_PORT,
  // Only when not the default: the control plane's one-time ~/.hap →
  // ~/.suveren migration runs only while SUVEREN_DATA_DIR is unset.
  ...(INSTALL.source.dataDir !== 'default' ? { SUVEREN_DATA_DIR: DATA_DIR } : {}),
  // The control plane talks to the MCP server over this URL. It defaults to
  // 127.0.0.1:3430 in mcp-bridge.ts, so if the user overrode SUVEREN_MCP_PORT
  // without also setting this, every CP→MCP internal call hit the wrong port
  // and failed — surfacing as "Couldn't load integrations". Derive it here so
  // the two can never drift. An explicit override still wins (e.g. Docker).
  SUVEREN_MCP_INTERNAL_URL: (IT_POLICY_SET ? undefined : process.env.SUVEREN_MCP_INTERNAL_URL) ?? `http://127.0.0.1:${MCP_PORT}`,
  HAP_UI_DIST: UI_DIST,
  SUVEREN_MANIFESTS_DIR: MANIFESTS_DIR,
  SUVEREN_PROFILES_DIR: PROFILES_DIR,
  SUVEREN_BUILTIN_GUIDES_DIR: BUILTIN_GUIDES_DIR,
  // The shared CP↔MCP secret is NOT in this environment: it goes to each child over a pipe on file
  // descriptor 3 (below), so it is on no command line and in no environment a process listing can show.
  // The child is only told that a secret waits there.
  SUVEREN_INTERNAL_SECRET_FD: '3',
  // Simulation mode — IT policy (see lib/policy.mjs) wins UNCONDITIONALLY,
  // ahead of even an explicit env var: that is what "locked" means. Below
  // that: an explicit env var (set directly, or by `start --simulation`
  // setting process.env for THIS run — see bundle/bin/suveren-gateway.js)
  // wins; otherwise the saved config.json value, which is what
  // `suveren-gateway simulation on|off` changes for every future
  // start/restart, including autostart (which spawns this file directly,
  // bypassing the CLI's own flag handling).
  SUVEREN_SIMULATION:
    readPolicy().policy.simulation !== undefined
      ? (readPolicy().policy.simulation ? '1' : '0')
      : (process.env.SUVEREN_SIMULATION ?? (resolveSimulation(DATA_DIR) ? '1' : '0')),
  // Device keys: an explicit SUVEREN_DEVICE_KEYS stands; otherwise ON when the data dir was set up with them, and
  // ON for a new gateway on this computer (saved in config.json). An existing API-key gateway, a container or a
  // gateway bound beyond this computer stays as before. See resolveDeviceKeys in lib/config.mjs.
  ...(DEVICE_KEYS ? { SUVEREN_DEVICE_KEYS: DEVICE_KEYS } : {}),
  // Passed by the login service (see bundle/lib/autostart-templates.mjs) so the
  // control-plane knows a human is NOT sitting in front of a terminal watching
  // it start — that is when a locked gateway needs to announce itself.
  ...(process.argv.includes('--autostart') ? { SUVEREN_AUTOSTART: '1' } : {}),
  // One secret for both children (below). It travels by pipe; the children's environment never carries it,
  // in any spelling.
  SUVEREN_INTERNAL_SECRET: undefined,
});

// An operator may name the secret (the smoke tests call /internal from outside and need to know it).
const INTERNAL_SECRET = process.env.SUVEREN_INTERNAL_SECRET || randomHex(32);

/** Start a child with the secret on a pipe at fd 3, then close the pipe. */
function spawnWithSecret(script) {
  const child = spawn(
    process.execPath,
    // No debugger on SIGUSR1: the control plane holds the unlocked vault, the MCP server every connector login.
    [...childNodeFlags(), script],
    // windowsHide: on Windows 11 ARM (x64 emulation) these children otherwise got
    // their own visible console windows even under a hidden parent — seen in CI
    // and in a real ARM VM. No effect on macOS/Linux; output still goes to stdio.
    // fd 4: an IPC channel the child only watches. The operating system closes it when this process dies, also by
    // kill -9, and the child then stops (lib/supervisor-watch.ts): no half outlives its supervisor (re-check R1 F2).
    { env, stdio: ['inherit', 'inherit', 'inherit', 'pipe', 'ipc'], windowsHide: true },
  );
  child.stdio[3].on('error', () => {}); // a child that died before reading is handled by its exit event
  child.stdio[3].end(INTERNAL_SECRET);
  return child;
}

const MCP_SCRIPT = join(__dirname, 'dist', 'mcp-server', 'http.mjs');
const cp = spawnWithSecret(join(__dirname, 'dist', 'control-plane', 'index.mjs'));
const mcp = spawnWithSecret(MCP_SCRIPT);

const children = [
  { name: 'control-plane', proc: cp },
  { name: 'mcp-server', proc: mcp },
];

// Re-executed for a saved --ca-file (above): this process is itself a child. When the outer one dies (kill -9 of the pid
// the login service knows), stop both halves and exit, as the halves do when this process dies (supervisor-watch.ts).
if (process.channel) {
  process.channel.unref();
  process.once('disconnect', () => {
    console.error('[suveren-gateway] The outer process is gone; stopping.');
    stopping = true;
    if (portRetryTimer) { clearTimeout(portRetryTimer); portRetryTimer = null; }
    for (const { proc } of children) if (proc.exitCode === null) proc.kill('SIGTERM');
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}

// The MCP server's port held by another program (lib/mcp-port-held.mjs, re-check R1 F3): the control plane stays open,
// is told so (it shows it on the page), and the MCP server is tried again later — no restart loop of both halves that
// hides the reason. Only before the MCP server ever listened.
let portRetries = 0;
let portRetryTimer = null;
let portHeld = false;
let mcpEverListened = false;
let stopping = false;

function tellControlPlane() {
  const cpProc = children[0].proc;
  if (!cpProc.connected) return;
  try { cpProc.send({ type: MCP_PORT_STATE_MSG, held: portHeld, port: Number(MCP_PORT) }); } catch { /* it is exiting */ }
}
cp.on('message', (m) => { if (m && m.type === MCP_PORT_STATE_QUERY) tellControlPlane(); });

// If either child dies, take down the other one and exit. Docker / launchd
// will then decide whether to restart us. One exception: the MCP server's port held by another program (above).
let firstExitCode = null; // the first child's exit decides this process's exit code; the later exit (the one we asked for) must not change it
function watchChild(entry) {
  if (entry.name === 'mcp-server') {
    entry.proc.on('message', (m) => {
      if (!m || m.type !== MCP_LISTENING_MSG) return;
      mcpEverListened = true;
      if (portHeld) { portHeld = false; tellControlPlane(); }
    });
  }
  entry.proc.on('exit', (code, signal) => {
    const cpProc = children[0].proc;
    const wait = entry.name === 'mcp-server' && firstExitCode === null
      ? portHeldRetryMs({ code, stopping, controlPlaneAlive: cpProc.exitCode === null && cpProc.signalCode === null, mcpEverListened, retries: portRetries })
      : null;
    if (wait !== null) {
      portRetries += 1;
      portHeld = true;
      tellControlPlane();
      console.error(`[suveren-gateway] Port ${MCP_PORT} is used by another program, so the AI connection is not running. ` +
        `The page stays open and says so. Trying again in ${wait / 1000} s.`);
      portRetryTimer = setTimeout(() => {
        portRetryTimer = null;
        if (stopping) return;
        entry.proc = spawnWithSecret(MCP_SCRIPT);
        watchChild(entry);
      }, wait);
      return;
    }
    console.error(`[suveren-gateway] ${entry.name} exited (code=${code} signal=${signal}); shutting down`);
    if (firstExitCode !== null) return;
    stopping = true;
    if (portRetryTimer) { clearTimeout(portRetryTimer); portRetryTimer = null; }
    const exitCode = code ?? (signal ? 1 : 0);
    firstExitCode = exitCode;
    const waiting = [];
    for (const other of children) {
      if (other !== entry && other.proc.exitCode === null && other.proc.signalCode === null) {
        waiting.push(new Promise((resolve) => other.proc.once('exit', resolve)));
        other.proc.kill('SIGTERM');
      }
    }
    // Wait (at most 10 s) for the other child to finish its own shutdown: the MCP server ends a running connector install
    // before it exits, and `suveren-gateway stop` waits only for this process.
    if (waiting.length === 0) process.exit(exitCode);
    const bound = setTimeout(() => process.exit(exitCode), 10_000);
    Promise.all(waiting).then(() => { clearTimeout(bound); process.exit(exitCode); });
  });
}
for (const entry of children) watchChild(entry);

// Forward graceful-shutdown signals to children so they get a chance to
// flush state. Windows doesn't deliver SIGTERM the same way; SIGINT works.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    stopping = true;
    if (portRetryTimer) { clearTimeout(portRetryTimer); portRetryTimer = null; }
    for (const { proc } of children) if (proc.exitCode === null && proc.signalCode === null) proc.kill(sig);
  });
}

console.error(`[suveren-gateway] up — UI+API: http://localhost:${CP_PORT}  ·  MCP: http://localhost:${MCP_PORT}`);

function randomHex(bytes) {
  const arr = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}
