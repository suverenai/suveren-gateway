#!/usr/bin/env node
/**
 * suveren-gateway CLI — wraps `node server.js` with start/stop/status/logs.
 *
 * Foreground by default (Ctrl+C stops). Pass --detach for a daemonized
 * run that writes a PID file and a log file under ~/.suveren/.
 *
 * Cross-platform: macOS, Linux, Windows. Uses os.homedir() everywhere
 * (no $HOME dependency). Process-existence checks via process.kill(pid, 0)
 * which Node implements consistently across platforms.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { secureDataDir, DataDirRefused } from '../lib/data-dir-secure.mjs';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, unlinkSync, statSync, renameSync } from 'node:fs';
import { homedir, platform, tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildLaunchAgentPlist, buildMacLauncher, buildSystemdUnit, buildWindowsTaskXml, serviceOwnsInstall, parseWhoamiSid, windowsTaskName, WINDOWS_LEGACY_TASK_NAME } from '../lib/autostart-templates.mjs';
import { keepUsedAuthorityServer, keptAuthorityServerLine } from '../lib/as-url-migration.mjs';
import { asInUseLine } from '../lib/as-in-use-words.mjs';
import { describeAsUrl, testServerStartNote, readConfig, writeConfig, validateAsUrl, validateCaFile, validateAppOrigin, validateProxyUrl, validatePinTls, resolveProxyUrl, resolveAsUrl, resolveAsUrlWithSource, resolvePinTls, resolvePinTlsExpectedFingerprint, resolveSimulation, resolveDeviceKeys } from '../lib/config.mjs';
import { applyProxyEnv } from '../lib/apply-proxy-env.mjs';
import { unlockWith } from '../lib/unlock-words.mjs';
import { asHostOf, asHostText } from '../lib/as-host-words.mjs';
import { createInterface } from 'node:readline/promises';
import { readPairing as readAsPairing, recordTlsPin, formatFingerprint, normalizeFingerprint } from '../lib/as-pairing.mjs';
import { unsupportedNodeReason } from '../lib/node-version.mjs';
import { readPolicy, isPolicyLocked, judgePolicyFileByAccessList, PolicyUnreadableError, policyUnreadableLine } from '../lib/policy.mjs';
import { claimFragment, openerFragment, touchOpenerFragment } from '../lib/claim-fragment.mjs';
import { handoffUrl } from '../lib/handoff.mjs';
import { browserLaunch } from '../lib/open-browser.mjs';
import { OPENER_TTL_MS } from '../lib/first-start-opener.mjs';
import { openLogForAppend } from '../lib/log-file.mjs';
import { isPidAlive, judgePid, parsePid, parseStartRecord, processStartTime, startRecordText } from '../lib/process-identity.mjs';
import { keepSettingsAfterMove, SETTINGS_FILE } from '../lib/reset-pending.mjs';
import { resolveInstallSettings, describeSource, installSettingsLocation, validatePort, validateDataDir, writeInstallSettings } from '../lib/install-settings.mjs';
import { checkDataDir, isDataFileFormatError } from '../lib/data-format.mjs';
import { waitForFreePorts } from '../lib/free-ports.mjs';

// Before any command: on an unsupported Node the connectors cannot run (see
// lib/node-version.mjs), so refuse with the reason instead of starting.
const nodeReason = unsupportedNodeReason(process.versions.node);
if (nodeReason) {
  console.error(nodeReason);
  process.exit(1);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(__dirname, '..');
const SERVER_ENTRY = join(PKG_ROOT, 'server.js');

// Ports + data folder: IT policy > env > saved install setting > default
// (lib/install-settings.mjs — the same resolver server.js uses, so the CLI
// and the running gateway always agree). An invalid value stops every
// command except `config` and `help`, which stay usable so the person can
// see and fix it.
const COMMAND = process.argv[2] ?? 'help';
const TOLERANT = ['config', 'help', '--help', '-h'].includes(COMMAND);
// `check-manifest --as-it` and `--fingerprints` are IT's, run as an administrator who can write IT's policy file: the policy
// read below judges that file as the command itself does (apps/mcp-server/bin/check-manifest-cli.ts), or it would warn that
// IT's own file does not count. Nothing else in this process uses the policy before that command ends.
const IT_CHECK = COMMAND === 'check-manifest' && process.argv.slice(3).some((a) => a === '--as-it' || a === '--fingerprints');
if (IT_CHECK) judgePolicyFileByAccessList(true);
let INSTALL;
try {
  // An unreadable IT policy does not stop IT's own check here: the command reads the policy itself and ends with its stop line (exit 2).
  INSTALL = resolveInstallSettings({ tolerant: TOLERANT, ignoreUnreadablePolicy: IT_CHECK });
} catch (err) {
  if (err instanceof PolicyUnreadableError) {
    // IT's file: the person cannot change it, so no `config set` advice.
    console.error(policyUnreadableLine(err));
  } else if (isDataFileFormatError(err)) {
    // Saved by a newer gateway: `config set` is refused for it too, so no `config set` advice.
    console.error(err.message);
  } else {
    console.error(err instanceof Error ? err.message : String(err));
    console.error('Fix it with `suveren-gateway config set …` — see `suveren-gateway config help`.');
  }
  process.exit(1);
}
for (const warning of INSTALL.errors) console.error(`Warning: ${warning}`);

const DATA_DIR = INSTALL.dataDir;
const PID_FILE = join(DATA_DIR, 'gateway.pid');
// The gateway's start time, beside the PID file (lib/process-identity.mjs): `stop` must recognise a pid the system has
// since given to another program.
const PID_START_FILE = join(DATA_DIR, 'gateway.pid-start');
const LOG_FILE = join(DATA_DIR, 'gateway.log');

const SUVEREN_PORT = String(INSTALL.cpPort);
const MCP_PORT = String(INSTALL.mcpPort);

/** Version of THIS CLI (the binary on disk). Compared against the
 *  running gateway's version inside `status` so users see a mismatch
 *  after an upgrade and know to restart. */
let CLI_VERSION = '';
try {
  const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'));
  CLI_VERSION = pkg.version ?? '';
} catch {
  /* package.json missing → leave empty, just skip the mismatch check */
}

// ─── Subcommands ────────────────────────────────────────────────────────

/**
 * Dispatch runs at the BOTTOM of this file, not here.
 *
 * Top-level `const` declarations are not hoisted, so dispatching from this
 * point ran every subcommand before the constants below it were initialised.
 * `service` referenced one and threw "Cannot access 'LAUNCH_AGENT_LABEL'
 * before initialization" on every invocation — the feature had never worked on
 * any platform, and nothing tested it. See main() at the end of the file.
 */

// ─── Implementations ────────────────────────────────────────────────────

/** Value following a `--flag` in an argv array, or undefined if absent. */
function flagValue(args, name) {
  const i = args.indexOf(name);
  if (i === -1 || i === args.length - 1) return undefined;
  return args[i + 1];
}

/**
 * The TLS SPKI fingerprint currently on file for `asUrl`, if any — either a
 * real, verified pin (as-pairing.json, captured at a past sign-in) or a
 * staged-but-not-yet-verified one (config.json's `pinTlsExpectedFingerprint`
 * — set by a PRIOR `--expect-fingerprint` run before any pairing existed).
 * The pairing value always wins when both are present.
 */
function currentTlsFingerprintHex(dataDir, asUrl) {
  const pairing = readAsPairing(dataDir);
  if (pairing && pairing.asUrl === asUrl && pairing.tlsSpkiPinHex) return pairing.tlsSpkiPinHex;
  return resolvePinTlsExpectedFingerprint(dataDir);
}

function printFingerprintHowTo(asUrl) {
  let host = asUrl;
  try { host = new URL(asUrl).host; } catch { /* keep the raw string */ }
  // A company's own server: its administrator can read the fingerprint out. suveren.ai: no one to ask, the person checks it.
  const ownServer = host !== 'suveren.ai' && host !== 'www.suveren.ai';
  console.error(ownServer
    ? `Obtain the Authority Server's OWN fingerprint independently — e.g. ask your administrator over\nthe phone, or run this yourself on a network you already trust:`
    : `Obtain the Authority Server's OWN fingerprint independently: run this yourself on a network\nyou already trust:`);
  console.error(``);
  console.error(`  openssl s_client -connect ${host} </dev/null 2>/dev/null \\`);
  console.error(`    | openssl x509 -pubkey -noout \\`);
  console.error(`    | openssl pkey -pubin -outform der \\`);
  console.error(`    | openssl dgst -sha256`);
  console.error(``);
  console.error(`Compare it against the value shown above (if any) BEFORE re-running this with --expect-fingerprint.`);
}

/**
 * Mandatory out-of-band check for enabling pin-tls (opt-in TLS certificate
 * pinning) — shared by `start --pin-tls` and `config set pin-tls on`.
 * Without this, turning pin-tls on would either silently trust whatever
 * certificate the Authority Server happens to present at the next sign-in
 * (defeating the whole point of pinning) or require a SEPARATE manual
 * verification step a script could skip. `--expect-fingerprint` makes the
 * operator state, on the command line, the value they already checked
 * out-of-band — refusing outright when it's missing or doesn't match
 * whatever is already on file.
 *
 * Returns the normalized (lowercase, no separators) hex fingerprint to
 * commit, or exits the process (code 1) having already printed why.
 */
function requireConfirmedFingerprint(args, asUrl) {
  const flag = flagValue(args, '--expect-fingerprint');
  const existingHex = currentTlsFingerprintHex(DATA_DIR, asUrl);

  if (!flag) {
    console.error(`--expect-fingerprint is required to enable pin-tls — this is the Authority Server's TLS`);
    console.error(`certificate public-key fingerprint (SHA-256 of the leaf SPKI), checked over a second`);
    console.error(`channel BEFORE trusting it, not just whatever this gateway happens to see on the wire.`);
    console.error(``);
    if (existingHex) {
      console.error(`Currently on file for ${asUrl}:`);
      console.error(`  ${formatFingerprint(existingHex)}`);
      console.error(``);
    }
    printFingerprintHowTo(asUrl);
    process.exit(1);
  }

  const norm = normalizeFingerprint(flag);
  if (!norm.ok) {
    console.error(`Invalid --expect-fingerprint: ${norm.error}`);
    process.exit(1);
  }

  if (existingHex && existingHex !== norm.hex) {
    console.error(`--expect-fingerprint does not match the fingerprint already on file for ${asUrl}:`);
    console.error(`  on file:  ${formatFingerprint(existingHex)}`);
    console.error(`  provided: ${formatFingerprint(norm.hex)}`);
    console.error(``);
    console.error(`If the Authority Server's certificate changed INTENTIONALLY (a new key, not just a`);
    console.error(`renewal), clear the pairing (${join(DATA_DIR, 'as-pairing.json')}) and sign in again to`);
    console.error(`re-pin it, then re-run this command with the new fingerprint.`);
    process.exit(1);
  }

  return norm.hex;
}

/**
 * Commit a confirmed fingerprint: into the existing pairing record
 * (as-pairing.json) when one exists for this URL, so it is enforced from
 * the very next connection on — or, when no pairing exists yet (nothing to
 * attach a TLS pin to), staged in config.json's `pinTlsExpectedFingerprint`
 * for the control plane to enforce at the NEXT sign-in's challenge (see
 * checkAsKeyBeforeLogin in apps/control-plane/src/routes/auth.ts), which
 * moves it into as-pairing.json and clears the staging field once it
 * verifies.
 */
function commitConfirmedFingerprint(dataDir, asUrl, hex) {
  if (recordTlsPin(dataDir, asUrl, hex)) return 'pinned';
  writeConfig(dataDir, { pinTlsExpectedFingerprint: hex });
  return 'staged';
}

async function start(args) {
  const detach = args.includes('--detach') || args.includes('-d');
  // A data file saved by a newer gateway: refuse before this command writes anything into the folder (flags into config.json,
  // the kept Authority Server, the pid and the log). server.js checks again (V10, lib/data-format.mjs).
  const refused = checkDataDir(DATA_DIR, [join(process.env.SUVEREN_INTEGRATIONS_DIR ?? join(DATA_DIR, 'integrations'), 'current-tree.json')]);
  if (refused.length > 0) {
    for (const r of refused) console.error(r.message);
    process.exit(1);
  }

  // --as-url / --ca-file: VALIDATE now (fail fast on bad input regardless of
  // whether a start would even be possible), but do not SAVE yet — see below,
  // after the already-running / port-in-use checks. Saving here unconditionally
  // meant `start --as-url X` against an already-running gateway silently
  // overwrote the saved config for an instance that never actually started
  // with it, which is confusing to unwind (the saved value looks right, but
  // nothing running reflects it).
  const asUrlFlag = flagValue(args, '--as-url');
  let asUrlToSave = null;
  if (asUrlFlag) {
    const v = validateAsUrl(asUrlFlag);
    if (!v.ok) {
      console.error(`Invalid --as-url: ${v.error}`);
      process.exit(1);
    }
    asUrlToSave = v.url;
  }

  const caFileFlag = flagValue(args, '--ca-file');
  let caFileToSave = null;
  if (caFileFlag) {
    const v = validateCaFile(caFileFlag);
    if (!v.ok) {
      console.error(`Invalid --ca-file: ${v.error}`);
      process.exit(1);
    }
    caFileToSave = v.path;
  }

  const proxyFlag = flagValue(args, '--proxy');
  let proxyToSave = null;
  if (proxyFlag) {
    refuseIfLockedByPolicy('proxy', 'proxy');
    const v = validateProxyUrl(proxyFlag);
    if (!v.ok) {
      console.error(`Invalid --proxy: ${v.error}`);
      process.exit(1);
    }
    proxyToSave = v.url;
  }

  // --pin-tls: a boolean flag (turns TLS certificate pinning ON — there is
  // no `start --pin-tls off`; use `config set pin-tls off` for that).
  // Validated against the EFFECTIVE as-url for this very start (the flag
  // above, if given, wins over whatever is saved) — enabling it for an
  // http:// Authority Server has nothing to pin. Also requires
  // --expect-fingerprint (the mandatory out-of-band check — see
  // requireConfirmedFingerprint) before it can be turned on at all.
  const pinTlsFlag = args.includes('--pin-tls');
  let pinTlsToSave = null;
  let confirmedFingerprintHex = null;
  if (pinTlsFlag) {
    const pinAsUrl = asUrlToSave ?? effectiveAsUrlOrExit();
    const v = validatePinTls(pinAsUrl);
    if (!v.ok) {
      console.error(`Invalid --pin-tls: ${v.error}`);
      process.exit(1);
    }
    confirmedFingerprintHex = requireConfirmedFingerprint(args, pinAsUrl);
    pinTlsToSave = true;
  }

  // --simulation: the safe direction (turning OFF real systems), so — unlike
  // `simulation off` — this needs no confirmation. Only ever turns it ON;
  // there is no `start --no-simulation` (use `simulation off` for that, which
  // DOES require confirmation, since that direction makes real systems
  // reachable again).
  const simulationFlag = args.includes('--simulation');

  if (await isAlreadyRunning()) {
    console.error(`suveren-gateway is already running (pid ${readPid()}). Use \`suveren-gateway stop\` first or \`suveren-gateway restart\`.`);
    process.exit(1);
  }

  // The PID file only knows about instances THIS CLI started. A gateway
  // started by the login service — or from another shell — leaves none, so the
  // check above passes, we spawn, the child dies instantly with EADDRINUSE,
  // and its error goes only to the log. The user gets "started (pid N)" for a
  // process that is already dead. Ask the port, not just the file.
  const pageTakenOn = await portTakenOn(SUVEREN_PORT);
  if (pageTakenOn === '::1') {
    // Only the IPv6 side: not an earlier gateway (that holds both), so say what it means.
    // Approved 2026-12-29 (text round item 43 B, terminal).
    console.error(`Another program already uses port ${SUVEREN_PORT} on this computer (address [::1]). Browsers would send the gateway's page to it, so the gateway does not start.`);
    console.error(`Stop that program, or use another port: suveren-gateway config set port 3410`);
    process.exit(1);
  }
  if (pageTakenOn) {
    console.error(`Port ${SUVEREN_PORT} is already in use.`);
    console.error(``);
    if (serviceRunning()) {
      // Do not suggest uninstalling autostart: that removes a feature the user
      // asked for in order to solve a problem that needs a restart. After an
      // upgrade the files on disk are new and the running process is not.
      console.error(`The login service is already running the gateway, so there is nothing to start.`);
      console.error(``);
      console.error(`  Pick up an update:     suveren-gateway restart`);
      console.error(`  Check what is running: suveren-gateway status`);
      console.error(`  Remove autostart:      suveren-gateway service uninstall`);
    } else {
      console.error(`Something is already serving there — most likely a gateway started from`);
      console.error(`another terminal, which leaves no PID file for this CLI to find.`);
      console.error(``);
      console.error(`  Check what it is:      suveren-gateway status`);
      console.error(`  Or use another port:   suveren-gateway config set port 3410`);
    }
    process.exit(1);
  }

  // The MCP port too: before this check, a taken MCP port let the gateway
  // "start", then its MCP server died on EADDRINUSE and took the rest down
  // with it — reported only in the log.
  const mcpTakenOn = await portTakenOn(MCP_PORT);
  if (mcpTakenOn) {
    console.error(`Port ${MCP_PORT} (for AI assistants, MCP) is already in use${mcpTakenOn === '::1' ? ' on [::1], this computer\'s IPv6 address for itself' : ''}.`);
    console.error(``);
    console.error(`  Use another port:   suveren-gateway config set mcp-port 3440`);
    process.exit(1);
  }

  ensureDataDir();

  // NOW save — a start we know is actually going to happen. Also override
  // process.env for the child we're about to spawn: that's what makes
  // "flag > env" actually true (without it, a pre-existing SUVEREN_AS_URL in
  // the caller's shell would still win inside the child, since the resolver
  // there reads env before saved config).
  if (asUrlToSave) {
    writeConfig(DATA_DIR, { asUrl: asUrlToSave });
    process.env.SUVEREN_AS_URL = asUrlToSave;
    console.log(`Authority Server: ${asUrlToSave} (saved — future \`start\` calls keep this without the flag)`);
  }
  if (caFileToSave) {
    writeConfig(DATA_DIR, { caFile: caFileToSave });
    console.log(`CA file: ${caFileToSave} (saved — applied to every process this gateway starts)`);
  }
  if (proxyToSave) {
    writeConfig(DATA_DIR, { proxyUrl: proxyToSave });
    process.env.HTTP_PROXY ??= proxyToSave;
    process.env.HTTPS_PROXY ??= proxyToSave;
    console.log(`Proxy: ${proxyToSave} (saved — applied to every process this gateway starts, unless HTTP_PROXY/HTTPS_PROXY is already set)`);
  }
  if (pinTlsToSave) {
    const pinAsUrl = asUrlToSave ?? effectiveAsUrl();
    const committed = commitConfirmedFingerprint(DATA_DIR, pinAsUrl, confirmedFingerprintHex);
    writeConfig(DATA_DIR, { pinTls: true });
    console.log(`TLS pinning: ON (fingerprint ${formatFingerprint(confirmedFingerprintHex)} confirmed)`);
    console.log(
      committed === 'pinned'
        ? `  Enforced from your next connection on.`
        : `  Staged — the first sign-in's challenge must match it (refused otherwise); it then becomes the permanent pin.`,
    );
  }
  // The same one-time step server.js runs (lib/as-url-migration.mjs), here first so the hint below is true for a
  // gateway set up while suveren.ai was the default.
  try {
    const kept = keepUsedAuthorityServer(DATA_DIR, { installAsUrl: INSTALL.asUrl });
    if ('kept' in kept) console.log(keptAuthorityServerLine(kept.kept));
  } catch { /* server.js tries again and logs why */ }
  if (!asUrlToSave) {
    // Never stops the start (autostart, a silent install and CI must start too): it names the server in use, or says
    // what is missing.
    const inUse = asInUseNow();
    if (inUse === undefined) for (const line of NO_AS_HINT) console.log(line);
    else if (inUse) console.log(inUse);
  }
  if (simulationFlag) {
    writeConfig(DATA_DIR, { simulation: true });
    console.log(`Simulation mode: ON (saved) — every connector without a manifest "simulation" marker will be blocked.`);
  }

  if (detach) {
    let out;
    try {
      out = openLogForAppend(DATA_DIR); // owner-only (0600), never through a link
    } catch (err) {
      console.error(err?.code === 'ELOOP'
        ? `${LOG_FILE} is a link to another file. The gateway writes its log only to its own file: remove the link, then start again.` // text round item 44.5 B
        : `Cannot open the log ${LOG_FILE}: ${err?.message ?? err}`);
      process.exit(1);
    }
    const child = spawn(process.execPath, [SERVER_ENTRY], {
      detached: true,
      stdio: ['ignore', out, out],
      env: process.env,
      // Windows: `detached` gives the child its OWN console, which shows as a
      // window for the gateway's whole lifetime — and closing it kills the
      // gateway. Output goes to the log file anyway, so hide it. No effect
      // on macOS/Linux.
      windowsHide: true,
    });
    writeFileSync(PID_FILE, String(child.pid), 'utf8');
    const startTime = processStartTime(child.pid);
    if (startTime) writeFileSync(PID_START_FILE, startRecordText(child.pid, startTime), 'utf8');
    else safeUnlink(PID_START_FILE);
    child.unref();

    // "started" must mean SERVING. A detached child that dies on startup takes
    // its error to the log, so reporting success on spawn alone hands the user
    // a pid that no longer exists and a browser tab that will not connect.
    const serving = await waitForListening(SUVEREN_PORT, 20_000);
    if (!serving) {
      removePidFile();
      console.error(`suveren-gateway failed to start — nothing is listening on ${SUVEREN_PORT}.`);
      console.error(``);
      console.error(`  Log:  ${LOG_FILE}`);
      console.error(`  Last lines:`);
      try {
        const tail = readFileSync(LOG_FILE, 'utf8').trimEnd().split('\n').slice(-8);
        for (const line of tail) console.error(`    ${line}`);
      } catch { /* no log yet */ }
      process.exit(1);
    }

    console.log(`suveren-gateway started (pid ${child.pid})`);
    console.log(``);
    // The setup code only to a person at a terminal: stdout that is a file or a pipe gets the address without it.
    console.log(`  → Open in your browser:  http://localhost:${SUVEREN_PORT}${process.stdout.isTTY ? claimFragment(DATA_DIR) : ''}   (or run: suveren-gateway open)`);
    console.log(``);
    console.log(`  Logs:  ${LOG_FILE}`);
    console.log(`  Stop:  suveren-gateway stop`);
    const note = startTestServerNote();
    if (note) { console.log(``); console.log(note); }
  } else {
    // Foreground — replace this CLI process with server.js's stdio.
    console.log(`Starting suveren-gateway… open http://localhost:${SUVEREN_PORT} once "up" appears below, or run \`suveren-gateway open\` in another terminal. Ctrl+C to stop.`);
    console.log(``);
    const note = startTestServerNote();
    if (note) { console.log(note); console.log(``); }
    const child = spawn(process.execPath, [SERVER_ENTRY], {
      stdio: 'inherit',
      env: process.env,
    });
    child.on('exit', (code, signal) => {
      process.exit(code ?? (signal ? 1 : 0));
    });
    // Forward signals so Ctrl+C cleanly terminates the gateway.
    for (const sig of ['SIGINT', 'SIGTERM']) {
      process.on(sig, () => child.kill(sig));
    }
  }
}

/** The test-server note for the Authority Server this start uses (flag and env already applied above); none for another server. */
function startTestServerNote() {
  try { return testServerStartNote(effectiveAsUrl()); } catch { return null; }
}

async function stop() {
  let pid = readPid();
  // A PID file that names no gateway: left from before a reboot (no process), or the gateway ended without removing
  // it and the system has given the number to another program. Ignore it here, so a gateway the login service started
  // since is still found below; the other program is never signalled.
  const staleState = pid ? judgePid(pid, readPidStartTime(pid)) : null;
  const stalePid = pid && staleState !== 'ours' ? pid : null;
  if (stalePid) { removePidFile(); pid = null; }
  // A service-managed gateway writes no PID file. Reporting "not running" while
  // it serves requests is the most misleading thing this CLI can say, and it is
  // what sent an upgrade into a port conflict it could not explain.
  // Autostart was removed while the gateway it started kept serving (by
  // design: `service uninstall` never stops it). Nothing will restart it now,
  // so `stop` is the only way left to end it, and the one the uninstall
  // message points to. Without this, Linux and macOS answered "To stop it for
  // good: suveren-gateway service uninstall" (already done, so a loop), and
  // Windows answered "not running (no PID file)" while it served.
  if (!pid && uninstalledServiceInstanceRunning()) {
    if (!await stopUninstalledServiceInstance()) {
      console.error('suveren-gateway did not stop within 30 seconds. It is still running.'); // text round item 46.2 B
      process.exit(1);
    }
    console.log('suveren-gateway stopped (it was started by autostart, which is already off).'); // text round item 46.1 A
    return;
  }
  if (!pid && serviceRunning()) {
    console.error('suveren-gateway is running under the login service, which this command does not manage.');
    console.error('');
    console.error('  To pick up an update:   suveren-gateway restart');
    console.error('  To stop it for good:    suveren-gateway service uninstall');
    process.exit(1);
  }
  if (!pid && stalePid) {
    console.error(staleState === 'other'
      ? `Stale PID file (process ${stalePid} is another program now, not the gateway) — left it alone, cleaning up.`
      : `Stale PID file (process ${stalePid} not running) — cleaning up.`);
    process.exit(0);
  }
  if (!pid) {
    console.error('suveren-gateway is not running (no PID file).');
    process.exit(1);
  }
  try {
    if (platform() === 'win32') {
      // Windows has no POSIX signals: process.kill(pid, 'SIGTERM') is mapped to
      // TerminateProcess, so (a) server.js's shutdown handler never runs and
      // (b) only the parent dies — the CP + MCP children, and every downstream
      // MCP integration they spawned, are orphaned and keep holding the ports
      // and the data dir. `taskkill /T` walks the whole tree; /F is required
      // because a detached process has no console to receive a close event.
      // Graceful shutdown is not reachable here, which is exactly why the tree
      // kill is: nothing else will reap the children.
      const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      // taskkill exits 128 when the process is already gone — that is a
      // successful stop, not a failure.
      if (res.status !== 0 && isPidAlive(pid)) {
        throw new Error(`taskkill exited ${res.status ?? res.error?.message}`);
      }
    } else {
      process.kill(pid, 'SIGTERM');
      // Give it up to 5s to exit cleanly. server.js's SIGTERM handler
      // propagates to the CP + MCP children, which shut their integrations
      // down — so on POSIX the tree unwinds itself.
      for (let i = 0; i < 50; i++) {
        await sleep(100);
        if (!isPidAlive(pid)) break;
      }
      if (isPidAlive(pid)) {
        console.error(`Process ${pid} did not exit after SIGTERM — sending SIGKILL.`);
        // The WHOLE GROUP (negative pid), not just this one process: `pid`
        // here is always a `--detach`-spawned process, which Node makes the
        // leader of a new process group (`detached: true`). SIGKILL cannot be
        // caught or relayed — sending it to just the top pid (which, with a
        // saved --ca-file, is the re-exec parent from server.js) killed it
        // instantly with no chance to forward the signal, orphaning the
        // re-exec'd child and everything IT spawned (control-plane, MCP
        // server, every integration). `-pid` reaches all of them in one shot.
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // ESRCH (group already gone) or an environment where group-kill
          // isn't permitted — fall back to the single pid so this can't throw
          // its way out of stop() entirely.
          process.kill(pid, 'SIGKILL');
        }
      }
    }
    removePidFile();
    console.log(`suveren-gateway stopped (pid ${pid}).`);
  } catch (err) {
    console.error(`Failed to stop pid ${pid}:`, err.message);
    process.exit(1);
  }
}

/**
 * The page is open, but the AI connection may not be: another program holds its port (/health `mcpPortHeld`, re-check
 * R1 F3). `status` must not read as all fine then. Nothing for a gateway that does not report it.
 */
function printAiConnection(body) {
  const held = body?.mcpPortHeld;
  if (!held || held.state !== 'other_program' || !Number.isInteger(held.port)) return;
  // Re-check R1 F3 ("status says running"); text round 2027-01-01.
  console.log(`  AI connection: not working. Another program uses port ${held.port}, so your AI cannot reach the gateway.`);
}

async function status() {
  const pid = readPid();
  if (!pid) {
    // No PID file does NOT mean not running: when the login service owns the
    // gateway, launchd/systemd/Task Scheduler spawn server.js directly and
    // nothing writes one. Ask the port before declaring it dead — otherwise
    // status contradicts a gateway that is plainly serving requests.
    try {
      const res = await fetch(`http://127.0.0.1:${SUVEREN_PORT}/health`, {
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) {
        const body = await res.json();
        console.log('suveren-gateway: running (managed by the login service)');
        console.log(`  UI:           http://localhost:${SUVEREN_PORT}`);
        console.log(`  Vault:        ${body.vaultUnlocked ? 'unlocked' : 'locked'}`);
        console.log(`  Simulation:   ${body.simulation ? 'on — real systems are blocked' : 'off'}`);
        console.log(`  Version:      ${body.version ?? 'unknown'} (running)`);
        printAiConnection(body);
        console.log(`  Service:      suveren-gateway service status`);
        return;
      }
    } catch {
      /* nothing listening — genuinely not running */
    }
    console.log('suveren-gateway: not running (no PID file).');
    process.exit(3);
  }
  const state = judgePid(pid, readPidStartTime(pid));
  if (state !== 'ours') {
    console.log(state === 'gone'
      ? `suveren-gateway: stale PID file (process ${pid} not running).`
      : `suveren-gateway: stale PID file (process ${pid} is another program now, not the gateway).`);
    process.exit(3);
  }
  // Probe the health endpoint to confirm it's actually serving.
  try {
    const res = await fetch(`http://127.0.0.1:${SUVEREN_PORT}/health`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    console.log(`suveren-gateway: running (pid ${pid})`);
    console.log(`  UI:           http://localhost:${SUVEREN_PORT}`);
    console.log(`  Vault:        ${body.vaultUnlocked ? 'unlocked' : 'locked'}`);
    console.log(`  Simulation:   ${body.simulation ? 'on — real systems are blocked' : 'off'}`);
    console.log(`  Version:      ${body.version ?? 'unknown'} (running)`);
    if (CLI_VERSION) console.log(`                ${CLI_VERSION} (installed CLI)`);
    printAiConnection(body);
    if (CLI_VERSION && body.version && body.version !== CLI_VERSION && body.version !== 'dev') {
      console.log('');
      console.log(`  ⚠  Running version differs from the installed CLI.`);
      console.log(`     Restart to pick up the new code: suveren-gateway restart`);
    }
    if (body.updateAvailable) {
      console.log('');
      console.log(`  Update available — see banner in the UI for the upgrade command.`);
    }
  } catch (err) {
    console.log(`suveren-gateway: pid ${pid} alive but /health unreachable (${err.message})`);
    process.exit(2);
  }
}

async function restart() {
  // The service manager owns the process when autostart is installed, and it
  // leaves no PID file — so this must be asked FIRST or the checks below all
  // conclude, wrongly, that nothing is running.
  // Started by an autostart that has since been removed: the service manager
  // can no longer restart it (Linux: the unit is gone; Windows: the task is
  // gone), so end it and start it the manual way.
  const pid = readPid();
  const ours = pid ? judgePid(pid, readPidStartTime(pid)) === 'ours' : false;
  // Left from before a reboot, or the number now belongs to another program: not a gateway to stop.
  if (pid && !ours) removePidFile();
  if (!ours && uninstalledServiceInstanceRunning()) {
    if (!await stopUninstalledServiceInstance()) {
      console.error('suveren-gateway did not stop within 30 seconds. It is still running.'); // text round item 46.2 B
      process.exit(1);
    }
    await start(['--detach']);
    return;
  }
  if (await serviceRestart()) {
    console.log('suveren-gateway: restarted via the login service.');
    const inUse = asInUseNow();
    if (inUse) console.log(`  ${inUse}`);
    console.log(`  The vault is locked after a restart — unlock at http://localhost:${SUVEREN_PORT}`);
    return;
  }
  if (ours) {
    await stop();
    // `stop` waits for the gateway's own process only. Its MCP server lets go of its port a moment later (up to 0.58.0 the
    // process even ends before it), and a start before that is refused: the gateway stayed down after an update. A port that
    // another program holds stays taken; `start` then says which one.
    await waitForFreePorts([SUVEREN_PORT, MCP_PORT], portTakenOn, 30_000); // the same question `start` asks, on both local addresses
  }
  await start(['--detach']);
}

async function logs(args) {
  if (!existsSync(LOG_FILE)) {
    console.error(`No log file at ${LOG_FILE}.`);
    console.error(`Logs are only written when running with --detach. In foreground mode the gateway prints to the terminal.`);
    process.exit(1);
  }
  if (args.includes('--tail') || args.includes('-f')) {
    // Stream new lines as they arrive.
    const proc = spawn(platform() === 'win32' ? 'powershell' : 'tail',
      platform() === 'win32'
        ? ['-Command', `Get-Content -Path '${LOG_FILE}' -Wait`]
        : ['-f', LOG_FILE],
      { stdio: 'inherit' });
    process.on('SIGINT', () => proc.kill());
  } else {
    // Print entire log.
    process.stdout.write(readFileSync(LOG_FILE, 'utf8'));
  }
}

// ─── config: read/save saved settings (as-url, ca-file) ─────────────────

/** The Authority Server in force, the installer's setting included; undefined when none is set (there is no default). */
function effectiveAsUrl() {
  return resolveAsUrl(DATA_DIR, INSTALL.asUrl);
}

/**
 * The line that names the Authority Server in use (lib/as-in-use-words.mjs); undefined when none is set; null when the
 * setting cannot be read (server.js and the gateway say why).
 */
function asInUseNow() {
  try {
    const { url, source } = resolveAsUrlWithSource(DATA_DIR, INSTALL.asUrl);
    return url ? asInUseLine(url, source) : undefined;
  } catch {
    return null;
  }
}

/** `effectiveAsUrl`, or stop with the hint: TLS pinning needs a server to pin. */
function effectiveAsUrlOrExit() {
  const url = effectiveAsUrl();
  if (url) return url;
  for (const line of NO_AS_HINT) console.error(line);
  process.exit(1);
}

/** Printed by `start`, `pin-tls` and `reset-data` when no Authority Server is set (approved wording, 2026-12-11). */
const NO_AS_HINT = [
  'No Authority Server is set. The gateway starts, but cannot sign in until one is set:',
  '  suveren-gateway config set as-url <address>     (then: suveren-gateway restart)',
  'Your IT can also set it for you.',
];

function printConfigHelp() {
  console.log(`suveren-gateway config — read or save gateway settings

Usage:
  suveren-gateway config get [as-url|ca-file|app-origin|pin-tls|proxy|port|mcp-port|data-dir|team]
                                                        Print the resolved value(s)
  suveren-gateway config set as-url <url>              Save the Authority Server URL
  suveren-gateway config set ca-file <path>            Save a CA bundle for internal TLS
  suveren-gateway config set app-origin <url>          Save where people open the phone app (https://host)
  suveren-gateway config set pin-tls on --expect-fingerprint <sha256-hex>
                                                        Pin the Authority Server's TLS certificate
  suveren-gateway config set pin-tls off               Stop enforcing the TLS certificate pin
  suveren-gateway config set proxy <url>               Save an HTTP(S) proxy (http(s)://host:port)
  suveren-gateway config set port <port>               Port for the gateway app in the browser (default 3400)
  suveren-gateway config set mcp-port <port>           Port AI assistants connect to (default 3430)
  suveren-gateway config set data-dir <folder>         Folder for the vault, mandates and logs (default ~/.suveren)
  suveren-gateway config unset port|mcp-port|data-dir  Back to the default

Saved in ${join(DATA_DIR, 'config.json')} — except port, mcp-port and
data-dir, which live outside the data folder, in ${installSettingsLocation()}.
They are kept across restarts and autostart. Ports must be 1024–65535 and
differ from each other; the data folder must be a full path. Changing the
data folder does NOT move existing data. Precedence: IT policy > env var
(SUVEREN_CP_PORT / SUVEREN_MCP_PORT / SUVEREN_DATA_DIR) > saved > default.
Stop a gateway started with --detach before changing them.
Precedence at start: IT policy > --as-url flag > env SUVEREN_AS_URL > saved
as-url > the installer's setting. There is no default: without one the gateway
starts but cannot sign in.

A setting your organization's IT has set centrally (Windows registry policy,
or a policy file — see docs/managed-settings.md) is LOCKED: \`config get\`
shows "(set by your IT)" next to it, and \`config set\` refuses to change it.

team (IT policy only, no \`config set\`) binds this gateway to one team: only
shown by \`config get\` when IT has set it. Sign-in is refused for an account
not in that team, and the gateway locks if the signed-in account later
leaves it — see docs/managed-settings.md.

proxy is a convenience for operators without shell access to set
HTTP_PROXY/HTTPS_PROXY themselves — those environment variables remain the
actual requirement (every process this gateway runs honours them directly)
and always win if already set; a saved proxy only fills in whichever of the
two is still unset. NO_PROXY is honoured too, read directly from the
environment (there is no saved equivalent). A loopback target (the control
plane and the MCP server talking to each other, or a local AI assistant) is
never proxied, independent of any of this.

An IT-set Proxy policy is the ONE locked setting that OVERRIDES an
already-set HTTP_PROXY/HTTPS_PROXY rather than merely out-ranking a saved
value — the Windows-company-laptop case, where the proxy lives in system
settings, not something an employee's shell exports. A NoProxy policy
likewise overrides NO_PROXY. See docs/managed-settings.md.

pin-tls (default off, self-hosted Authority Servers with a stable signing
key) requires https:// and pins the Authority Server's TLS certificate
public key; every connection after it's established must present that same
key, or the gateway refuses it and locks (reason: as-tls-mismatch) until an
operator resolves it. It protects against a party on the network between
this gateway and the Authority Server presenting its OWN certificate — but
ONLY from the moment the fingerprint has actually been checked over a
second channel (phone, a separate trusted connection), which is why
--expect-fingerprint is mandatory: it is not optional confirmation, it IS
the check. Recommended: enable it once, right after pairing, from a network
you already trust.

--expect-fingerprint <sha256-hex>  The Authority Server's own TLS leaf
  certificate public-key fingerprint (SHA-256 of the SPKI — colons/spacing
  accepted, case-insensitive), confirmed over a second channel BEFORE
  running this command. Without it, this command refuses and prints how to
  obtain the fingerprint yourself.
  - If a pin is already on file and it DIFFERS, this refuses outright —
    clear the pairing first if the certificate changed intentionally (a
    NEW key; a renewal with the SAME key never needs this).
  - If none is on file yet, the value is trusted immediately if a
    signing-key pairing already exists, or staged for the very next
    sign-in's challenge to match (refused otherwise) if it doesn't.

Renewing the certificate under the SAME key (e.g. \`certbot renew
--reuse-key\`) keeps the pin working with no action needed; a renewal under
a NEW key locks the gateway until an operator re-pairs (clears
<dataDir>/as-pairing.json and signs in again).

Changes take effect on the next \`suveren-gateway start\` / \`restart\` — a
running gateway keeps using what it already resolved at its own startup.
`);
}

/** Appended to `config get` output when IT policy has set this key — see
 *  lib/policy.mjs. Purely informational here; the refusal itself lives in
 *  `refuseIfLockedByPolicy`, called from `config set` / `simulation`. */
function policySuffix(key) {
  return isPolicyLocked(key) ? '  (set by your IT)' : '';
}

/**
 * Refuse a `config set` / `simulation on|off` for a key IT policy already
 * controls. A policy value is the top precedence tier (see policy.mjs) —
 * writing a saved config.json value anyway would be actively misleading
 * (`config get` would show something that is NOT what's actually running),
 * so this exits before any validation or write happens, naming the policy
 * value so the person doesn't have to go find it themselves.
 */
function refuseIfLockedByPolicy(key, humanName, display) {
  if (!isPolicyLocked(key)) return;
  const value = readPolicy().policy[key];
  console.error(`${humanName} is set by your IT policy (${display ? display(value) : value}) and cannot be changed here.`);
  console.error('Contact your IT administrator to change it.');
  process.exit(1);
}

// ─── config: ports + data folder (lib/install-settings.mjs) ─────────────

/** `config` key → resolved-settings field, policy key and env var. */
const INSTALL_KEYS = {
  port: { field: 'cpPort', policyKey: 'port', env: 'SUVEREN_CP_PORT', name: 'The gateway port' },
  'mcp-port': { field: 'mcpPort', policyKey: 'mcpPort', env: 'SUVEREN_MCP_PORT', name: 'The MCP port' },
  'data-dir': { field: 'dataDir', policyKey: 'dataDir', env: 'SUVEREN_DATA_DIR', name: 'The data folder' },
};

/**
 * `config set port|mcp-port|data-dir <value>` and `config unset <key>`
 * (`value` null). Saved outside the data folder — see install-settings.mjs.
 */
async function setInstallSetting(key, value) {
  const { field, policyKey, env, name } = INSTALL_KEYS[key];
  refuseIfLockedByPolicy(policyKey, key);
  const clearing = value === null;

  let next;
  if (!clearing) {
    if (!value) {
      console.error(`Usage: suveren-gateway config set ${key} <${key === 'data-dir' ? 'folder' : 'port'}>`);
      process.exit(2);
    }
    const v = field === 'dataDir' ? validateDataDir(value) : validatePort(value);
    if (!v.ok) {
      console.error(`Invalid ${key}: ${v.error}`);
      process.exit(1);
    }
    next = field === 'dataDir' ? v.path : v.port;
    const other = field === 'cpPort' ? 'mcpPort' : field === 'mcpPort' ? 'cpPort' : null;
    if (other && INSTALL[other] === next) {
      console.error(`Invalid ${key}: ${next} is already the ${other === 'cpPort' ? 'gateway port' : 'MCP port'} — the two must differ.`);
      process.exit(1);
    }
  }

  // A gateway this CLI started with --detach keeps its PID file in the
  // CURRENT data folder and listens on the CURRENT ports. Changing either
  // underneath it leaves `stop`/`restart` unable to find it, and a second
  // gateway fighting it for the port. Stop first. (A login-service gateway
  // is fine: `restart` finds that one through the service manager.)
  if (await isAlreadyRunning()) {
    console.error(`The gateway is running (pid ${readPid()}). Stop it first, then change ${key}:`);
    console.error('  suveren-gateway stop');
    process.exit(1);
  }

  try {
    writeInstallSettings({ [field]: clearing ? null : next });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  const shown = clearing ? `back to the default` : `${next}`;
  console.log(`Saved ${key}: ${shown}  (in ${installSettingsLocation()})`);

  if (process.env[env]) {
    console.log(``);
    console.log(`  Note: ${env} is set in this shell (${process.env[env]}) and wins over the saved value.`);
  }

  if (field === 'mcpPort') {
    const port = clearing ? 3430 : next;
    console.log(``);
    console.log(`  AI assistants connect to the new address from the next start:`);
    console.log(`    http://127.0.0.1:${port}/mcp   (SSE: http://127.0.0.1:${port}/sse)`);
    console.log(`  Update the MCP settings of every assistant you connected before.`);
  }

  if (field === 'dataDir') {
    const newDir = clearing ? join(homedir(), '.suveren') : next;
    const oldDir = INSTALL.dataDir;
    let oldHasData = false;
    try { oldHasData = resolve(newDir) !== resolve(oldDir) && readdirSync(oldDir).length > 0; } catch { /* no old folder */ }
    if (oldHasData) {
      console.log(``);
      console.log(`  Your existing data stays in ${oldDir} — nothing is moved or deleted.`);
      console.log(`  The gateway starts EMPTY in ${newDir}: you sign in and set up again.`);
      console.log(`  To keep your data instead, copy the folder there yourself before the next start.`);
    }
    // An autostart registered from a shell that had SUVEREN_DATA_DIR set
    // carries it in the service definition, where it wins over this setting.
    const unit = platform() === 'darwin' ? launchAgentPath() : platform() === 'linux' ? systemdUnitPath() : null;
    try {
      if (unit && existsSync(unit) && readFileSync(unit, 'utf8').includes('SUVEREN_DATA_DIR')) {
        console.log(``);
        console.log(`  Your login service still sets SUVEREN_DATA_DIR itself (${unit}).`);
        console.log(`  Register it again from a shell without that variable:  suveren-gateway service install`);
      }
    } catch { /* unreadable — nothing to warn about */ }
  }

  console.log(``);
  console.log(serviceRunning()
    ? '  Restart to apply it:  suveren-gateway restart'
    : '  It applies from the next start.');
}

async function config(args) {
  const sub = args[0];

  if (sub === 'get') {
    const key = args[1];
    const saved = readConfig(DATA_DIR);
    const policyCaFile = readPolicy().policy.caFile;
    const policyProxy = readPolicy().policy.proxy;
    const policyAppOrigin = readPolicy().policy.appOrigin;
    if (!key) {
      const asUrlNow = effectiveAsUrl();
      console.log(`as-url:  ${asUrlNow ? describeAsUrl(asUrlNow) : '(not set)'}${policySuffix('asUrl')}`);
      console.log(`ca-file: ${(policyCaFile ?? saved.caFile) ?? '(not set)'}${policySuffix('caFile')}`);
      console.log(`app-origin: ${(policyAppOrigin ?? saved.appOrigin) ?? '(not set)'}${policySuffix('appOrigin')}`);
      console.log(`pin-tls: ${resolvePinTls(DATA_DIR) ? 'on' : 'off'}${policySuffix('pinTls')}`);
      console.log(`proxy:   ${(policyProxy ?? saved.proxyUrl) ?? '(not set)'}${policySuffix('proxy')}`);
      console.log(`port:     ${INSTALL.cpPort}  (${describeSource(INSTALL.source.cpPort, 'cpPort')})`);
      console.log(`mcp-port: ${INSTALL.mcpPort}  (${describeSource(INSTALL.source.mcpPort, 'mcpPort')})`);
      console.log(`data-dir: ${INSTALL.dataDir}  (${describeSource(INSTALL.source.dataDir, 'dataDir')})`);
      if (isPolicyLocked('team')) {
        console.log(`team:    ${readPolicy().policy.team}${policySuffix('team')}`);
      }
      return;
    }
    const install = INSTALL_KEYS[key];
    if (install) {
      console.log(`${INSTALL[install.field]}  (${describeSource(INSTALL.source[install.field], install.field)})`);
      return;
    }
    if (key === 'as-url') { console.log(`${effectiveAsUrl() ?? '(not set)'}${policySuffix('asUrl')}`); return; }
    if (key === 'ca-file') { console.log(`${(policyCaFile ?? saved.caFile) ?? ''}${policySuffix('caFile')}`); return; }
    if (key === 'app-origin') { console.log(`${(policyAppOrigin ?? saved.appOrigin) ?? ''}${policySuffix('appOrigin')}`); return; }
    if (key === 'pin-tls') { console.log(`${resolvePinTls(DATA_DIR) ? 'on' : 'off'}${policySuffix('pinTls')}`); return; }
    if (key === 'proxy') { console.log(`${(policyProxy ?? saved.proxyUrl) ?? ''}${policySuffix('proxy')}`); return; }
    if (key === 'team') { console.log(`${readPolicy().policy.team ?? '(not set)'}${policySuffix('team')}`); return; }
    console.error(`Unknown config key: ${key}\n`);
    printConfigHelp();
    process.exit(2);
  }

  if (sub === 'set' || sub === 'unset') {
    const key = args[1];
    const value = args[2];
    if (INSTALL_KEYS[key]) {
      await setInstallSetting(key, sub === 'unset' ? null : value);
      return;
    }
    if (sub === 'unset') {
      console.error(`config unset works for port, mcp-port and data-dir only.\n`);
      printConfigHelp();
      process.exit(2);
    }
    if (key === 'as-url') {
      refuseIfLockedByPolicy('asUrl', 'as-url');
      if (!value) {
        console.error('Usage: suveren-gateway config set as-url <url>');
        process.exit(2);
      }
      const v = validateAsUrl(value);
      if (!v.ok) {
        console.error(`Invalid as-url: ${v.error}`);
        process.exit(1);
      }
      writeConfig(DATA_DIR, { asUrl: v.url });
      console.log(`Saved as-url: ${v.url}`);
      console.log('Restart to pick it up: suveren-gateway restart');
      return;
    }
    if (key === 'ca-file') {
      refuseIfLockedByPolicy('caFile', 'ca-file');
      if (!value) {
        console.error('Usage: suveren-gateway config set ca-file <path>');
        process.exit(2);
      }
      const v = validateCaFile(value);
      if (!v.ok) {
        console.error(`Invalid ca-file: ${v.error}`);
        process.exit(1);
      }
      writeConfig(DATA_DIR, { caFile: v.path });
      console.log(`Saved ca-file: ${v.path}`);
      console.log('Restart to pick it up: suveren-gateway restart');
      return;
    }
    if (key === 'app-origin') {
      refuseIfLockedByPolicy('appOrigin', 'app-origin');
      if (!value) {
        console.error('Usage: suveren-gateway config set app-origin <url>');
        process.exit(2);
      }
      const v = validateAppOrigin(value);
      if (!v.ok) {
        console.error(`Invalid app-origin: ${v.error}`);
        process.exit(1);
      }
      writeConfig(DATA_DIR, { appOrigin: v.origin });
      console.log(`Saved app-origin: ${v.origin}`);
      console.log('The Devices page names this address for adding a phone. No restart needed.');
      return;
    }
    if (key === 'proxy') {
      refuseIfLockedByPolicy('proxy', 'proxy');
      if (!value) {
        console.error('Usage: suveren-gateway config set proxy <url>');
        process.exit(2);
      }
      const v = validateProxyUrl(value);
      if (!v.ok) {
        console.error(`Invalid proxy: ${v.error}`);
        process.exit(1);
      }
      writeConfig(DATA_DIR, { proxyUrl: v.url });
      console.log(`Saved proxy: ${v.url}`);
      console.log('Sets HTTP_PROXY/HTTPS_PROXY for every process this gateway starts, unless already set in the environment.');
      console.log('Restart to pick it up: suveren-gateway restart');
      return;
    }
    if (key === 'pin-tls') {
      refuseIfLockedByPolicy('pinTls', 'pin-tls', (v) => (v ? 'on' : 'off'));
      if (value !== 'on' && value !== 'off') {
        console.error('Usage: suveren-gateway config set pin-tls on|off [--expect-fingerprint <sha256-hex>]');
        process.exit(2);
      }
      if (value === 'off') {
        writeConfig(DATA_DIR, { pinTls: false });
        console.log('Saved pin-tls: off');
        console.log('Restart to pick it up: suveren-gateway restart');
        return;
      }
      // value === 'on': requires the out-of-band fingerprint check (see
      // requireConfirmedFingerprint) — never trusts whatever the AS
      // happens to present at the next sign-in without one.
      const pinAsUrl = effectiveAsUrlOrExit();
      const v = validatePinTls(pinAsUrl);
      if (!v.ok) {
        console.error(`Invalid pin-tls: ${v.error}`);
        process.exit(1);
      }
      const hex = requireConfirmedFingerprint(args, pinAsUrl);
      const committed = commitConfirmedFingerprint(DATA_DIR, pinAsUrl, hex);
      writeConfig(DATA_DIR, { pinTls: true });
      console.log(`Saved pin-tls: on (fingerprint ${formatFingerprint(hex)} confirmed)`);
      console.log(
        committed === 'pinned'
          ? 'Restart to pick it up: suveren-gateway restart'
          : 'Restart and sign in again — the first challenge must match this fingerprint: suveren-gateway restart',
      );
      return;
    }
    console.error(`Unknown config key: ${key}\n`);
    printConfigHelp();
    process.exit(2);
  }

  printConfigHelp();
  if (sub !== undefined && sub !== 'help' && sub !== '--help' && sub !== '-h') process.exit(2);
}

// ─── simulation: gateway-wide switch that blocks every real system ──────
//
// A mandate is bound to a PROFILE, not a connector — see suveren-gateway's
// tool-proxy.ts (`profileMatches`). Put a real connector and a simulated one
// on the same profile, and one mandate authorizes both. Simulation mode
// closes that generically: ON blocks every connector whose manifest carries
// no `simulation` marker, and forces every connector that DOES have one into
// its simulated mode, regardless of what credential value is on file.
// Mandates and profiles are unaffected; the Authority Server never learns
// about this — it is a purely local, gateway-side switch. See
// apps/mcp-server/src/lib/simulation-mode.ts for enforcement.

function printSimulationHelp() {
  console.log(`suveren-gateway simulation — gateway-wide switch that blocks every real system

Usage:
  suveren-gateway simulation on               Block every real connector (no confirmation — the safe direction)
  suveren-gateway simulation off              Make real systems reachable again (requires confirmation)
    [--confirm live]                          Non-interactive confirmation
  suveren-gateway simulation status           Show the saved setting and (if running) the live one

Changes take effect on the next \`suveren-gateway start\` / \`restart\`.

If your organization's IT has set Simulation centrally (Windows registry
policy, or a policy file — see docs/managed-settings.md), it is LOCKED: both
\`on\` and \`off\` refuse, naming the policy value, and this cannot be
overridden locally — not even by setting SUVEREN_SIMULATION directly.
`);
}

async function printSimulationStatus() {
  const saved = resolveSimulation(DATA_DIR);
  console.log(`Saved:   ${saved ? 'on' : 'off'}${policySuffix('simulation')}`);
  try {
    const res = await fetch(`http://127.0.0.1:${SUVEREN_PORT}/health`, { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const body = await res.json();
      const running = body.simulation === true;
      console.log(`Running: ${running ? 'on' : 'off'}${running !== saved ? '  (restart to apply the saved value)' : ''}`);
    }
  } catch {
    // Not reachable — the saved value is all there is to report.
  }
}

/** Read one line from stdin, or undefined if there is no TTY to prompt on
 *  (so a non-interactive caller gets a clean abort instead of a hang). */
async function promptLine(question) {
  if (!process.stdin.isTTY) return undefined;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function simulation(args) {
  const sub = args[0] ?? 'status';

  if (sub === 'help' || sub === '--help' || sub === '-h') { printSimulationHelp(); return; }

  if (sub === 'status') {
    await printSimulationStatus();
    return;
  }

  if (sub === 'on') {
    refuseIfLockedByPolicy('simulation', 'Simulation mode', (v) => (v ? 'on' : 'off'));
    // The safe direction — blocking real systems needs no confirmation.
    writeConfig(DATA_DIR, { simulation: true });
    console.log('Simulation mode: ON (saved) — every connector without a manifest "simulation" marker will be blocked.');
    console.log('Restart to pick it up: suveren-gateway restart');
    return;
  }

  if (sub === 'off') {
    refuseIfLockedByPolicy('simulation', 'Simulation mode', (v) => (v ? 'on' : 'off'));
    console.error('Turning simulation mode OFF makes every real system reachable again: any connector');
    console.error('without a manifest "simulation" marker (e.g. a live Gmail or ERP account) will spawn');
    console.error('and execute for real the next time this gateway starts.');
    console.error('');
    let typed = flagValue(args, '--confirm');
    if (typed === undefined) {
      typed = await promptLine('Type "live" to confirm, or anything else to abort: ');
    }
    if (typed !== 'live') {
      console.error(typed === undefined
        ? 'No TTY to confirm on and no --confirm given — aborted. Simulation mode unchanged.'
        : 'Aborted — simulation mode unchanged.');
      process.exit(1);
    }
    writeConfig(DATA_DIR, { simulation: false });
    console.log('Simulation mode: OFF (saved) — real systems become reachable on next restart.');
    console.log('Restart to pick it up: suveren-gateway restart');
    return;
  }

  console.error(`Unknown: simulation ${sub}\n`);
  printSimulationHelp();
  process.exit(2);
}

// ─── service: install autostart-on-login (survives reboot) ──────────────
//
// Keeps the gateway PROCESS always running (starts on login, restarts on
// crash). It boots LOCKED — the person still unlocks it once per reboot (unlock
// password or Touch ID; the API key on an API-key gateway); nothing is persisted.
// Implemented on all three: macOS LaunchAgent, Windows Task Scheduler (ONLOGON),
// Linux systemd user unit. All USER-level — no admin, no root, no stored
// password.

const LAUNCH_AGENT_LABEL = 'ai.suveren.gateway';

/**
 * Is the login service currently running the gateway?
 *
 * `stop`, `start` and `restart` were all written before autostart existed and
 * all reason from the PID file — which a service-managed gateway never writes.
 * The result was that installing autostart silently broke the update path:
 * `stop` reported "not running", and `start` then hit a port held by a process
 * it could not see. Every command has to know about the service the same CLI
 * installs.
 */
function serviceDefinitionText() {
  const os = platform();
  const file = os === 'darwin' ? launchAgentPath() : os === 'linux' ? systemdUnitPath() : null;
  if (!file) return null;
  try { return existsSync(file) ? readFileSync(file, 'utf8') : null; } catch { return null; }
}

/** The login service runs this CLI's installation — see serviceOwnsInstall. */
function serviceIsOurs() {
  return serviceOwnsInstall({
    definitionText: serviceDefinitionText(),
    dataDir: DATA_DIR,
    envDataDir: process.env.SUVEREN_DATA_DIR,
    same: (a, b) => resolve(a) === resolve(b),
  });
}

function serviceRunning() {
  // Another installation's service (a second gateway under this OS user) is
  // not "running" for this CLI — never stop, restart or report it as ours.
  if (!serviceIsOurs()) return false;
  const os = platform();
  if (os === 'darwin') {
    const p = runQuiet('launchctl', ['print', `gui/${process.getuid()}/${LAUNCH_AGENT_LABEL}`]);
    return p.status === 0 && /state = running/.test(p.stdout || '');
  }
  if (os === 'win32') {
    // NOT schtasks /Query: its LIST output is localized — a German Windows
    // prints "Wird ausgeführt", so matching the English word "Running" reports
    // every non-English machine as stopped, and restart silently falls back to
    // the manual path. Get-ScheduledTask's State is a .NET enum; its name is
    // English on every locale.
    let taskName;
    try { taskName = windowsActiveTaskName(); } catch { return false; }
    const state = windowsTaskState(taskName);
    if (state === 'Running') return true;
    // Installed again while the instance of the earlier task still runs: the
    // new task is "Ready", the gateway it will replace is serving.
    return state !== null && windowsAutostartPids().length > 0;
  }
  const p = runQuiet('systemctl', ['--user', 'is-active', SYSTEMD_UNIT]);
  return (p.stdout || '').trim() === 'active';
}

/** The task's State as the .NET enum names it ("Ready", "Running", …), or null when it cannot be read. */
function windowsTaskState(taskName) {
  const p = runQuiet('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `(Get-ScheduledTask -TaskName '${taskName}' -ErrorAction Stop).State`]);
  return p.status === 0 ? (/^(Running|Ready|Queued|Disabled)/m.exec(p.stdout || '')?.[0] ?? 'Unknown') : null;
}

/**
 * Is autostart registered (the definition file, or on Windows the task)?
 * `serviceRunning` alone cannot tell: a launchd job and a systemd unit stay
 * loaded and running after their file is removed, and on Windows the process
 * outlives its task.
 */
function serviceInstalled() {
  if (platform() === 'win32') { try { return windowsTaskExists(windowsActiveTaskName()); } catch { return false; } }
  return serviceDefinitionText() != null;
}

/** node.exe processes of THIS installation that a logon task started (`--autostart`). Windows only. */
function windowsAutostartPids() {
  const like = SERVER_ENTRY.replace(/'/g, "''").replace(/([\[\]*?])/g, '`$1');
  const p = runQuiet('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ` +
    `Where-Object { $_.CommandLine -like '*${like}*--autostart*' } | ` +
    `ForEach-Object { $_.ProcessId }`]);
  if (p.status !== 0) return [];
  return (p.stdout || '').split(/\s+/).filter((x) => /^\d+$/.test(x)).map(Number);
}

/**
 * The processes the login service runs for this user right now: the unit's
 * MainPID (systemd), the job's pid (launchd), the `--autostart` node.exe
 * processes of this installation (Windows). Empty when none runs.
 */
function serviceInstancePids() {
  const os = platform();
  if (os === 'win32') return windowsAutostartPids();
  if (os === 'darwin') {
    const p = runQuiet('launchctl', ['print', `gui/${process.getuid()}/${LAUNCH_AGENT_LABEL}`]);
    const m = p.status === 0 ? /^\s*pid = (\d+)/m.exec(p.stdout || '') : null;
    return m ? [Number(m[1])] : [];
  }
  const p = runQuiet('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', SYSTEMD_UNIT]);
  const pid = Number((p.stdout || '').trim());
  return Number.isInteger(pid) && pid > 0 ? [pid] : [];
}

/**
 * Written by `service uninstall` in THIS installation's data folder: the
 * processes autostart was running when it was removed. Only those count as
 * "left running by our uninstall" — not a gateway of another data folder that
 * uses the same unit or task name, and not a later instance.
 */
const AUTOSTART_REMOVED_FILE = join(DATA_DIR, 'autostart-removed.json');

function recordUninstalledInstance(pids) {
  if (pids.length) writeFileSync(AUTOSTART_REMOVED_FILE, JSON.stringify({ pids }) + '\n', { encoding: 'utf8', mode: 0o600 });
  else safeUnlink(AUTOSTART_REMOVED_FILE);
}

/** The pids recorded at uninstall that the service manager still runs; empty when none. */
function uninstalledInstancePids() {
  if (serviceInstalled()) return [];
  let recorded = [];
  try { recorded = JSON.parse(readFileSync(AUTOSTART_REMOVED_FILE, 'utf8')).pids ?? []; } catch { return []; }
  return serviceInstancePids().filter((pid) => recorded.includes(pid));
}

/** A gateway the login service started is still running, but this installation's autostart has been removed since. */
function uninstalledServiceInstanceRunning() {
  return uninstalledInstancePids().length > 0;
}

/**
 * End that instance, the whole process tree, and wait until both its ports
 * are free. False when it still listens after 30 s.
 */
async function stopUninstalledServiceInstance() {
  const os = platform();
  if (os === 'darwin') {
    // The plist is gone and the job disabled; bootout unloads it and ends the gateway.
    runQuiet('launchctl', ['bootout', `gui/${process.getuid()}/${LAUNCH_AGENT_LABEL}`]);
  } else if (os === 'win32') {
    // Tree kill, for the reason given in serviceRestart; only the recorded processes.
    for (const pid of uninstalledInstancePids()) runQuiet('taskkill', ['/PID', String(pid), '/T', '/F']);
  } else {
    runQuiet('systemctl', ['--user', 'stop', SYSTEMD_UNIT]);
  }
  // Both ports: the MCP server shuts down after the page's server, and a
  // `restart` that starts again before it has let go of its port is refused
  // ("Port … (for AI assistants, MCP) is already in use", seen in CI).
  // The exit codes above are not trusted; the ports are the answer.
  if (!await waitForFreePorts([SUVEREN_PORT, MCP_PORT], isPortListening, 30_000)) return false;
  safeUnlink(AUTOSTART_REMOVED_FILE);
  return true;
}

/**
 * Restart through whichever service manager owns the process.
 *
 * Returns false when no service is running, so callers fall back to the manual
 * path. Restarting is what an upgrade needs: npm replaces the files on disk,
 * but the running process loaded them once at start and keeps serving the old
 * code until it is replaced.
 */
async function serviceRestart() {
  if (!serviceRunning() || !serviceInstalled()) return false;
  const os = platform();
  if (os === 'darwin') {
    runQuiet('launchctl', ['kickstart', '-k', `gui/${process.getuid()}/${LAUNCH_AGENT_LABEL}`]);
  } else if (os === 'win32') {
    // NOT schtasks /End: it TerminateProcess()es only the task's ROOT process
    // (node server.js). No signal is delivered, so the shutdown handlers never
    // run and the control-plane / MCP children survive — still holding ports
    // 3400/3430, which makes the relaunched instance die on EADDRINUSE and
    // "restart" quietly become "stop". taskkill /T takes the whole tree.
    const like = SERVER_ENTRY.replace(/'/g, "''").replace(/([\[\]*?])/g, '`$1');
    // Both: an empty list alone could also be a failed query, with the old gateway still serving.
    const stillStarting = windowsAutostartPids().length === 0 && !await isPortListening(SUVEREN_PORT);
    if (!stillStarting) runQuiet('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ` +
      `Where-Object { $_.CommandLine -like '*${like}*' } | ` +
      `ForEach-Object { taskkill.exe /PID $_.ProcessId /T /F } | Out-Null`]);
    const problem = await windowsStartTaskAgain(windowsActiveTaskName(), stillStarting); // serviceInstalled() already proved the name resolves
    if (problem) {
      for (const line of problem) console.error(line);
      process.exit(1);
    }
  } else {
    runQuiet('systemctl', ['--user', 'restart', SYSTEMD_UNIT]);
  }
  return true;
}

/**
 * Start the login task again after its gateway was killed. Null when the new
 * gateway listens, otherwise the lines that tell the person what to do.
 *
 * The task's own process is not node but what wraps it (conhost --headless, or
 * the Windows installer's launcher), and it ends a moment after node. Until
 * then Task Scheduler counts the task as running and DROPS a new start
 * (IgnoreNew, event 322), while `schtasks /Run` still reports success: the
 * gateway stayed down and this command said "restarted".
 *
 * `stillStarting`: the task ran, but no gateway yet (after an update the
 * Windows installer's launcher first unpacks for a minute or two). That run is
 * left alone: it starts the new version anyway.
 */
async function windowsStartTaskAgain(taskName, stillStarting) {
  const notStarted = ['suveren-gateway was stopped, but Windows did not start it again.',
    '  Start it with:  suveren-gateway restart'];
  if (!stillStarting) {
    // The gateway is gone by now, so this ends only the wrapper.
    runQuiet('schtasks', ['/End', '/TN', taskName]);
    const stopBy = Date.now() + 30_000;
    // The AI port only for 10 s: another program may hold it, and the gateway runs and says so (server.js, portHeld).
    const aiPortBy = Date.now() + 10_000;
    for (;;) {
      const running = windowsTaskState(taskName) === 'Running';
      const portInUse = await isPortListening(SUVEREN_PORT);
      if (!running && !portInUse && !(Date.now() < aiPortBy && await isPortListening(MCP_PORT))) break;
      if (Date.now() > stopBy && running) {
        return ['suveren-gateway was not restarted: the old one did not end within 30 seconds.',
          '  Sign out of Windows and sign in again. The gateway then starts by itself.'];
      }
      // Another program, or what is left of the old gateway on a very busy PC: the reason is not known here.
      if (Date.now() > stopBy && portInUse) {
        return [`suveren-gateway was stopped, but not started again: port ${SUVEREN_PORT} is still in use.`,
          '  Wait a minute, then run:  suveren-gateway restart'];
      }
      await sleep(200);
    }
    if (runQuiet('schtasks', ['/Run', '/TN', taskName]).status !== 0) return notStarted;
  }
  const answerBy = Date.now() + 120_000;
  let gone = 0;
  while (Date.now() < answerBy) {
    if (await waitForListening(SUVEREN_PORT, 5_000)) return null;
    gone = serviceRunning() ? 0 : gone + 1;
    if (gone === 2) return notStarted;
  }
  return [`suveren-gateway was started, but does not answer on port ${SUVEREN_PORT} yet.`,
    '  Look again in a minute:  suveren-gateway status'];
}

async function service(args) {
  const sub = args[0] ?? 'help';
  const os = platform();

  if (sub === 'help' || sub === '--help' || sub === '-h') { printServiceHelp(); return; }

  const impl = serviceImplFor(os);
  if (!impl) {
    console.error(`\`suveren-gateway service\` is not available on ${os}.`);
    console.error(`Supported: macOS, Windows, Linux. Run in the background with:`);
    console.error(`  suveren-gateway start --detach`);
    console.error(`(Note: --detach does NOT survive a reboot — the service command will.)`);
    process.exit(2);
  }

  if ((sub === 'install' || sub === 'uninstall') && !serviceIsOurs()) {
    console.error('The login service on this account belongs to another Suveren gateway installation');
    console.error(`(a different data folder than ${DATA_DIR}). Refusing to change it.`);
    console.error('Run this installation in the background with:  suveren-gateway start --detach');
    process.exit(2);
  }

  switch (sub) {
    case 'install':   await impl.install(); break;
    case 'uninstall': await impl.uninstall(); break;
    case 'status':    await impl.status(); break;
    default:
      console.error(`Unknown: service ${sub}\n`);
      printServiceHelp();
      process.exit(2);
  }
}

function launchAgentPath() {
  return join(homedir(), 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);
}

/** Where the named launcher lives. Its FILENAME is the Login Items entry. */
function macLauncherPath() {
  return join(DATA_DIR, 'Suveren');
}

async function serviceInstallMac() {
  ensureDataDir();
  safeUnlink(AUTOSTART_REMOVED_FILE);
  const plistPath = launchAgentPath();
  mkdirSync(dirname(plistPath), { recursive: true });

  // Deliberately does NOT stop the running gateway.
  //
  // Autostart is about FUTURE logins. Seizing the current instance forced a
  // restart, the restart re-locked the vault, and the user was thrown back to
  // the login screen with no idea whether it had worked. Register it and leave
  // the running gateway alone; launchd picks the agent up at the next login,
  // which is exactly when it is wanted.

  // A launcher named `Suveren` so System Settings → Login Items shows that,
  // rather than "node".
  const launcherPath = macLauncherPath();
  writeFileSync(launcherPath, buildMacLauncher({
    nodePath: process.execPath,
    serverEntry: SERVER_ENTRY,
  }), { encoding: 'utf8', mode: 0o755 });

  const plist = buildLaunchAgentPlist({
    launcherPath,
    label: LAUNCH_AGENT_LABEL,
    logFile: LOG_FILE,
    dataDir: process.env.SUVEREN_DATA_DIR ?? '',
    // Captured now, while we are running from the user's shell. launchd would
    // otherwise hand the gateway /usr/bin:/bin:/usr/sbin:/sbin, which has no
    // npx and none of the integration shims — the gateway starts and then
    // every integration silently fails to launch.
    path: process.env.PATH ?? '',
  });
  writeFileSync(plistPath, plist, { encoding: 'utf8', mode: 0o644 });

  const uid = process.getuid();
  // Clear any prior "disabled" mark from a previous uninstall, so the agent is
  // eligible again.
  runQuiet('launchctl', ['enable', `gui/${uid}/${LAUNCH_AGENT_LABEL}`]);

  // Bootstrap NOW only when nothing is already serving. With a gateway running,
  // loading the agent starts a second one that loses the port race and then
  // crash-loops under KeepAlive — so in that case the agent waits for the next
  // login, when the manual instance is gone. With nothing running there is no
  // conflict, and waiting would leave the user with a "service" that isn't
  // running and no obvious reason why.
  const running = await isAlreadyRunning();
  let loadedNow = false;
  if (!running) {
    const r = runQuiet('launchctl', ['bootstrap', `gui/${uid}`, plistPath]);
    loadedNow = r.status === 0;
  }

  console.log(`✓ Suveren gateway installed as a login service.`);
  console.log(``);
  if (loadedNow) {
    console.log(`  It is running now, starts automatically at login, and restarts if it crashes.`);
  } else {
    console.log(`  It starts automatically from your NEXT login, and restarts if it crashes.`);
    if (running) console.log(`  Your current gateway keeps running — nothing was interrupted.`);
  }
  printAfterRestart();
  console.log(``);
  console.log(`  Plist:      ${plistPath}`);
  console.log(`  Status:     suveren-gateway service status`);
  console.log(`  Remove:     suveren-gateway service uninstall`);
}

async function serviceUninstallMac() {
  const plistPath = launchAgentPath();
  const uid = process.getuid();

  // Deliberately NOT `launchctl bootout`: that unloads AND kills the job, so
  // turning autostart off would destroy the running gateway — and from the UI
  // that is catastrophic, because the page doing the asking dies with it and
  // there is nothing left to start it again. Removing the plist is enough to
  // stop it coming back at login; `disable` stops launchd resurrecting it via
  // KeepAlive in the meantime. The instance you have keeps serving.
  recordUninstalledInstance(serviceInstancePids());
  runQuiet('launchctl', ['disable', `gui/${uid}/${LAUNCH_AGENT_LABEL}`]);
  if (existsSync(plistPath)) safeUnlink(plistPath);
  if (existsSync(macLauncherPath())) safeUnlink(macLauncherPath());
  console.log(`✓ Login service removed. The gateway will no longer start on login.`);
  console.log('  The running gateway keeps serving — only autostart is off, so it');
  console.log('  will not come back by itself after a restart.');
}

async function serviceStatusMac() {
  const plistPath = launchAgentPath();
  const installed = existsSync(plistPath);
  console.log(`Login service: ${installed ? 'installed' : 'not installed'}`);
  if (installed) console.log(`  Plist:  ${plistPath}`);
  const uid = process.getuid();
  const p = runQuiet('launchctl', ['print', `gui/${uid}/${LAUNCH_AGENT_LABEL}`]);
  if (p.status === 0) {
    const state = /state = (\w+)/.exec(p.stdout || '');
    console.log(`  launchd: loaded${state ? ` (${state[1]})` : ''}`);
  } else if (installed) {
    // Do NOT point at `service install` here: install deliberately does not
    // bootstrap while a gateway is already running (two would fight over the
    // port), so re-running it would change nothing and the advice would be a
    // dead end. Say plainly when it becomes active, and give the command that
    // actually loads it now.
    console.log(`  launchd: not loaded — starts at your next login`);
    console.log(`           to activate now: suveren-gateway stop && launchctl bootstrap gui/$(id -u) "${plistPath}"`);
  }
  console.log('');
  await status(); // process/health/vault line
}

// ─── Windows: Task Scheduler (ONLOGON) ──────────────────────────────────

let windowsSidCache = null;

/**
 * This account's SID (`whoami /user`, whose CSV output is the same on every
 * locale). Throws when it cannot be read: the task name is derived from it, and
 * falling back to a shared name is exactly the bug this replaces.
 */
function windowsSid() {
  if (windowsSidCache) return windowsSidCache;
  const r = runQuiet(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh']);
  const sid = r.status === 0 ? parseWhoamiSid(r.stdout) : null;
  if (!sid) throw new Error(`could not read this Windows account's id (whoami exited ${r.status}): ${(r.stderr || r.stdout || '').trim()}`);
  windowsSidCache = sid;
  return sid;
}

/** The task of THIS account: Suveren-<SID>. */
function windowsOwnTaskName() {
  return windowsTaskName(windowsSid());
}

function windowsTaskExists(name) {
  return runQuiet('schtasks', ['/Query', '/TN', name]).status === 0;
}

/**
 * Is the old, machine-wide task "Suveren" THIS account's? Earlier versions
 * registered every account's task under that one name; whoever came first owned
 * it. Ours only if it exists and its principal resolves to our SID. Another
 * account's task, or one we cannot read, is never ours and is never touched.
 */
function windowsLegacyTaskIsOurs() {
  if (!windowsTaskExists(WINDOWS_LEGACY_TASK_NAME)) return false;
  const p = runQuiet('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `$u = (Get-ScheduledTask -TaskName '${WINDOWS_LEGACY_TASK_NAME}' -ErrorAction Stop).Principal.UserId; ` +
    `if (-not $u) { exit 3 }; ` +
    `try { ([Security.Principal.NTAccount]$u).Translate([Security.Principal.SecurityIdentifier]).Value } catch { $u }`]);
  if (p.status !== 0) return false;
  const owner = (p.stdout || '').trim().toUpperCase();
  // A SID, or the name we registered it under (windowsUserId); Entra ID and some domain names do not translate.
  return owner === windowsSid().toUpperCase() || owner === windowsUserId().toUpperCase();
}

/**
 * The task name every status / restart / uninstall works on: this account's own;
 * or, before the first `service install` after an update, the old shared one
 * when it is ours.
 */
function windowsActiveTaskName() {
  const own = windowsOwnTaskName();
  if (windowsTaskExists(own)) return own;
  return windowsLegacyTaskIsOurs() ? WINDOWS_LEGACY_TASK_NAME : own;
}

/**
 * Who the login task runs as, as `DOMAIN\user` when a domain is known.
 *
 * Without this the task is registered for ANY user's logon, which Windows only
 * lets an administrator do — a standard user just saw "Zugriff verweigert" and
 * had no way to install autostart at all. USERDOMAIN is the machine name on a
 * local account and the AD domain on a joined one; both are correct here.
 * Falling back to the bare username is fine — Task Scheduler resolves it
 * against the local machine.
 */
function windowsUserId() {
  const name = process.env.USERNAME || userInfo().username;
  const domain = process.env.USERDOMAIN;
  return domain ? `${domain}\\${name}` : name;
}

/** A failed setup: say it, and leave the reason where a silent installer's log can be found (best effort). */
function windowsSetupFailed(lines) {
  for (const l of lines) console.error(l);
  try { writeFileSync(join(tmpdir(), 'suveren-gateway-setup.log'), lines.join('\n') + '\n'); } catch { /* best effort */ }
  process.exit(1);
}

async function serviceInstallWindows() {
  try { ensureDataDir(); } catch (e) {
    windowsSetupFailed([`Setup stopped: Suveren cannot create its data folder ${DATA_DIR}. Pick a folder you can write to.`, String(e && e.message || e)]);
  }
  safeUnlink(AUTOSTART_REMOVED_FILE);

  // Deliberately does NOT stop the running gateway — see the macOS note.
  // Registering is enough; Task Scheduler starts it at the next logon.

  // SUVEREN_LAUNCHER (set by the Windows installer's launcher.cmd, never by
  // a plain npm/dev install) means this `service install` was itself invoked
  // THROUGH that launcher — route the scheduled task through it too, instead
  // of straight at node.exe/server.js. The launcher sets SUVEREN_INSTALL_
  // METHOD/SUVEREN_OFFLINE/SUVEREN_INTEGRATIONS_DIR/PATH itself, scoped to
  // just the gateway process it starts; writing those into HKCU\Environment
  // (an earlier version of the installer did this) is ACCOUNT-WIDE — it
  // would shadow a developer's own Node for every other program on that
  // account and force every other gateway install under the same user into
  // offline+managed mode too. Absent (every non-managed install), this is a
  // no-op: buildWindowsTaskXml renders identically to before.
  const launcherPath = process.env.SUVEREN_LAUNCHER;

  // schtasks reads the XML from a file and requires UTF-16 LE with a BOM —
  // it rejects UTF-8 with an unhelpful "The task XML is malformed".
  const xml = buildWindowsTaskXml({
    nodePath: process.execPath,
    serverEntry: SERVER_ENTRY,
    author: 'Suveren',
    dataDir: process.env.SUVEREN_DATA_DIR ?? '',
    userId: windowsUserId(),
    ...(launcherPath ? { command: launcherPath, args: 'run' } : {}),
  });
  const xmlPath = join(DATA_DIR, 'suveren-task.xml');
  writeFileSync(xmlPath, '\ufeff' + xml, { encoding: 'utf16le' });

  // /F overwrites an existing task, so install is idempotent.
  let taskName;
  try { taskName = windowsOwnTaskName(); } catch (e) {
    safeUnlink(xmlPath);
    windowsSetupFailed(['Setup stopped: your Windows account could not be identified.', String(e && e.message || e)]);
  }
  const r = runQuiet('schtasks', ['/Create', '/TN', taskName, '/XML', xmlPath, '/F']);
  safeUnlink(xmlPath);

  if (r.status !== 0) {
    windowsSetupFailed(['Could not register the scheduled task.', (r.stderr || r.stdout || '').trim()]);
  }

  // Migration: an update from a version that registered the one shared task
  // "Suveren". Our own task now exists, so remove the old one — but only if it
  // is ours; another account's is never touched. Never two tasks for one person.
  if (windowsLegacyTaskIsOurs()) {
    const d = runQuiet('schtasks', ['/Delete', '/TN', WINDOWS_LEGACY_TASK_NAME, '/F']);
    if (d.status !== 0) {
      // A warning, not a failure: the new task works; a failed install would only roll the update back.
      console.error(`Your login task works. An old task named "${WINDOWS_LEGACY_TASK_NAME}" is still there. Remove it in Task Scheduler.`);
      console.error((d.stderr || d.stdout || '').trim());
    }
  }

  console.log('✓ Suveren gateway installed as a login task.');
  console.log('');
  console.log('  It starts automatically from your NEXT logon, and restarts if it crashes.');
  if (await isAlreadyRunning()) console.log('  Your current gateway keeps running — nothing was interrupted.');
  printAfterRestart();
  console.log('');
  console.log(`  Task:       ${taskName} (Task Scheduler, current user)`);
  console.log('  Status:     suveren-gateway service status');
  console.log('  Remove:     suveren-gateway service uninstall');
}

async function serviceUninstallWindows() {
  recordUninstalledInstance(windowsAutostartPids());
  // This account's own task, and the old shared one only if it is ours.
  const names = [];
  try {
    const own = windowsOwnTaskName();
    if (windowsTaskExists(own)) names.push(own);
    if (windowsLegacyTaskIsOurs()) names.push(WINDOWS_LEGACY_TASK_NAME);
  } catch (e) {
    console.error('Could not remove the scheduled task: ' + e.message);
    process.exit(1);
  }
  for (const name of names) {
    const r = runQuiet('schtasks', ['/Delete', '/TN', name, '/F']);
    if (r.status !== 0) {
      console.error('Could not remove the scheduled task.');
      console.error(r.stderr || r.stdout || '');
      process.exit(1);
    }
  }
  console.log('✓ Login task removed. The gateway will no longer start on login.');
  console.log('  (A currently-running instance keeps running until you `suveren-gateway stop`.)');
}

async function serviceStatusWindows() {
  let name;
  try { name = windowsActiveTaskName(); } catch (e) {
    console.log('Login service: not installed');
    console.log(`  (${e.message})`);
    return;
  }
  const installed = windowsTaskExists(name);
  console.log(`Login service: ${installed ? 'installed' : 'not installed'}`);
  if (installed) {
    console.log(`  Task:   ${name}`);
    // Locale-independent state (see serviceRunning): the schtasks LIST value
    // is localized; the PowerShell enum name is not.
    const st = runQuiet('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-ScheduledTask -TaskName '${name}' -ErrorAction Stop).State`]);
    const state = (st.stdout || '').trim();
    if (st.status === 0 && state) console.log(`  State:  ${state}`);
  }
}

// ─── Linux: systemd user unit ───────────────────────────────────────────

const SYSTEMD_UNIT = 'suveren-gateway.service';

function systemdUnitPath() {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'systemd', 'user', SYSTEMD_UNIT);
}

function hasSystemd() {
  return runQuiet('systemctl', ['--user', '--version']).status === 0;
}

async function serviceInstallLinux() {
  ensureDataDir();
  safeUnlink(AUTOSTART_REMOVED_FILE);

  if (!hasSystemd()) {
    console.error('systemd --user is not available on this system.');
    console.error('Run it in the background instead:  suveren-gateway start --detach');
    process.exit(1);
  }

  // Deliberately does NOT stop the running gateway — see the macOS note.
  const unitPath = systemdUnitPath();
  let unitText;
  try {
    unitText = buildSystemdUnit({
      nodePath: process.execPath,
      serverEntry: SERVER_ENTRY,
      logFile: LOG_FILE,
      dataDir: process.env.SUVEREN_DATA_DIR ?? '',
      // See the macOS note: a systemd user unit inherits no usable PATH either.
      path: process.env.PATH ?? '',
    });
  } catch (err) {
    // A path systemd cannot read back (lib/autostart-templates.mjs): nothing is written.
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  mkdirSync(dirname(unitPath), { recursive: true });
  writeFileSync(unitPath, unitText, { encoding: 'utf8', mode: 0o644 });

  runQuiet('systemctl', ['--user', 'daemon-reload']);
  // `enable` WITHOUT --now: registered for the next login, running instance
  // untouched. --now would start a second gateway and fight over the port.
  const en = runQuiet('systemctl', ['--user', 'enable', SYSTEMD_UNIT]);
  if (en.status !== 0) {
    console.error('Wrote the unit file but systemd could not enable it.');
    console.error(en.stderr || en.stdout || '');
    console.error(`Unit: ${unitPath}`);
    process.exit(1);
  }

  console.log('✓ Suveren gateway installed as a user service.');
  console.log('');
  console.log('  It starts automatically from your NEXT login, and restarts if it crashes.');
  if (await isAlreadyRunning()) console.log('  Your current gateway keeps running — nothing was interrupted.');
  printAfterRestart();
  console.log('');
  console.log(`  Unit:       ${unitPath}`);
  console.log('  Status:     suveren-gateway service status');
  console.log('  Remove:     suveren-gateway service uninstall');
  console.log('');
  console.log('  A user service starts at LOGIN. To have it run from boot without');
  console.log('  logging in, enable lingering once:');
  console.log(`    loginctl enable-linger ${process.env.USER ?? '$USER'}`);
}

async function serviceUninstallLinux() {
  const unitPath = systemdUnitPath();
  // `disable` WITHOUT --now: stop it starting at login, but leave the running
  // instance alone. --now would stop it, and from the UI that kills the page
  // making the request with nothing left to restart it.
  recordUninstalledInstance(serviceInstancePids());
  runQuiet('systemctl', ['--user', 'disable', SYSTEMD_UNIT]);
  if (existsSync(unitPath)) safeUnlink(unitPath);
  runQuiet('systemctl', ['--user', 'daemon-reload']);
  console.log('✓ User service removed. The gateway will no longer start on login.');
  console.log('  The running gateway keeps serving — only autostart is off, so it');
  console.log('  will not come back by itself after a restart.');
}

async function serviceStatusLinux() {
  const unitPath = systemdUnitPath();
  const installed = existsSync(unitPath);
  console.log(`Login service: ${installed ? 'installed' : 'not installed'}`);
  if (installed) console.log(`  Unit:   ${unitPath}`);
  const active = runQuiet('systemctl', ['--user', 'is-active', SYSTEMD_UNIT]);
  const enabled = runQuiet('systemctl', ['--user', 'is-enabled', SYSTEMD_UNIT]);
  if (installed) {
    console.log(`  systemd: ${(active.stdout || 'unknown').trim()} / ${(enabled.stdout || 'unknown').trim()}`);
  }
}

/**
 * Per-platform autostart; null ⇒ unsupported platform.
 *
 * A function, not a const object: the CLI dispatches at the top of this file,
 * which runs BEFORE a top-level const is initialised (temporal dead zone), so
 * an object here threw "Cannot access before initialization" on every
 * `service` invocation. Function declarations are hoisted.
 */
function serviceImplFor(os) {
  switch (os) {
    case 'darwin': return { install: serviceInstallMac,     uninstall: serviceUninstallMac,     status: serviceStatusMac };
    case 'win32':  return { install: serviceInstallWindows, uninstall: serviceUninstallWindows, status: serviceStatusWindows };
    case 'linux':  return { install: serviceInstallLinux,   uninstall: serviceUninstallLinux,   status: serviceStatusLinux };
    default:       return null;
  }
}

/** Is something accepting TCP connections on this port (on `host`, the IPv4 loopback address unless named)? */
function isPortListening(port, timeoutMs = 1_000, host = '127.0.0.1') {
  return new Promise(resolve => {
    const socket = createConnection({ host, port: Number(port) });
    const done = (result) => { socket.destroy(); resolve(result); };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/**
 * Which loopback address of this port does something already answer on: '127.0.0.1', '::1', or null. Both count
 * (A7-1): browsers open `localhost` on [::1] first, so a program there would get the gateway's page.
 */
async function portTakenOn(port) {
  if (await isPortListening(port)) return '127.0.0.1';
  if (await isPortListening(port, 1_000, '::1')) return '::1';
  return null;
}

/** Poll until the port accepts connections, or give up. */
async function waitForListening(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPortListening(port, 500)) return true;
    await sleep(300);
  }
  return false;
}

/** Run a command capturing output, never throwing. */
function runQuiet(bin, args) {
  const r = spawnSync(bin, args, { encoding: 'utf8' });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/**
 * What a restart means, after a service install. Device keys on (decided as bundle/server.js decides it): the unlock
 * password, or Touch ID on a Mac (approved copy C3). Off: the account key, as before.
 */
/** The configured Authority Server's host, for the texts that name it; null (neutral words) when none is set or the setting cannot be read (that error has its own message elsewhere). */
function cliAsHost() {
  try {
    return asHostOf(effectiveAsUrl());
  } catch {
    return null;
  }
}

function printAfterRestart() {
  if (resolveDeviceKeys(DATA_DIR) === 'on') {
    console.log(`  After a restart the gateway is locked. Open http://localhost:${SUVEREN_PORT} and unlock it with ${unlockWith(process.platform)}.`);
    return;
  }
  console.log(`  After a reboot it comes up LOCKED — open http://localhost:${SUVEREN_PORT} and`);
  console.log(asHostText('  enter your Suveren API key once to unlock it (your key is never stored).', cliAsHost()));
}

/** The `service` help's paragraph on what a restart means (approved copy C3 with device keys on; the account key otherwise). */
function serviceHelpLockText() {
  if (resolveDeviceKeys(DATA_DIR) === 'on') {
    return `After a restart the gateway is locked until you unlock it with your unlock password
(or Touch ID on a Mac, if you turned it on). Autostart only starts the gateway
again; it cannot unlock it for you.`;
  }
  return asHostText(`The gateway boots LOCKED after a reboot: you enter your Suveren API key once to
unlock it, and the key is never stored. Autostart keeps the PROCESS alive; it
cannot unlock your credentials for you.`, cliAsHost());
}

function printServiceHelp() {
  console.log(`suveren-gateway service — run the gateway as a login service (survives reboot)

Usage:
  suveren-gateway service install     Start on login + restart on crash
  suveren-gateway service uninstall   Remove the login service
  suveren-gateway service status      Show whether it's installed + running

Supported on macOS (LaunchAgent), Windows (Task Scheduler) and Linux (systemd
user unit). All are USER-level — no admin rights, no root, no stored password.

${serviceHelpLockText()}

Linux: a user service starts at LOGIN. To run it from boot without logging in,
enable lingering once:  loginctl enable-linger $USER
`);
}

// ─── Helpers ────────────────────────────────────────────────────────────

/** The data folder exists and is the person's alone (lib/data-dir-secure.mjs, A7-2/A7-6); refused: stop here. */
function ensureDataDir() {
  try {
    const changed = secureDataDir(DATA_DIR);
    if (changed) console.log(changed);
  } catch (err) {
    if (!(err instanceof DataDirRefused)) throw err;
    console.error(err.message);
    process.exit(1);
  }
}

function readPid() {
  if (!existsSync(PID_FILE)) return null;
  return parsePid(readFileSync(PID_FILE, 'utf8'));
}

/** The start time recorded for `pid` at `start --detach`; null when there is none (a PID file from an older CLI). */
function readPidStartTime(pid) {
  try { return parseStartRecord(readFileSync(PID_START_FILE, 'utf8'), pid); } catch { return null; }
}

function removePidFile() {
  safeUnlink(PID_FILE);
  safeUnlink(PID_START_FILE);
}

async function isAlreadyRunning() {
  const pid = readPid();
  if (!pid) return false;
  if (judgePid(pid, readPidStartTime(pid)) !== 'ours') {
    // Clean up stale PID file silently.
    removePidFile();
    return false;
  }
  return true;
}

function safeUnlink(path) {
  try { unlinkSync(path); } catch { /* ignore */ }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * `suveren-gateway verify-report <file> [--key <hex>] [--online]` — offline
 * verification of an "Export with proof" report file (work-plan R6).
 * Delegates entirely to the compiled `dist/mcp-server/report-verify-cli.mjs`
 * (built from apps/mcp-server's OWN tsup entry, next to dist/mcp-server/
 * http.mjs) — this script never reimplements the signature-checking logic.
 * It checks the signatures AND every value the page shows (RR7: the page
 * must re-draw from the bundle byte for byte; each drawn field is checked
 * against its signed source, recomputed, or listed as not checkable offline).
 * Exit codes are documented there (`--help`): 0 valid+key confirmed,
 * 1 invalid, 2 valid but key unconfirmed.
 */
async function verifyReport(args) {
  const modPath = join(PKG_ROOT, 'dist', 'mcp-server', 'report-verify-cli.mjs');
  if (!existsSync(modPath)) {
    console.error(`verify-report is unavailable: ${modPath} not found.`);
    console.error('This checkout has no built mcp-server bundle — install the published package, or build one first.');
    process.exitCode = 1;
    return;
  }
  const mod = await import(pathToFileURL(modPath).href);
  process.exitCode = await mod.runVerifyReportCli(args);
}

/**
 * `suveren-gateway check-manifest [<file|folder>]` — the gateway's start-up check for a company connector, run by hand
 * (see apps/mcp-server/bin/check-manifest-cli.ts). It needs this install's own profiles and manifests, so they are passed in.
 */
async function checkManifest(args) {
  const modPath = join(PKG_ROOT, 'dist', 'mcp-server', 'check-manifest-cli.mjs');
  if (!existsSync(modPath)) {
    console.error(`check-manifest is unavailable: ${modPath} not found.`);
    console.error('This checkout has no built mcp-server bundle — install the published package, or build one first.');
    process.exitCode = 2;
    return;
  }
  const mod = await import(pathToFileURL(modPath).href);
  process.exitCode = await mod.runCheckManifestCli(args, {
    profilesDir: join(PKG_ROOT, 'profiles'),
    manifestsDir: join(PKG_ROOT, 'content', 'integrations'),
  });
}

/**
 * `suveren-gateway verify-install [--read-only] [--hosted]` — checks this computer's Suveren setup, one item at a time
 * (see apps/mcp-server/bin/verify-install-cli.ts). It runs as the person, never as administrator or root.
 * Exit codes: 0 all passed, 1 something failed, 2 it could not run, 3 nothing failed but something was not checked.
 */
async function verifyInstall(args) {
  const modPath = join(PKG_ROOT, 'dist', 'mcp-server', 'verify-install-cli.mjs');
  if (!existsSync(modPath)) {
    console.error(`verify-install is unavailable: ${modPath} not found.`);
    console.error('This checkout has no built mcp-server bundle — install the published package, or build one first.');
    process.exitCode = 2;
    return;
  }
  // The proxy the gateway itself uses (IT policy, `config set proxy`, then the terminal), so the server calls take its road.
  try {
    applyProxyEnv(process.env, { proxyUrl: resolveProxyUrl(DATA_DIR), proxyLocked: isPolicyLocked('proxy'), policyNoProxy: readPolicy().policy.noProxy });
  } catch (err) {
    console.error(`verify-install could not read the proxy setting: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
    return;
  }
  const mod = await import(pathToFileURL(modPath).href);
  process.exitCode = await mod.runVerifyInstallCli(args, {
    dataDir: DATA_DIR,
    cpPort: Number(SUVEREN_PORT),
    mcpPort: Number(MCP_PORT),
    installPath: PKG_ROOT,
    version: CLI_VERSION,
    profilesDir: join(PKG_ROOT, 'profiles'),
    manifestsDir: join(PKG_ROOT, 'content', 'integrations'),
  });
}

/**
 * `suveren-gateway open` — open the UI in the default browser, on whatever
 * port is configured. The Windows Start Menu entry and the installer's
 * Finish checkbox use this (via launcher.cmd) instead of a hard-coded port.
 */
/** Right after a start the code file may not exist yet: wait (up to 15 s) until the gateway answers, which is after the file is written. */
async function waitForGateway() {
  for (let i = 0; i < 30; i++) {
    try { const r = await fetch(`http://127.0.0.1:${SUVEREN_PORT}/health`, { signal: AbortSignal.timeout(1000) }); if (r.ok) return; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function openUi() {
  await waitForGateway();
  const base = `http://localhost:${SUVEREN_PORT}`;
  // The browser gets a single-use opener (#open=), never the setup code: this address goes on another program's command line.
  // A gateway that is set up: an opener for one touch in this browser, so Touch ID works also where the password was never
  // typed (after the update to 0.59, after 30 days away). Only this OS user can make one (lib/first-start-opener.mjs).
  const os = platform();
  // Linux has no touch unlock: only the first-start opener, as before.
  const fragment = openerFragment(DATA_DIR) || (os === 'linux' ? '' : touchOpenerFragment(DATA_DIR));
  // Never the opener itself on a command line: every user of the computer can read the arguments of another user's
  // processes (`ps` on macOS, /proc on Linux) and would use the opener first. lib/open-browser.mjs builds the command:
  // macOS through AppleScript on stdin, Windows through a hand-off page in the owner-only data folder (lib/handoff.mjs).
  const l = browserLaunch({ os, base, fragment, handoff: (target) => handoffUrl(DATA_DIR, target, OPENER_TTL_MS) });
  const child = spawn(l.cmd, l.args, l.options);
  if (l.stdin !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(l.stdin); }
  // Could not launch a browser: the address for the person, with the code only at a terminal (macOS by AppleScript: the
  // plain address, as before).
  child.on('error', () => { console.log(`Open ${base}${l.stdin === undefined && process.stdout.isTTY ? claimFragment(DATA_DIR) : ''} in your browser.`); });
  child.unref();
  console.log(`Opening ${base}`);
}

function printHelp() {
  console.log(`suveren-gateway — Suveren gateway (Human Agency Protocol)

Usage:
  suveren-gateway start [--detach]           Run the gateway (foreground by default)
    [--as-url <url>]                         Authority Server URL (saved for next time)
    [--ca-file <path>]                       Internal CA bundle (saved for next time)
    [--proxy <url>]                          HTTP(S) proxy (saved for next time — see below)
    [--pin-tls --expect-fingerprint <hex>]   Pin the AS TLS certificate (saved; https:// only — see below)
    [--simulation]                           Block every real system (saved — see \`simulation help\`)
  suveren-gateway stop                       Stop a detached gateway
  suveren-gateway restart                    Stop, then start --detach
  suveren-gateway status                     Show running state + health (incl. simulation mode)
  suveren-gateway open                       Open the gateway in your browser
  suveren-gateway logs [--tail]               Print or tail ~/.suveren/gateway.log
  suveren-gateway service <cmd>               Run as a login service that survives reboot
                                              (install | uninstall | status)
  suveren-gateway config get [as-url|ca-file|app-origin|pin-tls|proxy|port|mcp-port|data-dir]
                                              Print the resolved value(s)
  suveren-gateway config set as-url <url>     Save the Authority Server URL
  suveren-gateway config set ca-file <path>   Save a CA bundle for internal TLS
  suveren-gateway config set app-origin <url> Save where people open the phone app (https://host)
  suveren-gateway config set proxy <url>      Save an HTTP(S) proxy (see below)
  suveren-gateway config set port <port>      Save the gateway port (default 3400)
  suveren-gateway config set mcp-port <port>  Save the port AI assistants connect to (default 3430)
  suveren-gateway config set data-dir <folder>
                                              Save the data folder (default ~/.suveren)
  suveren-gateway config set pin-tls on --expect-fingerprint <hex>
                                              Pin the Authority Server's TLS certificate
                                              (see \`suveren-gateway config help\` for the fingerprint check)
  suveren-gateway config set pin-tls off      Stop enforcing the TLS certificate pin
  suveren-gateway simulation on|off|status    Block (or unblock) every real system
                                              (see \`suveren-gateway simulation help\`)
  suveren-gateway verify-report <file> [--key <hex>] [--online]
                                              Verify an "Export with proof" report file offline —
                                              every signature and every value the page shows
                                              (see \`suveren-gateway verify-report --help\`)
  suveren-gateway check-manifest [--as-it | --manifest-only] [<file|folder>]
                                              Check a company connector the way the gateway checks it at start
                                              (see \`suveren-gateway check-manifest --help\`)
  suveren-gateway verify-install [--read-only] [--hosted]
                                              Check this computer's Suveren setup, one item at a time
                                              (see \`suveren-gateway verify-install --help\`)
  suveren-gateway reset-data [--yes]          Move this gateway's data aside and start empty (stop it first)
  suveren-gateway help                        Print this help

Environment:
  SUVEREN_CP_PORT     UI + API port  (default 3400) — overrides a saved \`config set port\`
  SUVEREN_MCP_PORT    MCP server port (default 3430) — overrides a saved \`config set mcp-port\`
  SUVEREN_DATA_DIR    Data directory (default ~/.suveren) — overrides a saved \`config set data-dir\`
  SUVEREN_AS_URL      Authority Server URL — overrides the saved as-url
  SUVEREN_SIMULATION  1 to force simulation mode for this run — overrides the saved setting
  SUVEREN_BIND_HOST   Listen address (default 127.0.0.1 — this machine only). Anything
                      else lets other machines connect as your agent, so it needs:
  SUVEREN_MCP_TOKEN   Token an AI assistant must send to open a session
                      (Authorization: Bearer <token>, or ?token=<token>)
  SUVEREN_ALLOWED_HOSTS
                      Extra hostnames the UI + API port answers to (comma-separated, no
                      port). By default only localhost and IP addresses are accepted;
                      add a name when you reach the gateway as e.g. mybox.local
  HTTP_PROXY / HTTPS_PROXY / NO_PROXY (upper or lower case)
                      Corporate proxy — honoured for every outbound call to the Authority
                      Server, the update checker, and a remote AI assistant endpoint. A
                      loopback target (127.0.0.1/localhost, incl. a local AI assistant) is
                      never proxied. These win over a saved \`config set proxy\` — UNLESS
                      your organization's IT has set a Proxy/NoProxy policy, which wins
                      over both (see docs/managed-settings.md).

Authority Server resolution order: --as-url flag > SUVEREN_AS_URL env >
saved as-url (\`config set as-url\`) > the installer's setting. There is no
default: without one the gateway starts but cannot sign in.
`);
}


// ─── reset-data ─────────────────────────────────────────────────────────
//
// The page never erases a gateway (no wipe over HTTP). Starting over for a different person is done here, on
// the computer: the data folder is MOVED aside, not deleted, so nothing is lost for good. The settings file
// (config.json: which Authority Server, CA file, proxy, TLS pin, simulation) is copied back, exactly as the page's
// reset keeps it in place (lib/reset-pending.mjs): it says which server this gateway uses, not whose data it holds.
async function resetData(args) {
  const pid = readPid();
  if (pid && judgePid(pid, readPidStartTime(pid)) === 'ours') {
    console.error(`The gateway is running (pid ${pid}). Stop it first: suveren-gateway stop`);
    process.exit(1);
  }
  // A gateway the login service started leaves no PID file: ask the port too, as `start` does (A7-5). Moving the folder
  // under a running gateway would leave its vault key, mandates and connectors live while this says they are gone.
  if (await isPortListening(SUVEREN_PORT)) {
    console.error(`A gateway is running on port ${SUVEREN_PORT}${serviceRunning() ? ' (started by the login service)' : ''}. Stop it first, then reset.`);
    console.error(serviceRunning() ? '  Remove autostart for now:   suveren-gateway service uninstall' : '  Stop it:   suveren-gateway stop');
    process.exit(1);
  }
  if (!existsSync(DATA_DIR)) { console.log(`Nothing to reset: ${DATA_DIR} does not exist.`); return; }
  const target = `${DATA_DIR}.reset-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  if (!args.includes('--yes')) {
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    console.log(`This moves ${DATA_DIR} to ${target} and starts the gateway empty.`);
    console.log('Its vault, mandates and connector logins stay in the moved folder; the gateway no longer uses them.');
    const answer = (await rl.question('Type "reset" to continue: ')).trim();
    rl.close();
    if (answer !== 'reset') { console.log('Cancelled. Nothing changed.'); return; }
  }
  // A gateway set up while suveren.ai was the default, and not started since the update: save the server it used
  // first (lib/as-url-migration.mjs), so the kept settings still name it.
  try {
    const kept = keepUsedAuthorityServer(DATA_DIR, { installAsUrl: INSTALL.asUrl });
    if ('kept' in kept) console.log(keptAuthorityServerLine(kept.kept));
  } catch { /* the settings are kept as they are */ }
  renameSync(DATA_DIR, target);
  console.log(`Moved to ${target}. The next start begins empty.`);
  try {
    keepSettingsAfterMove(target, DATA_DIR);
  } catch (err) {
    // Never leave the gateway without its server: say what to do before the next start.
    console.error(`Could not keep this gateway's settings (${err instanceof Error ? err.message : String(err)}).`);
    console.error(`Before starting it again, copy ${join(target, SETTINGS_FILE)} to ${join(DATA_DIR, SETTINGS_FILE)}.`);
    process.exit(1);
  }
  try {
    const asUrl = effectiveAsUrl();
    console.log(asUrl ? `It keeps its settings and uses this Authority Server: ${asUrl}` : `It keeps its settings. ${NO_AS_HINT[0]}`);
  } catch (err) {
    console.error(`It keeps its settings, but they cannot be used: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

// ─── Entry point ────────────────────────────────────────────────────────
//
// Called last so every declaration above is initialised first.

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] ?? 'help';

  switch (cmd) {
    case 'start':   await start(argv.slice(1)); break;
    case 'stop':    await stop(); break;
    case 'status':  await status(); break;
    case 'restart': await restart(); break;
    case 'open':    await openUi(); break;
    case 'logs':    await logs(argv.slice(1)); break;
    case 'service': await service(argv.slice(1)); break;
    case 'config':
      try { await config(argv.slice(1)); }
      catch (err) {
        // `config get` reads IT's policy: where it cannot be read, say so in IT's words (no stack trace), as every other command does.
        let policyError = null;
        try { readPolicy(); } catch (e) { policyError = e; }
        if (!policyError) throw err;
        console.error(policyUnreadableLine(new PolicyUnreadableError(policyError)));
        process.exitCode = 1;
      }
      break;
    case 'simulation': await simulation(argv.slice(1)); break;
    case 'reset-data': await resetData(argv.slice(1)); break;
    case 'verify-report': await verifyReport(argv.slice(1)); break;
    case 'check-manifest': await checkManifest(argv.slice(1)); break;
    case 'verify-install': await verifyInstall(argv.slice(1)); break;
    case 'help':
    case '--help':
    case '-h':
      printHelp(); break;
    default:
      console.error(`Unknown command: ${cmd}\n`);
      printHelp();
      process.exit(2);
  }
}

await main();
