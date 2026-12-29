/**
 * Saved gateway config (`<dataDir>/config.json`) — the CLI's copy.
 *
 * Mirrors `apps/mcp-server/src/lib/as-config.ts` / `apps/control-plane/src/lib/as-config.ts`
 * (same file shape, same validation rules) but written in plain JS: this
 * runs as bundle/bin/suveren-gateway.js and bundle/server.js, which are
 * hand-authored ESM shipped as-is (not built by tsup like the apps), so
 * there is no shared runtime package to import the TS version from. Keep
 * all three in step if the shape or validation rules change.
 *
 * Not secret — an Authority Server URL and a CA file path are not
 * credentials — so this is plain JSON, same trust level as the rest of
 * config.json.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { readPolicy } from './policy.mjs';
import { checkDataFormat, isDataFileFormatError } from './data-format.mjs';

// There is NO default Authority Server (decided 2026-12-11): a gateway that was told no address starts
// "unconfigured" and refuses every Authority Server call (`as_not_configured`) until one is set — by IT policy
// (`AsUrl`), the installer (MSI `AS_URL`), `start --as-url`, `config set as-url` or SUVEREN_AS_URL.

/** The host of Suveren's test server (the hosted one). Not a default: a gateway uses it only when someone set it. */
const TEST_SERVER_HOST = 'suveren.ai';

/**
 * Whether an Authority Server address is Suveren's test server: compared by origin (`https://` and the host, with or
 * without its `www.`), so a company's own server, another port or `http://` never counts.
 */
export function isTestServerAsUrl(url) {
  if (!url) return false;
  let origin;
  try { origin = new URL(url).origin; } catch { return false; }
  return origin === `https://${TEST_SERVER_HOST}` || origin === `https://www.${TEST_SERVER_HOST}`;
}

/** Printed by `start` while the gateway uses Suveren's test server (approved 2026-12-10, B3). Never sent to the AI. */
export const TEST_SERVER_START_NOTE = "Note: this gateway uses Suveren's test server, for testing only. To use your own: suveren-gateway config set as-url <address>";

/** The start note for this address, or null for any other Authority Server. */
export function testServerStartNote(url) {
  return isTestServerAsUrl(url) ? TEST_SERVER_START_NOTE : null;
}

/** How `config get` names an Authority Server address: Suveren's test server says it is one (approved 2026-12-13). */
export function describeAsUrl(url) {
  return isTestServerAsUrl(url) ? `${url} (Suveren's test server, for testing only)` : url;
}

function configPath(dataDir) {
  return join(dataDir, 'config.json');
}

/** Tolerant of a missing or corrupt file — both degrade to "{}", never throw. */
export function readConfig(dataDir) {
  const path = configPath(dataDir);
  if (!existsSync(path)) return {};
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    checkDataFormat(path, data);
    const out = {};
    if (typeof data.asUrl === 'string') out.asUrl = data.asUrl;
    if (typeof data.caFile === 'string') out.caFile = data.caFile;
    if (typeof data.appOrigin === 'string') out.appOrigin = data.appOrigin;
    if (typeof data.pinTls === 'boolean') out.pinTls = data.pinTls;
    if (typeof data.pinTlsExpectedFingerprint === 'string') out.pinTlsExpectedFingerprint = data.pinTlsExpectedFingerprint;
    if (typeof data.simulation === 'boolean') out.simulation = data.simulation;
    if (typeof data.proxyUrl === 'string') out.proxyUrl = data.proxyUrl;
    if (data.deviceKeys === 'on') out.deviceKeys = 'on';
    return out;
  } catch (err) {
    if (isDataFileFormatError(err)) throw err; // a newer gateway's settings: refused, never read as "nothing saved"
    return {};
  }
}

/**
 * Strict counterpart used only by resolveAsUrl: distinguishes "genuinely
 * absent" (fine — falls through to the next tier) from "present but
 * unparsable" (must refuse to start, not silently behave like an empty
 * file — see resolveAsUrl's doc comment).
 */
function readConfigStrict(dataDir) {
  const path = configPath(dataDir);
  if (!existsSync(path)) return {};
  let data;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`Could not parse ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  checkDataFormat(path, data);
  const out = {};
  if (typeof data.asUrl === 'string') out.asUrl = data.asUrl;
  if (typeof data.caFile === 'string') out.caFile = data.caFile;
  if (typeof data.pinTls === 'boolean') out.pinTls = data.pinTls;
  if (typeof data.pinTlsExpectedFingerprint === 'string') out.pinTlsExpectedFingerprint = data.pinTlsExpectedFingerprint;
  if (typeof data.simulation === 'boolean') out.simulation = data.simulation;
  if (typeof data.proxyUrl === 'string') out.proxyUrl = data.proxyUrl;
  return out;
}

export function writeConfig(dataDir, patch) {
  const merged = { ...readConfig(dataDir), ...patch };
  const path = configPath(dataDir);
  // Keep the file's other settings (fields another writer owns): this writer only changes what `patch` names.
  let others = {};
  try {
    const raw = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) others = raw;
  } catch { others = {}; }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ version: 1, ...others, ...merged }, null, 2), { encoding: 'utf8', mode: 0o600 });
  // `mode` applies only to a new file: one that was there before is made owner-only too (A7-6).
  if (process.platform !== 'win32') { try { chmodSync(path, 0o600); } catch { /* not ours to change */ } }
  return merged;
}

/**
 * Validate + normalize a candidate Authority Server URL.
 * https only, except http://localhost / http://127.0.0.1; trailing slash
 * stripped rather than rejected. Returns `{ ok, url }` or `{ ok: false, error }`.
 */
export function validateAsUrl(candidate) {
  const trimmed = (candidate ?? '').trim();
  if (!trimmed) return { ok: false, error: 'The Authority Server URL is empty.' };

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `"${trimmed}" is not a valid URL.` };
  }

  const isLocalHttp =
    parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    return {
      ok: false,
      error: `"${trimmed}" must use https:// (http:// is only allowed for http://localhost or http://127.0.0.1).`,
    };
  }

  let normalized = `${parsed.origin}${parsed.pathname}${parsed.search}${parsed.hash}`;
  if (normalized.endsWith('/') && normalized !== `${parsed.origin}/`) {
    normalized = normalized.slice(0, -1);
  } else if (normalized === `${parsed.origin}/`) {
    normalized = parsed.origin;
  }

  return { ok: true, url: normalized };
}

/**
 * Validate a candidate CA file path: must exist and be readable. Returns an
 * ABSOLUTE path (resolved against the CURRENT working directory) — a
 * relative one saved as-is would resolve differently depending on where a
 * later `start`/autostart happens to run from (a login service's cwd is
 * rarely the directory someone typed the flag from). Does not check that it
 * PARSES as PEM — Node reports that itself, loudly, at TLS handshake time if
 * it's wrong, which is soon enough for a rare setup step.
 */
export function validateCaFile(candidate) {
  const trimmed = (candidate ?? '').trim();
  if (!trimmed) return { ok: false, error: 'The CA file path is empty.' };
  const absolute = resolve(process.cwd(), trimmed);
  if (!existsSync(absolute)) return { ok: false, error: `No file at "${absolute}".` };
  return { ok: true, path: absolute };
}

/**
 * The phone app's address (`config set app-origin`): a bare origin, https (http only on localhost). A trailing slash is
 * dropped; a path, query or login is refused. Same rule as the policy readers' validateAppOrigin.
 */
export function validateAppOrigin(candidate) {
  const trimmed = (candidate ?? '').trim();
  let u;
  try { u = new URL(trimmed); } catch { return { ok: false, error: `"${trimmed}" is not a web address.` }; }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    return { ok: false, error: 'It must start with https:// (http:// only for localhost).' };
  }
  if (u.origin !== trimmed.replace(/\/$/, '')) {
    return { ok: false, error: 'It must be the address only, like https://app.example.com: no path, query or login.' };
  }
  return { ok: true, origin: u.origin };
}

/**
 * Resolution order: IT policy > env SUVEREN_AS_URL (also how `start --as-url` reaches the children) > saved config
 * (`config set as-url`, `start --as-url`) > the installer's setting (MSI `AS_URL`, `installAsUrl`) > NOT SET.
 * A policy-set AsUrl (see policy.mjs) wins unconditionally — that is the
 * whole point of "locked" — and is already validated by readPolicy(), which
 * throws (refusing to start) on a bad policy value the same way this
 * function throws on a bad env/saved one. Throws on an explicitly-set-but-
 * invalid env var, AND on a saved value that is present but invalid or on a
 * config.json that won't parse — fail closed, audibly: a wrong address must
 * never be replaced by another one.
 * Returns undefined when nothing is set: the gateway then starts unconfigured (it never guesses a server).
 */
export function resolveAsUrl(dataDir, installAsUrl) {
  return resolveAsUrlWithSource(dataDir, installAsUrl).url;
}

/** `resolveAsUrl`, plus where the address came from: 'policy' | 'env' | 'saved' | 'install' | 'none'. */
export function resolveAsUrlWithSource(dataDir, installAsUrl) {
  const policyUrl = readPolicy().policy.asUrl;
  if (policyUrl) return { url: policyUrl, source: 'policy' };

  const envUrl = process.env.SUVEREN_AS_URL;
  if (envUrl) {
    const v = validateAsUrl(envUrl);
    if (!v.ok) throw new Error(`Invalid SUVEREN_AS_URL: ${v.error}`);
    return { url: v.url, source: 'env' };
  }
  const saved = readConfigStrict(dataDir).asUrl;
  if (saved) {
    const v = validateAsUrl(saved);
    if (!v.ok) throw new Error(`Invalid saved as-url "${saved}" in ${dataDir}/config.json: ${v.error}`);
    return { url: v.url, source: 'saved' };
  }
  if (installAsUrl) {
    const v = validateAsUrl(installAsUrl);
    if (!v.ok) throw new Error(`Invalid as-url "${installAsUrl}" set by the installer: ${v.error}`);
    return { url: v.url, source: 'install' };
  }
  return { url: undefined, source: 'none' };
}

/** The effective CA file path: IT policy first (locked — see policy.mjs),
 *  else the saved value. No env/flag tier (see bundle/server.js, the one
 *  place that reads and acts on it). */
export function resolveCaFile(dataDir) {
  const policyCaFile = readPolicy().policy.caFile;
  if (policyCaFile) return policyCaFile;
  return readConfig(dataDir).caFile;
}

/**
 * Validate a candidate proxy URL: `http://` or `https://`, with an optional
 * `user:pass@` and port. This is a CONVENIENCE for operators who would
 * otherwise have to set `HTTP_PROXY`/`HTTPS_PROXY` themselves — those
 * environment variables remain the actual requirement (every process this
 * gateway runs honours them directly; see proxy-env.ts in both apps) and
 * always win if set, same precedence as `SUVEREN_AS_URL` over a saved
 * `as-url`. Saving a proxy here sets BOTH `HTTP_PROXY` and `HTTPS_PROXY` for
 * every process bundle/server.js spawns (see that file) — there is no
 * separate saved value for each, matching how a single corporate proxy
 * almost always handles both schemes.
 */
export function validateProxyUrl(candidate) {
  const trimmed = (candidate ?? '').trim();
  if (!trimmed) return { ok: false, error: 'The proxy URL is empty.' };
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `"${trimmed}" is not a valid URL.` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `"${trimmed}" must use http:// or https://.` };
  }
  return { ok: true, url: trimmed };
}

/** The effective proxy URL: IT policy first (locked — see policy.mjs), else
 *  the saved value. No env/flag tier of its own here — see bundle/server.js,
 *  the one place that turns this into HTTP_PROXY/HTTPS_PROXY for the
 *  children it spawns, and which also decides whether that OVERRIDES an
 *  operator's own HTTP_PROXY/HTTPS_PROXY (only when policy-locked) or merely
 *  fills them in when absent (the saved-value case). */
export function resolveProxyUrl(dataDir) {
  const policyProxy = readPolicy().policy.proxy;
  if (policyProxy) return policyProxy;
  return readConfig(dataDir).proxyUrl;
}

/**
 * Validate a candidate --pin-tls value against the EFFECTIVE Authority
 * Server URL: TLS pinning on an http:// AS (only ever localhost/127.0.0.1 —
 * see validateAsUrl) has nothing to pin, so enabling it there is refused
 * rather than silently accepted and then doing nothing.
 */
export function validatePinTls(effectiveAsUrl) {
  let parsed;
  try {
    parsed = new URL(effectiveAsUrl);
  } catch {
    return { ok: false, error: `"${effectiveAsUrl}" is not a valid URL.` };
  }
  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: `--pin-tls requires an https:// Authority Server URL (currently "${effectiveAsUrl}") — there is no TLS certificate to pin.`,
    };
  }
  return { ok: true };
}

/** The effective pin-tls setting: IT policy first (locked — see policy.mjs),
 *  else the saved value. No env/flag tier — only ever set through
 *  `--pin-tls` / `config set pin-tls on|off`. Default false: opt-in,
 *  never silently on. */
export function resolvePinTls(dataDir) {
  const policyPinTls = readPolicy().policy.pinTls;
  if (policyPinTls !== undefined) return policyPinTls;
  return readConfig(dataDir).pinTls === true;
}

/**
 * A fingerprint confirmed via `--expect-fingerprint` BEFORE any signing-key
 * pairing exists yet (so there is no as-pairing.json to attach a TLS pin
 * to — see as-pairing.mjs's `recordTlsPin`, which needs an existing record).
 * Staged here until the first verified sign-in challenge: that challenge
 * MUST match this value (enforced exactly like an already-stored pin — see
 * the control plane's checkAsKeyBeforeLogin), and once it does, the value
 * moves into as-pairing.json and this staging field is cleared. Absent in
 * every other case — once a real pairing with a TLS pin exists, that record
 * is authoritative and this is never consulted again.
 */
export function resolvePinTlsExpectedFingerprint(dataDir) {
  return readConfig(dataDir).pinTlsExpectedFingerprint;
}

/**
 * The effective simulation-mode setting: IT policy first — LOCKED, meaning
 * `simulation off` must refuse rather than write a saved value that would
 * be overridden anyway (see the CLI's `simulation` subcommand) — else the
 * saved value (default false — off, nothing changes for a normal install).
 * No env/flag tier of its own here: `start --simulation` and `simulation
 * on|off` both go through `writeConfig`, and bundle/server.js is the one
 * place that turns this saved value into `SUVEREN_SIMULATION` for the
 * children it spawns (see that file's doc comment) — mirroring how
 * `resolveCaFile` works, not how `resolveAsUrl` works (no env override
 * here; an operator who wants to force it for one run can still set
 * SUVEREN_SIMULATION directly, which server.js honours ahead of this saved
 * value, but NOT ahead of policy — policy is the top precedence tier).
 */
export function resolveSimulation(dataDir) {
  const policySimulation = readPolicy().policy.simulation;
  if (policySimulation !== undefined) return policySimulation;
  return readConfig(dataDir).simulation === true;
}

/**
 * The value of SUVEREN_DEVICE_KEYS ('on' | 'off' | undefined) that bundle/server.js hands to the control plane and
 * the MCP server. Both read only that one variable, and an autostart launcher carries no environment, so a switch set
 * only by hand ("export SUVEREN_DEVICE_KEYS=on" in the launcher) is lost the next time the launcher is rewritten.
 *   - the variable says 'on' or 'off': that stands (a deliberate setting);
 *   - otherwise 'on' when the vault file already has an unlock-password header (this gateway was set up with device
 *     keys), or config.json says `deviceKeys: 'on'` (a NEW gateway, see below);
 *   - otherwise 'on' for a NEW gateway: no vault file yet and listening on this computer only. New installs start
 *     with the unlock password and Connect, never with the API key (owner decision, 2026-11-30). `fresh: true` tells the
 *     caller to save that choice in config.json, so it holds once the vault file exists;
 *   - otherwise undefined: an existing gateway set up with the API key keeps working as before, and a container or a
 *     gateway bound beyond this computer stays off (device keys refuse to run there: `not_local`).
 * Reads the vault file only to look for the header key; nothing in it is used or logged.
 */
export function resolveDeviceKeys(dataDir, env = process.env) {
  return resolveDeviceKeysWithReason(dataDir, env).value;
}

/** `resolveDeviceKeys`, plus `fresh: true` when the 'on' comes from this being a new gateway (save it). */
export function resolveDeviceKeysWithReason(dataDir, env = process.env) {
  const v = env.SUVEREN_DEVICE_KEYS;
  if (v === 'on' || v === 'off') return { value: v, fresh: false };
  const path = join(dataDir, 'vault.enc.json');
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      checkDataFormat(path, parsed);
      if (parsed && typeof parsed === 'object' && 'password' in parsed) return { value: 'on', fresh: false };
    } catch (err) {
      if (isDataFileFormatError(err)) throw err;
      return { value: undefined, fresh: false };
    }
    // A saved 'on' counts only where device keys can run: never in a container or bound beyond this computer.
    return { value: localOnly(env) ? readConfig(dataDir).deviceKeys : undefined, fresh: false };
  }
  if (!localOnly(env)) return { value: undefined, fresh: false };
  if (readConfig(dataDir).deviceKeys === 'on') return { value: 'on', fresh: false };
  return { value: 'on', fresh: true };
}

/**
 * Save `deviceKeys: 'on'` for a new gateway (bundle/server.js, when resolveDeviceKeysWithReason says `fresh`). Only when
 * config.json is absent or parses as a JSON object: a hand-broken file is left exactly as it is, so resolveAsUrl still
 * refuses it with its own message instead of the file being silently replaced. Returns whether it saved.
 */
export function saveFreshDeviceKeys(dataDir) {
  const path = configPath(dataDir);
  if (existsSync(path)) {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    } catch {
      return false;
    }
  }
  writeConfig(dataDir, { deviceKeys: 'on' });
  return true;
}

/** A gateway that listens on this computer only: not in a container, no bind host beyond loopback. */
function localOnly(env) {
  if (env.SUVEREN_CONTAINER === '1') return false;
  const host = env.SUVEREN_BIND_HOST;
  return host === undefined || host === '' || host === '127.0.0.1' || host === 'localhost' || host === '::1';
}
