/**
 * Managed-settings policy — IT-controlled overrides that an employee cannot
 * change locally (W3 of the Windows installer track; see
 * suveren-as/docs/work-plan.md, "Added 2026-10-02 — Windows installer").
 *
 * Sources, highest precedence first:
 *   1. Windows registry `HKLM\SOFTWARE\Policies\Suveren\Gateway`, then
 *      `HKCU\SOFTWARE\Policies\Suveren\Gateway` (HKLM wins over HKCU).
 *      Read via `reg query` (child_process) — no native modules. Skipped
 *      entirely on non-Windows.
 *   2. A JSON file: `%ProgramData%\Suveren\gateway-policy.json` (Windows),
 *      `/Library/Application Support/Suveren/gateway-policy.json` (macOS),
 *      `/etc/suveren/gateway-policy.json` (Linux).
 *   Test-only environment switches can redirect both, but only on a machine
 *   with no IT policy — see "Where IT's policy lives" below.
 *
 * A key present in EITHER source is LOCKED: every resolver in this codebase
 * (resolveAsUrl, resolveCaFile, resolvePinTls, resolveProxyUrl,
 * resolveSimulation / isSimulationMode) must return the policy value
 * regardless of env var, saved config.json, or CLI flag — see those
 * modules' own doc comments for where this is wired in. Overall precedence:
 * policy > env > saved config > defaults.
 *
 * `Proxy` is the one key that OVERRIDES an environment variable rather than
 * merely out-ranking a saved value: on a Windows company laptop the proxy is
 * set in system settings, not `HTTP_PROXY`/`HTTPS_PROXY` — see
 * bundle/server.js, which sets both env vars from the policy value
 * unconditionally when `Proxy` is locked (every other locked key has no env
 * tier to override in the first place). `NoProxy` is read the same way but
 * has no saved-config/CLI counterpart at all — NO_PROXY stays env-only
 * except for this one override.
 *
 * Registry value names = JSON file keys (PascalCase, matching what an IT
 * admin would see in either place): AsUrl, CaFile, PinTls, Proxy, NoProxy,
 * Simulation, InstallMethod, Port, McpPort, DataDir, Team.
 *
 * `Team` (work-plan "Added 2026-10-11 — an account is Personal OR in one
 * team", WS4) binds a managed gateway to one team id (not name — names are
 * not unique across accounts): sign-in is refused unless the signing-in
 * account's ACTIVE workspace is that team, and the gateway locks itself
 * (same mechanism as a session ending) if the account later leaves it. See
 * apps/control-plane/src/routes/auth.ts and lib/managed-team.ts.
 *
 * Mirrored (same logic, duplicated — no shared runtime package between the
 * CLI and the two apps, see config.mjs's doc comment for the established
 * pattern) in `apps/mcp-server/src/lib/policy.ts` and
 * `apps/control-plane/src/lib/policy.ts`. Keep all three in step.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

// Port, McpPort and DataDir exist ONLY here, not in the two apps' TS
// mirrors: they are resolved by the CLI and bundle/server.js alone (see
// install-settings.mjs), which hand the result to the apps as plain env vars.
const POLICY_KEYS = ['AsUrl', 'CaFile', 'PinTls', 'Proxy', 'NoProxy', 'Simulation', 'InstallMethod', 'Port', 'McpPort', 'DataDir', 'Team'];

/** The documented production path, relative to the hive — never changes for
 *  a real install. The test switch `SUVEREN_POLICY_REGISTRY_KEY` (ignored
 *  wherever IT has set a policy — see readPolicy) moves it; it
 *  exists purely so `gateway-policy-windows-registry.test.ts` can point at a
 *  unique per-run key instead of the real one: `pnpm -r test` runs every
 *  workspace package in parallel, so a test writing to the REAL key would
 *  race every OTHER package's tests reading the real registry on the same
 *  Windows CI runner at the same time (this raced in practice — see
 *  `SUVEREN_POLICY_REGISTRY` below for the other half of the fix). */
const DEFAULT_REGISTRY_BASE_KEY = 'SOFTWARE\\Policies\\Suveren\\Gateway';

/** The full `HIVE\base\key` path `reg query`/`reg add` operate on. A pure
 *  function (no I/O) so a test can assert the default without mocking
 *  anything — see gateway-policy.test.ts's "documented default paths". */
export function registryKeyPath(hive) {
  const baseKey = process.env.SUVEREN_POLICY_REGISTRY_KEY || DEFAULT_REGISTRY_BASE_KEY;
  return `${hive}\\${baseKey}`;
}

/**
 * Validate + normalize a candidate Authority Server URL — the SAME rule
 * `config set as-url` enforces (see config.mjs's validateAsUrl), duplicated
 * rather than imported so this module has no dependency on config.mjs (the
 * TS mirrors of each live in different files entirely).
 */
function validateAsUrl(candidate) {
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

/** Same rule as config.mjs's validateCaFile: must exist on disk. Resolved
 *  against cwd like the CLI flag is — a policy-set relative path is
 *  unusual, but behaving consistently with `config set ca-file` beats a
 *  second rule nobody remembers. */
function validateCaFile(candidate) {
  const trimmed = (candidate ?? '').trim();
  if (!trimmed) return { ok: false, error: 'The CA file path is empty.' };
  if (!existsSync(trimmed)) return { ok: false, error: `No file at "${trimmed}".` };
  return { ok: true, path: trimmed };
}

/** WS4: a team id — just a non-empty string, same tolerance as NoProxy's
 *  grammar-free validation. Not a specific id SHAPE (e.g. `grp_…`) on
 *  purpose — the gateway has no business hard-coding the Authority Server's
 *  internal id format, only requiring that IT actually set something. */
function validateTeamId(candidate) {
  const trimmed = (candidate ?? '').trim();
  if (!trimmed) return { ok: false, error: 'The team id is empty.' };
  return { ok: true, id: trimmed };
}

/** Same rule as config.mjs's validateProxyUrl: http:// or https:// only. */
function validateProxyUrl(candidate) {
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

/** Same rule as install-settings.mjs's validatePort (duplicated, not
 *  imported — that module imports this one): 1024–65535. A REG_DWORD
 *  arrives as a number, a REG_SZ / JSON value as either. */
function validatePort(candidate) {
  const raw = String(candidate ?? '').trim();
  if (!/^\d+$/.test(raw)) return { ok: false, error: `"${raw}" is not a port number.` };
  const port = Number(raw);
  if (port < 1024 || port > 65535) return { ok: false, error: `${port} is outside 1024–65535.` };
  return { ok: true, port };
}

/** Same rule as install-settings.mjs's validateDataDir: an absolute path
 *  that is not an existing file. It need not exist yet. */
function validateDataDir(candidate) {
  const raw = String(candidate ?? '').trim();
  if (!raw) return { ok: false, error: 'The data folder path is empty.' };
  if (!isAbsolute(raw)) return { ok: false, error: `"${raw}" is not a full path.` };
  const path = resolve(raw);
  if (existsSync(path) && !statSync(path).isDirectory()) return { ok: false, error: `"${path}" is a file, not a folder.` };
  return { ok: true, path };
}

/** Accepts a JSON boolean, or the DWORD-style 0/1 (as a number OR a string,
 *  since the registry parser below hands back numbers but a hand-edited
 *  JSON file might use either). Returns undefined — not a default — for
 *  anything else, so the caller can tell "not a boolean" from "false". */
function coerceBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 0) return false;
    if (value === 1) return true;
    return undefined;
  }
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === 'true' || v === '1') return true;
    if (v === 'false' || v === '0') return false;
  }
  return undefined;
}

// ─── Registry (Windows only) ────────────────────────────────────────────

/**
 * Parse `reg query "HKLM\...\Gateway"` stdout. Real output looks like:
 *
 *   HKEY_LOCAL_MACHINE\SOFTWARE\Policies\Suveren\Gateway
 *       AsUrl    REG_SZ    https://as.company.internal
 *       PinTls    REG_DWORD    0x1
 *
 * Value lines are 4-space-indented; columns are separated by runs of
 * whitespace. REG_DWORD values print as hex ("0x1"), parsed to a number
 * here so coerceBoolean can treat it like any other 0/1.
 */
export function parseRegQueryOutput(stdout) {
  const out = {};
  const lineRe = /^ {4}(\S+)\s+(REG_SZ|REG_EXPAND_SZ|REG_DWORD|REG_QWORD|REG_BINARY|REG_MULTI_SZ)\s+(.*)$/;
  for (const line of stdout.split(/\r?\n/)) {
    const m = lineRe.exec(line);
    if (!m) continue;
    const [, name, type, rawValue] = m;
    if (!POLICY_KEYS.includes(name)) continue;
    if (type === 'REG_DWORD' || type === 'REG_QWORD') {
      out[name] = parseInt(rawValue, 16);
    } else {
      out[name] = rawValue;
    }
  }
  return out;
}

// ─── Where IT's policy lives, and the test switches ─────────────────────
//
// IT's policy lives at fixed places a normal user cannot write: the registry
// key `DEFAULT_REGISTRY_BASE_KEY` under HKLM and HKCU (Windows) and the
// system file `systemPolicyFilePath()`. Three environment variables exist
// for tests only — `SUVEREN_POLICY_FILE`, `SUVEREN_POLICY_REGISTRY=off` and
// `SUVEREN_POLICY_REGISTRY_KEY` (unit tests, Rehearsal, suveren-e2e). They
// take effect ONLY on a machine that has no IT policy at all. Wherever IT has
// set a policy, the gateway reads exactly that policy and ignores the three
// variables, so whoever starts the gateway cannot switch IT's lock off with
// an environment variable. (Up to 0.52.1 the three were honoured always.)

let systemLocationsForTests = null;

/** Test-only, in-process: move where the gateway looks for IT's own policy,
 *  so a unit test can put a "real" IT policy somewhere writable. Not an
 *  environment variable on purpose — nothing outside this process can call it. */
export function _setSystemPolicyLocationsForTests(locations) {
  systemLocationsForTests = locations;
  cached = null;
}

/** The Windows system drive, e.g. `C:`. Not from `ProgramData`, `SystemRoot`
 *  or `SystemDrive`: anyone can set those for the processes they start, which
 *  would move where the gateway looks for IT's policy and which `reg.exe` it
 *  runs. `C:` whenever Windows lives there; only otherwise `SystemDrive`,
 *  and only if that drive really has Windows on it. */
export function windowsSystemDrive() {
  if (existsSync('C:\\Windows\\System32\\reg.exe')) return 'C:';
  const drive = (process.env.SystemDrive || '').trim();
  if (/^[A-Za-z]:$/.test(drive) && existsSync(`${drive}\\Windows\\System32\\reg.exe`)) return drive;
  return 'C:';
}

/** Where IT puts the policy file. Never redirected by an environment variable. */
export function systemPolicyFilePath() {
  if (systemLocationsForTests?.file) return systemLocationsForTests.file;
  if (process.platform === 'win32') {
    return `${windowsSystemDrive()}\\ProgramData\\Suveren\\gateway-policy.json`;
  }
  if (process.platform === 'darwin') {
    return '/Library/Application Support/Suveren/gateway-policy.json';
  }
  return '/etc/suveren/gateway-policy.json';
}

/** The policy file the test switch points at, else IT's own. */
export function policyFilePath() {
  if (process.env.SUVEREN_POLICY_FILE) return process.env.SUVEREN_POLICY_FILE;
  return systemPolicyFilePath();
}

/** One registry key (`HIVE\base\key`). Not Windows, or `reg` answering
 *  "not found" (exit 1) = not present. Anything else — `reg.exe` missing or
 *  failing in another way — THROWS: counting an unreadable key as "no
 *  policy" would switch IT's lock off. `reg.exe` is run by its full System32
 *  path, never looked up through PATH or the current folder, where anyone
 *  could put a program of that name. */
function readRegistryKey(path) {
  const source = `the registry policy (${path})`;
  if (process.platform !== 'win32') return { values: {}, source, present: false };
  const reg = `${windowsSystemDrive()}\\Windows\\System32\\reg.exe`;
  const query = (key) => spawnSync(reg, ['query', key], { encoding: 'utf8', windowsHide: true });
  const fail = (result) => {
    const why = result.error ? result.error.message : `exit ${result.status ?? result.signal}${result.stderr ? `: ${String(result.stderr).trim()}` : ''}`;
    throw new Error(`Could not read ${source} with ${reg} (${why}), so IT's settings cannot be checked. The gateway stops here rather than run without them.`);
  };
  const result = query(path);
  if (result.status === 0) return { values: parseRegQueryOutput(result.stdout || ''), source, present: true };
  if (result.status !== 1) fail(result);
  // `reg` exits 1 for "not found" AND for "access denied" or "registry
  // editing disabled by your administrator". Counting the latter as "no
  // policy" would switch IT's lock off exactly on locked-down laptops, so
  // "not found" is confirmed by reading upward: the nearest readable parent
  // must list no child on the way down (`SOFTWARE` always exists).
  const parts = path.split('\\');
  for (let depth = parts.length - 1; depth >= 2; depth -= 1) {
    const parent = query(parts.slice(0, depth).join('\\'));
    if (parent.status === 1) continue;
    if (parent.status !== 0) fail(parent);
    const child = `\\${parts.slice(1, depth + 1).join('\\')}`.toLowerCase();
    const listed = String(parent.stdout || '').split(/\r?\n/).some((line) => line.trim().toLowerCase().endsWith(child));
    if (listed) fail(result);
    return { values: {}, source, present: false };
  }
  return fail(result);
}

/** Throws (fail closed, audibly) when the file exists but is not valid JSON.
 *  A missing file is the normal "no policy set" case. */
function readPolicyFileAt(path) {
  const source = `the policy file (${path})`;
  if (!existsSync(path)) return { values: {}, source, present: false };
  let data;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`Could not parse policy file ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const values = {};
  for (const key of POLICY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      values[key] = data[key];
    }
  }
  return { values, source, present: true };
}

/** IT's own policy, in precedence order: HKLM, HKCU, file. */
function readSystemSources() {
  const baseKey = systemLocationsForTests?.registryBaseKey ?? DEFAULT_REGISTRY_BASE_KEY;
  return [
    readRegistryKey(`HKLM\\${baseKey}`),
    readRegistryKey(`HKCU\\${baseKey}`),
    readPolicyFileAt(systemPolicyFilePath()),
  ];
}

function testSwitchesSet() {
  return Boolean(
    process.env.SUVEREN_POLICY_FILE || process.env.SUVEREN_POLICY_REGISTRY || process.env.SUVEREN_POLICY_REGISTRY_KEY,
  );
}

/** The sources as the test switches redirect them. Used only on a machine
 *  without IT policy (see readPolicy). */
function readSwitchedSources() {
  const registryOff = process.env.SUVEREN_POLICY_REGISTRY === 'off';
  const none = (hive) => ({ values: {}, source: `the registry policy (${registryKeyPath(hive)})`, present: false });
  return [
    registryOff ? none('HKLM') : readRegistryKey(registryKeyPath('HKLM')),
    registryOff ? none('HKCU') : readRegistryKey(registryKeyPath('HKCU')),
    readPolicyFileAt(policyFilePath()),
  ];
}

// ─── Merge + validate ───────────────────────────────────────────────────

/** First entry (in precedence order) that defines each key wins. Returns
 *  the merged raw values plus, per key, which source they came from (for
 *  error messages). */
function mergeBySource(entries) {
  const merged = {};
  const sourceOf = {};
  for (const key of POLICY_KEYS) {
    for (const entry of entries) {
      if (Object.prototype.hasOwnProperty.call(entry.values, key) && entry.values[key] !== undefined) {
        merged[key] = entry.values[key];
        sourceOf[key] = entry.source;
        break;
      }
    }
  }
  return { merged, sourceOf };
}

let cached = null;

/**
 * Read + validate the effective policy. Memoized for the life of the
 * process (registry reads spawn a child process — doing that on every
 * `isSimulationMode()` call, which runs per tool call, would be a
 * synchronous fork on the hot path). Policy changes take effect on the next
 * restart anyway, same as every other setting here — see
 * `_resetPolicyCacheForTests` for the one case that needs otherwise.
 *
 * Throws a named error — mentioning the key, the offending value, and which
 * source it came from — on an invalid value, exactly like a bad `config
 * set` input (see config.mjs's resolveAsUrl doc comment on failing closed
 * and audibly rather than silently falling back).
 */
export function readPolicy() {
  if (cached) return cached;

  // IT's policy first. The test switches count only where IT has none
  // (see "Where IT's policy lives" above). Both reads may throw on a bad
  // policy file — propagated, not swallowed.
  const system = readSystemSources();
  const itPolicyPresent = system.some((entry) => entry.present);
  if (itPolicyPresent && testSwitchesSet()) {
    process.stderr.write(
      'Suveren gateway: IT has set a policy on this computer, so SUVEREN_POLICY_FILE, SUVEREN_POLICY_REGISTRY and SUVEREN_POLICY_REGISTRY_KEY are ignored.\n',
    );
  }
  const entries = !itPolicyPresent && testSwitchesSet() ? readSwitchedSources() : system;

  const { merged, sourceOf } = mergeBySource(entries);

  const policy = {};
  const locked = new Set();

  if (merged.AsUrl !== undefined) {
    const v = validateAsUrl(String(merged.AsUrl));
    if (!v.ok) {
      throw new Error(`Invalid policy AsUrl ("${merged.AsUrl}") from ${sourceOf.AsUrl}: ${v.error}`);
    }
    policy.asUrl = v.url;
    locked.add('asUrl');
  }

  if (merged.CaFile !== undefined) {
    const v = validateCaFile(String(merged.CaFile));
    if (!v.ok) {
      throw new Error(`Invalid policy CaFile ("${merged.CaFile}") from ${sourceOf.CaFile}: ${v.error}`);
    }
    policy.caFile = v.path;
    locked.add('caFile');
  }

  if (merged.PinTls !== undefined) {
    const b = coerceBoolean(merged.PinTls);
    if (b === undefined) {
      throw new Error(
        `Invalid policy PinTls ("${merged.PinTls}") from ${sourceOf.PinTls}: must be a boolean or 0/1.`,
      );
    }
    policy.pinTls = b;
    locked.add('pinTls');
  }

  if (merged.Proxy !== undefined) {
    const v = validateProxyUrl(String(merged.Proxy));
    if (!v.ok) {
      throw new Error(`Invalid policy Proxy ("${merged.Proxy}") from ${sourceOf.Proxy}: ${v.error}`);
    }
    policy.proxy = v.url;
    locked.add('proxy');
  }

  // NoProxy has no saved-config/CLI counterpart — just a string, no URL
  // shape to validate (it's a NO_PROXY-style hostname list, same grammar as
  // the env var itself).
  if (merged.NoProxy !== undefined) {
    const raw = String(merged.NoProxy).trim();
    if (!raw) {
      throw new Error(`Invalid policy NoProxy ("${merged.NoProxy}") from ${sourceOf.NoProxy}: must not be empty.`);
    }
    policy.noProxy = raw;
    locked.add('noProxy');
  }

  if (merged.Simulation !== undefined) {
    const b = coerceBoolean(merged.Simulation);
    if (b === undefined) {
      throw new Error(
        `Invalid policy Simulation ("${merged.Simulation}") from ${sourceOf.Simulation}: must be a boolean or 0/1.`,
      );
    }
    policy.simulation = b;
    locked.add('simulation');
  }

  if (merged.InstallMethod !== undefined) {
    const raw = String(merged.InstallMethod).trim().toLowerCase();
    if (raw !== 'managed') {
      throw new Error(
        `Invalid policy InstallMethod ("${merged.InstallMethod}") from ${sourceOf.InstallMethod}: only "managed" is supported.`,
      );
    }
    policy.installMethod = 'managed';
    locked.add('installMethod');
  }

  for (const [rawKey, key] of [['Port', 'port'], ['McpPort', 'mcpPort']]) {
    if (merged[rawKey] === undefined) continue;
    const v = validatePort(merged[rawKey]);
    if (!v.ok) {
      throw new Error(`Invalid policy ${rawKey} ("${merged[rawKey]}") from ${sourceOf[rawKey]}: ${v.error}`);
    }
    policy[key] = v.port;
    locked.add(key);
  }

  if (merged.DataDir !== undefined) {
    const v = validateDataDir(merged.DataDir);
    if (!v.ok) {
      throw new Error(`Invalid policy DataDir ("${merged.DataDir}") from ${sourceOf.DataDir}: ${v.error}`);
    }
    policy.dataDir = v.path;
    locked.add('dataDir');
  }

  if (merged.Team !== undefined) {
    const v = validateTeamId(String(merged.Team));
    if (!v.ok) {
      throw new Error(`Invalid policy Team ("${merged.Team}") from ${sourceOf.Team}: ${v.error}`);
    }
    policy.team = v.id;
    locked.add('team');
  }

  cached = { policy, locked };
  return cached;
}

/** Convenience: is this one key locked by policy? */
export function isPolicyLocked(key) {
  return readPolicy().locked.has(key);
}

/** Drop the memoized policy so the next `readPolicy()` call re-reads the
 *  registry/file. Test-only — a real process never needs this, since
 *  policy is only ever consulted again after a restart. */
export function _resetPolicyCacheForTests() {
  cached = null;
}
