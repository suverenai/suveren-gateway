/**
 * Managed-settings policy — IT-controlled overrides that an employee cannot
 * change locally (W3 of the Windows installer track; see
 * suveren-as/docs/work-plan.md, "Added 2026-10-02 — Windows installer").
 *
 * Sources, highest precedence first:
 *   1. Windows registry `HKLM\SOFTWARE\Policies\Suveren\Gateway`, then
 *      `HKCU\SOFTWARE\Policies\Suveren\Gateway` (HKLM wins over HKCU).
 *      Read via `reg query` (child_process) — no native modules; where
 *      IT disabled registry tools, via Windows PowerShell instead (see
 *      readRegistryKey). Skipped entirely on non-Windows.
 *   2. A JSON file: `%ProgramData%\Suveren\gateway-policy.json` (Windows),
 *      `/Library/Application Support/Suveren/gateway-policy.json` (macOS),
 *      `/etc/suveren/gateway-policy.json` (Linux).
 *   Test-only environment switches can redirect both, but only on a machine
 *   with no IT policy — see "Where IT's policy lives" below.
 *
 * A key present in EITHER source is LOCKED: every resolver in this codebase
 * (as-config.ts's resolveAsUrl/resolveCaFile/resolvePinTls,
 * simulation-mode.ts's isSimulationMode) must return the policy value
 * regardless of env var, saved config.json, or CLI flag. Overall
 * precedence: policy > env > saved config > defaults.
 *
 * `Proxy` is the one key that OVERRIDES an environment variable rather than
 * merely out-ranking a saved value: on a Windows company laptop the proxy is
 * set in system settings, not `HTTP_PROXY`/`HTTPS_PROXY` — see
 * bundle/server.js, which sets both env vars from the policy value
 * unconditionally when `Proxy` is locked (every other locked key has no env
 * tier to override in the first place; the apps themselves never read this
 * key directly — they only ever see `HTTP_PROXY`/`HTTPS_PROXY` via
 * proxy-env.ts, already resolved by the time they start — `proxy`/`noProxy`
 * exist on `GatewayPolicy` here purely so `/health`'s `policyLocked` can
 * report them). `NoProxy` is read the same way but has no saved-config/CLI
 * counterpart at all — NO_PROXY stays env-only except for this one override.
 *
 * Registry value names = JSON file keys (PascalCase, matching what an IT
 * admin would see in either place): AsUrl, CaFile, PinTls, Proxy, NoProxy,
 * Simulation, InstallMethod, Team, ConnectorsDir, ConnectorFingerprints.
 *
 * `Team` (work-plan "Added 2026-10-11 — an account is Personal OR in one
 * team", WS4) binds a managed gateway to one team id (not name — names are
 * not unique across accounts): sign-in is refused unless the signing-in
 * account's ACTIVE workspace is that team, and the gateway locks itself
 * (same mechanism as a session ending) if the account later leaves it. See
 * routes/auth.ts and lib/managed-team.ts.
 *
 * Mirrored (same logic, duplicated — no shared runtime package between the
 * CLI and the two apps, see as-config.ts's doc comment for the established
 * pattern) in `bundle/lib/policy.mjs` and
 * `apps/control-plane/src/lib/policy.ts`. Keep all three in step.
 */

import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, isAbsolute, resolve } from 'node:path';

import { spawnSync } from 'node:child_process';

export type PolicyKey = 'asUrl' | 'caFile' | 'pinTls' | 'proxy' | 'noProxy' | 'simulation' | 'installMethod' | 'team' | 'appOrigin' | 'connectorsDir' | 'connectorFingerprints';

export interface GatewayPolicy {
  asUrl?: string;
  caFile?: string;
  pinTls?: boolean;
  proxy?: string;
  noProxy?: string;
  simulation?: boolean;
  installMethod?: 'managed';
  /** The team id this gateway is locked to (WS4) — an id, never a name. */
  team?: string;
  /** Where people open the phone app for this company's Authority Server (a bare origin). */
  appOrigin?: string;
  /** The folder IT put company connectors in (absolute path, as IT wrote it). Policy only. */
  connectorsDir?: string;
  /** What IT recorded as the fingerprint of each company connector's program (G1). Machine-wide policy only. */
  connectorFingerprints?: ConnectorFingerprintsPolicy;
}

export interface ResolvedPolicy {
  policy: GatewayPolicy;
  /** Keys present in policy — these are LOCKED: the employee cannot
   *  override them locally. */
  locked: Set<PolicyKey>;
  /** Why the system policy file on this computer is not protected like IT's own (Windows), or absent. For verify-install. */
  policyFileUntrusted?: string;
  /** Of ConnectorsDir and ConnectorFingerprints, the ones the untrusted file held and the gateway therefore did not use. Set only then. */
  policyFileIgnoredKeys?: string[];
  /** The path of that file (set together with policyFileIgnoredKeys). */
  policyFileUntrustedPath?: string;
}

const POLICY_KEYS = ['AsUrl', 'CaFile', 'PinTls', 'Proxy', 'NoProxy', 'Simulation', 'InstallMethod', 'Team', 'AppOrigin', 'ConnectorsDir', 'ConnectorFingerprints'] as const;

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
export function registryKeyPath(hive: 'HKLM' | 'HKCU'): string {
  const baseKey = process.env.SUVEREN_POLICY_REGISTRY_KEY || DEFAULT_REGISTRY_BASE_KEY;
  return `${hive}\\${baseKey}`;
}
type RawPolicyKey = (typeof POLICY_KEYS)[number];
type RawPolicy = Partial<Record<RawPolicyKey, string | number | boolean>>;

/**
 * Validate + normalize a candidate Authority Server URL — the SAME rule
 * `config set as-url` enforces (see as-config.ts's validateAsUrl),
 * duplicated rather than imported so this module has no dependency on
 * as-config.ts.
 */
function validateAsUrl(candidate: string): { ok: boolean; url?: string; error?: string } {
  const trimmed = candidate.trim();
  if (!trimmed) return { ok: false, error: 'The Authority Server URL is empty.' };
  let parsed: URL;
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

/** Same rule as as-config.ts's validateCaFile: must exist on disk. */
function validateCaFile(candidate: string): { ok: boolean; path?: string; error?: string } {
  const trimmed = candidate.trim();
  if (!trimmed) return { ok: false, error: 'The CA file path is empty.' };
  if (!existsSync(trimmed)) return { ok: false, error: `No file at "${trimmed}".` };
  return { ok: true, path: trimmed };
}

/** The phone app's address: a bare origin, https (http only on localhost). A trailing slash is dropped; a path, query or
 *  login is refused. Same rule as config.mjs's validateAppOrigin. */
function validateAppOrigin(candidate: string): { ok: boolean; origin?: string; error?: string } {
  const trimmed = candidate.trim();
  let u: URL;
  try { u = new URL(trimmed); } catch { return { ok: false, error: `"${trimmed}" is not a web address.` }; }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return { ok: false, error: 'It must start with https:// (http:// only for localhost).' };
  if (u.origin !== trimmed.replace(/\/$/, '')) return { ok: false, error: 'It must be the address only, like https://app.example.com: no path, query or login.' };
  return { ok: true, origin: u.origin };
}

/** WS4: a team id — just a non-empty string, same tolerance as NoProxy's
 *  grammar-free validation. Not a specific id SHAPE (e.g. `grp_…`) on
 *  purpose — the gateway has no business hard-coding the Authority Server's
 *  internal id format, only requiring that IT actually set something. */
function validateTeamId(candidate: string): { ok: boolean; id?: string; error?: string } {
  const trimmed = candidate.trim();
  if (!trimmed) return { ok: false, error: 'The team id is empty.' };
  return { ok: true, id: trimmed };
}

/** ConnectorsDir: a full path. It need not exist: a missing folder is shown as a refusal, it does not stop the gateway. */
function validateConnectorsDir(candidate: string): { ok: boolean; path?: string; error?: string } {
  const trimmed = candidate.trim();
  if (!trimmed) return { ok: false, error: 'The connectors folder path is empty.' };
  if (!isAbsolute(trimmed)) return { ok: false, error: `"${trimmed}" is not a full path.` };
  return { ok: true, path: resolve(trimmed) };
}

/** The recorded fingerprints, or why the value cannot be used. A bad value never stops the gateway (every other key's bad
 *  value does): it refuses every company connector instead, and says why. */
export type ConnectorFingerprintsPolicy =
  | { ok: true; byId: Map<string, string> }
  | { ok: false; error: string };

/** One fingerprint as the program-fingerprint algorithm writes it: `v1:sha256:` and 64 lowercase hex digits. */
const FINGERPRINT_RE = /^v1:sha256:[0-9a-f]{64}$/;
const CONNECTOR_ID_RE = /^[a-z][a-z0-9-]{1,39}$/;

/**
 * ConnectorFingerprints: one text, `<id>=v1:sha256:<hex>; <id>=v1:sha256:<hex>`. Entries are separated by `;`, spaces around
 * an entry are ignored. Nothing else is tolerated: an empty entry, a repeated id, an upper-case digit, a version other than
 * v1 and a value that is not text are all "malformed", and the caller refuses every company connector. Never throws.
 */
export function parseConnectorFingerprints(value: unknown): ConnectorFingerprintsPolicy {
  if (typeof value !== 'string') return { ok: false, error: 'the value must be text: <id>=v1:sha256:<64 hex digits>; <id>=...' };
  if (value.trim() === '') return { ok: false, error: 'the value is empty' };
  const byId = new Map<string, string>();
  for (const part of value.split(';')) {
    const entry = part.trim();
    if (entry === '') return { ok: false, error: 'it has an empty entry (a doubled or trailing ";")' };
    const eq = entry.indexOf('=');
    if (eq < 0) return { ok: false, error: `"${entry.slice(0, 60)}" is not <id>=<fingerprint>` };
    const id = entry.slice(0, eq);
    const fingerprint = entry.slice(eq + 1);
    if (!CONNECTOR_ID_RE.test(id)) return { ok: false, error: `"${id.slice(0, 60)}" is not a connector id (2 to 40 lowercase letters, digits or dashes, starting with a letter)` };
    if (!FINGERPRINT_RE.test(fingerprint)) {
      return { ok: false, error: /^v[0-9]+:/.test(fingerprint) && !fingerprint.startsWith('v1:')
        ? `the fingerprint of "${id}" has a version this gateway does not read`
        : `the fingerprint of "${id}" is not v1:sha256: followed by 64 lowercase hex digits` };
    }
    if (byId.has(id)) return { ok: false, error: `"${id}" is listed twice` };
    byId.set(id, fingerprint);
  }
  return { ok: true, byId };
}

/** Same rule as proxy-env.ts's companion in config.mjs's validateProxyUrl:
 *  http:// or https:// only. */
function validateProxyUrl(candidate: string): { ok: boolean; url?: string; error?: string } {
  const trimmed = candidate.trim();
  if (!trimmed) return { ok: false, error: 'The proxy URL is empty.' };
  let parsed: URL;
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

/** Accepts a JSON boolean, or the DWORD-style 0/1 (as a number OR a string,
 *  since the registry parser below hands back numbers but a hand-edited
 *  JSON file might use either). Returns undefined — not a default — for
 *  anything else, so the caller can tell "not a boolean" from "false". */
function coerceBoolean(value: unknown): boolean | undefined {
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
export function parseRegQueryOutput(stdout: string): RawPolicy {
  const out: RawPolicy = {};
  const lineRe = /^ {4}(\S+)\s+(REG_SZ|REG_EXPAND_SZ|REG_DWORD|REG_QWORD|REG_BINARY|REG_MULTI_SZ)\s+(.*)$/;
  for (const line of stdout.split(/\r?\n/)) {
    const m = lineRe.exec(line);
    if (!m) continue;
    const [, name, type, rawValue] = m;
    if (!(POLICY_KEYS as readonly string[]).includes(name)) continue;
    const key = name as RawPolicyKey;
    if (type === 'REG_DWORD' || type === 'REG_QWORD') {
      out[key] = parseInt(rawValue, 16);
    } else {
      out[key] = rawValue;
    }
  }
  return out;
}

interface SourcedRaw {
  values: RawPolicy;
  source: string;
  userScope?: boolean;
  untrustedReason?: string;
  untrustedPath?: string;
}

/** Keys that name or vouch for a program the gateway runs: only machine-wide policy (HKLM, the system file) may set them.
 *  HKCU is the signed-in person's own hive, so a value there is ignored. */
const MACHINE_WIDE_ONLY = ['ConnectorsDir', 'ConnectorFingerprints'] as const;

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

interface SourceRead {
  values: RawPolicy;
  source: string;
  /** The key or file exists at all — even empty, it is IT's. */
  present: boolean;
  /** Windows policy file that is not protected like IT's own: ConnectorsDir and ConnectorFingerprints are not taken from it. */
  untrustedReason?: string;
  /** The path of that file (set with untrustedReason). */
  untrustedPath?: string;
  /** The person's own registry hive (HKCU): they can write it, so the keys in MACHINE_WIDE_ONLY are not read from it. */
  userScope?: boolean;
}

let systemLocationsForTests: { file?: string; registryBaseKey?: string; systemRoot?: string } | null = null;

/** Test-only, in-process: move where the gateway looks for IT's own policy,
 *  so a unit test can put a "real" IT policy somewhere writable. Not an
 *  environment variable on purpose — nothing outside this process can call it. */
export function _setSystemPolicyLocationsForTests(locations: { file?: string; registryBaseKey?: string; systemRoot?: string } | null): void {
  systemLocationsForTests = locations;
  cached = null;
}

/** The Windows folder as the kernel knows it, e.g. `C:\Windows`. Not from
 *  `SystemRoot`, `windir`, `SystemDrive` or `ProgramData`: anyone can set
 *  those for the processes they start. Not from a guess like "C: if
 *  `C:\Windows` exists" either: on a PC with Windows on another drive, a
 *  user who can write to C: could put a `C:\Windows\System32\reg.exe` there.
 *  `\\?\GLOBALROOT\SystemRoot` is the kernel's own link to the Windows
 *  folder, set at boot; no user can move it. Resolving it finds the real
 *  folder. If that fails, the gateway stops (fail closed). */
let systemRootCache: string | null = null;
export function windowsSystemRoot(): string {
  if (systemLocationsForTests?.systemRoot) return systemLocationsForTests.systemRoot;
  if (systemRootCache) return systemRootCache;
  let resolved: string;
  try {
    resolved = realpathSync.native('\\\\?\\GLOBALROOT\\SystemRoot');
  } catch (err) {
    throw new Error(`Could not find the Windows folder (${err instanceof Error ? err.message : String(err)}), so IT's settings cannot be checked. The gateway stops here rather than run without them.`);
  }
  const root = resolved.replace(/^\\\\\?\\/, '');
  if (!/^[A-Za-z]:\\[^\\]/.test(root)) {
    throw new Error(`Could not find the Windows folder (it resolved to "${resolved}"), so IT's settings cannot be checked. The gateway stops here rather than run without them.`);
  }
  systemRootCache = root;
  return root;
}

/** The Windows system drive, e.g. `C:` — the drive of `windowsSystemRoot()`. */
export function windowsSystemDrive(): string {
  return windowsSystemRoot().slice(0, 2);
}

/** `reg.exe` by its full path in the real Windows folder — never looked up
 *  through PATH or the current folder, where anyone could put a program of
 *  that name. */
export function windowsRegExe(): string {
  return `${windowsSystemRoot()}\\System32\\reg.exe`;
}

/** Where IT puts the policy file. Never redirected by an environment variable. */
export function systemPolicyFilePath(): string {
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
export function policyFilePath(): string {
  if (process.env.SUVEREN_POLICY_FILE) return process.env.SUVEREN_POLICY_FILE;
  return systemPolicyFilePath();
}

/** A registry key as read: does it exist, and its values (of the names this module knows). */
export type RegistryRead = { present: boolean; values: RawPolicy };
type RegRead = { ok: true; read: RegistryRead } | { ok: false; why: string };

/** One registry key read with `reg.exe`. `ok: false` when `reg.exe` gives no
 *  sure answer — it is missing, refused ("registry editing has been disabled
 *  by your administrator", access denied) or failed in another way. */
function readRegistryKeyWithReg(path: string): RegRead {
  const reg = windowsRegExe();
  const query = (key: string) => spawnSync(reg, ['query', key], { encoding: 'utf8', windowsHide: true });
  const failed = (result: ReturnType<typeof query>): RegRead => {
    const why = result.error ? result.error.message : `exit ${result.status ?? result.signal}${result.stderr ? `: ${String(result.stderr).trim()}` : ''}`;
    return { ok: false, why: `with ${reg}: ${why}` };
  };
  const result = query(path);
  if (result.status === 0) return { ok: true, read: { values: parseRegQueryOutput(result.stdout || ''), present: true } };
  if (result.status !== 1) return failed(result);
  // `reg` exits 1 for "not found" AND for "access denied" or "registry
  // editing disabled by your administrator". Counting the latter as "no
  // policy" would switch IT's lock off exactly on locked-down laptops, so
  // "not found" is confirmed by reading upward: the nearest readable parent
  // must list no child on the way down (`SOFTWARE` always exists).
  const parts = path.split('\\');
  for (let depth = parts.length - 1; depth >= 2; depth -= 1) {
    const parent = query(parts.slice(0, depth).join('\\'));
    if (parent.status === 1) continue;
    if (parent.status !== 0) return failed(parent);
    const child = `\\${parts.slice(1, depth + 1).join('\\')}`.toLowerCase();
    const listed = String(parent.stdout || '').split(/\r?\n/).some((line) => line.trim().toLowerCase().endsWith(child));
    if (listed) return failed(result);
    return { ok: true, read: { values: {}, present: false } };
  }
  return failed(result);
}

const HIVE_NAMES: Record<string, string> = { HKLM: 'HKEY_LOCAL_MACHINE', HKCU: 'HKEY_CURRENT_USER' };

/** The PowerShell script that reads one key. Only single quotes (no quoting
 *  trouble on the command line); the key comes in through an environment
 *  variable, never as code. Works in Constrained Language mode: cmdlets,
 *  string and int only. The cmdlet module is loaded by its full path inside
 *  PowerShell's own folder ($PSHOME), so a module of the same name in the
 *  user's own Modules folder cannot stand in for it. Answers with marker
 *  lines; text values are sent as UTF-16 code units in hex, so no console
 *  code page can garble them. */
function powerShellReadScript(): string {
  const names = POLICY_KEYS.map((k) => `'${k}'`).join(',');
  const mm = 'Microsoft.PowerShell.Management';
  // One line, statements separated by `;` (a line break inside a command-line argument is asking for trouble).
  return (
    `$ErrorActionPreference='Stop'; try { ` +
    `Import-Module -Name ($PSHOME + '\\Modules\\${mm}\\${mm}.psd1'); ` +
    `$k = 'Registry::' + $env:SUVEREN_POLICY_READ_KEY; ` +
    // "Not found" is confirmed the way the reg.exe path confirms it: the nearest parent that exists is listed,
    // and it must not list the next key on the way down (the registry can answer "no key" for other reasons).
    `try { $null = ${mm}\\Get-Item -LiteralPath $k } catch { if ($_.FullyQualifiedErrorId -notlike 'PathNotFound*') { throw }; ` +
    `$parts = $env:SUVEREN_POLICY_READ_KEY -split '\\\\'; ` +
    `for ($d = $parts.Count - 1; $d -ge 2; $d--) { ` +
    `$parent = 'Registry::' + ($parts[0..($d - 1)] -join '\\'); ` +
    `try { $names = @(${mm}\\Get-ChildItem -LiteralPath $parent -Name) } catch { if ($_.FullyQualifiedErrorId -like 'PathNotFound*') { continue }; throw }; ` +
    `if ($names -contains $parts[$d]) { 'SUVEREN-ERROR listed-but-unreadable'; exit 3 }; 'SUVEREN-ABSENT'; exit 0 }; ` +
    `'SUVEREN-ERROR no-readable-parent'; exit 3 }; ` +
    `$p = ${mm}\\Get-ItemProperty -LiteralPath $k; ` +
    `'SUVEREN-PRESENT'; ` +
    `foreach ($n in @(${names})) { ` +
    `if ($null -eq $p) { break }; $v = $p.$n; if ($null -eq $v) { continue }; ` +
    `if ($v -is [int] -or $v -is [long]) { 'D ' + $n + ' ' + [string]$v } ` +
    `else { $h = ''; foreach ($c in ([string]$v).ToCharArray()) { $h += '{0:x4}' -f [int]$c }; 'S ' + $n + ' ' + $h } }; ` +
    `'SUVEREN-END' } catch { 'SUVEREN-ERROR ' + $_.FullyQualifiedErrorId; exit 3 }`
  );
}

/** Read what `powerShellReadScript` printed. Anything unexpected throws. */
export function parsePowerShellRegistryOutput(stdout: string): { present: boolean; values: RawPolicy } {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 1 && lines[0] === 'SUVEREN-ABSENT') return { present: false, values: {} };
  if (lines[0] !== 'SUVEREN-PRESENT' || lines[lines.length - 1] !== 'SUVEREN-END') {
    throw new Error(`unexpected answer: ${JSON.stringify(stdout.slice(0, 300))}`);
  }
  const values: RawPolicy = {};
  for (const line of lines.slice(1, -1)) {
    const m = /^([DS]) (\S+) ?(.*)$/.exec(line);
    if (!m || !(POLICY_KEYS as readonly string[]).includes(m[2])) throw new Error(`unexpected line: ${JSON.stringify(line)}`);
    const [, kind, name, raw] = m;
    if (kind === 'D') {
      if (!/^-?\d+$/.test(raw)) throw new Error(`unexpected number: ${JSON.stringify(line)}`);
      values[name as RawPolicyKey] = Number(raw);
    } else {
      if (!/^(?:[0-9a-f]{4})*$/.test(raw)) throw new Error(`unexpected text: ${JSON.stringify(line)}`);
      values[name as RawPolicyKey] = (raw.match(/.{4}/g) ?? []).map((h) => String.fromCharCode(parseInt(h, 16))).join('');
    }
  }
  return { present: true, values };
}

/** The PowerShell child's whole environment, every value fixed or derived
 *  from the kernel's Windows folder. Nothing comes from whoever started the
 *  gateway: PSModulePath names a folder that does not exist, so no module of anyone's is ever found (every script here imports
 *  the modules it needs by their full path under $PSHOME). It must NOT name Windows PowerShell's own module folders: with
 *  them PowerShell 5.1 scans every module there to build its analysis cache, which took 13 to 40 seconds for each start
 *  on a GitHub Windows runner (measured 2026-12-18), against 0.25 seconds with a path that holds no modules. The variables Node
 *  on Windows would otherwise copy from the gateway's own environment when
 *  they are missing (PATH, TEMP, USERPROFILE, HOMEDRIVE, HOMEPATH, USERNAME,
 *  USERDOMAIN, LOGONSERVER, SYSTEMDRIVE) are set here instead. So a
 *  %VARIABLE% in a REG_EXPAND_SZ value, which PowerShell expands, can only
 *  become one of these fixed values. (Refusing REG_EXPAND_SZ instead would
 *  need the value's type, which PowerShell in Constrained Language mode
 *  cannot report without .NET method calls.) */
export function powerShellEnv(root: string, key: string): Record<string, string> {
  const drive = root.slice(0, 2);
  return {
    SystemRoot: root,
    windir: root,
    PSModulePath: `${root}\\System32\\WindowsPowerShell\\v1.0\\SuverenNoModules`,
    SystemDrive: drive,
    PATH: `${root}\\System32;${root};${root}\\System32\\WindowsPowerShell\\v1.0`,
    TEMP: `${root}\\Temp`,
    TMP: `${root}\\Temp`,
    USERPROFILE: `${drive}\\Users\\Default`,
    HOMEDRIVE: drive,
    HOMEPATH: '\\Users\\Default',
    USERNAME: 'Default',
    USERDOMAIN: 'WORKGROUP',
    LOGONSERVER: '\\\\localhost',
    SUVEREN_POLICY_READ_KEY: key,
  };
}

/** One registry key read with Windows PowerShell, by its full path in the
 *  real Windows folder. Used when `reg.exe` gives no sure answer: where IT
 *  disables registry tools (policy DisableRegistryTools), `reg.exe` refuses
 *  every read, but PowerShell's registry access is not covered by that
 *  policy. Only "the key does not exist" (PathNotFound) counts as no policy;
 *  every other outcome — PowerShell blocked (AppLocker, WDAC), access denied,
 *  an answer this code does not recognise — throws. "Not found" is
 *  confirmed by listing the nearest parent, as on the reg.exe path. The
 *  child's environment is fixed (see powerShellEnv). */
export function readRegistryKeyWithPowerShell(path: string): { present: boolean; values: RawPolicy } {
  const [hive, ...rest] = path.split('\\');
  const hiveName = HIVE_NAMES[hive.toUpperCase()];
  if (!hiveName) throw new Error(`unknown registry hive ${hive}`);
  const root = windowsSystemRoot();
  const exe = `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  const result = spawnSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', powerShellReadScript()], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
    env: powerShellEnv(root, [hiveName, ...rest].join('\\')),
  });
  if (result.error) throw new Error(`with ${exe}: ${result.error.message}`);
  if (result.status !== 0) {
    const said = `${String(result.stdout || '').trim()} ${String(result.stderr || '').trim()}`.trim();
    throw new Error(`with ${exe}: exit ${result.status ?? result.signal}${said ? `: ${said.slice(0, 300)}` : ''}`);
  }
  try {
    return parsePowerShellRegistryOutput(String(result.stdout || ''));
  } catch (err) {
    throw new Error(`with ${exe}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** One registry key read for sure: with `reg.exe`, and where `reg.exe` gives
 *  no sure answer, with PowerShell. Only a confirmed "the key does not exist"
 *  is `present: false`. When neither tool can read the key, THROWS with both
 *  reasons. Windows only. Also used for the person's saved settings
 *  (bundle/lib/install-settings.mjs). */
export function readRegistryKeySure(path: string): RegistryRead {
  const viaReg = readRegistryKeyWithReg(path);
  if (viaReg.ok) return viaReg.read;
  try {
    return readRegistryKeyWithPowerShell(path);
  } catch (err) {
    throw new Error(`${viaReg.why}; ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** One registry key (`HIVE\base\key`) of IT's policy. Not Windows = not
 *  present. Unreadable THROWS: counting an unreadable key as "no policy"
 *  would switch IT's lock off. */
function readRegistryKey(path: string): SourceRead {
  const source = `the registry policy (${path})`;
  if (process.platform !== 'win32') return { values: {}, source, present: false };
  try {
    const read = readRegistryKeySure(path);
    return { values: read.values, source, present: read.present };
  } catch (err) {
    throw new Error(
      `Could not read ${source} (${err instanceof Error ? err.message : String(err)}), so IT's settings cannot be checked. The gateway stops here rather than run without them.`,
    );
  }
}

/** One line, cut once at a word boundary ("…" added when cut), for a system's own error text that is placed in a reason. */
function shortText(text: string, max = 100): string {
  const one = text.replace(/\s+/g, ' ').trim();
  if (one.length <= max) return one;
  const cut = one.slice(0, max);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 1))}…`;
}

/** Owners that are IT's on Windows: Administrators, SYSTEM, TrustedInstaller (SDDL alias or SID). Same list as company-connectors.ts. */
const POLICY_FILE_OWNERS = new Set([
  'BA', 'SY', 'S-1-5-32-544', 'S-1-5-18',
  'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464',
]);

/** Whether the owner in an SDDL string (`O:BAG:SYD:...`) is one of IT's. */
export function policyFileOwnerIsTrusted(sddl: string): boolean {
  const owner = /^O:(.*?)(?=G:|D:|S:|$)/.exec(sddl.trim())?.[1]?.trim();
  return owner !== undefined && owner !== '' && POLICY_FILE_OWNERS.has(owner.toUpperCase());
}

/** The access bits that change a file or folder: write or append data (add a file or a subfolder), write extended attributes,
 *  delete a child, write attributes, delete, change the rights, take ownership; and the generic or maximum rights that include
 *  them. */
const WRITE_BITS = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x02000000 | 0x10000000 | 0x40000000;
/** SDDL access-right letters as their bits (a letter stands for the same bit on a file, whatever the letter's own name says). */
const SDDL_RIGHTS: Record<string, number> = {
  GA: 0x10000000, GR: 0x80000000, GW: 0x40000000, GX: 0x20000000, RC: 0x20000, SD: 0x10000, WD: 0x40000, WO: 0x80000,
  CC: 0x1, DC: 0x2, LC: 0x4, SW: 0x8, RP: 0x10, WP: 0x20, DT: 0x40, LO: 0x80, CR: 0x100,
  FA: 0x1f01ff, FR: 0x120089, FW: 0x120116, FX: 0x1200a0, KA: 0xf003f, KR: 0x20019, KW: 0x20006, KX: 0x20019,
};

function sddlRightsMask(rights: string): number {
  if (/^0x[0-9a-f]+$/i.test(rights)) return Number.parseInt(rights.slice(2), 16);
  if (rights === '' || rights.length % 2 !== 0) return 0xffffffff;
  let mask = 0;
  for (let k = 0; k < rights.length; k += 2) {
    const bit = SDDL_RIGHTS[rights.slice(k, k + 2).toUpperCase()];
    if (bit === undefined) return 0xffffffff;
    mask |= bit;
  }
  return mask;
}

/**
 * Whether the access list in an SDDL string (`O:BAG:SYD:PAI(A;;FA;;;SY)(A;;0x1200a9;;;BU)`) lets anyone but Administrators,
 * SYSTEM, TrustedInstaller or this computer's built-in Administrator account (LA, always an administrator) change the file or folder: an allow entry with a write bit (WRITE_BITS) for any other account or
 * group, Users and Everyone included. It reads the list instead of trying to write, so it gives the same answer whoever asks;
 * `check-manifest --as-it` uses it, because an administrator can write the file. Deny entries are not counted (the answer can
 * only be stricter than the system's) and entries only for objects created inside (IO) do not apply here. A list it cannot
 * read (none at all, a NULL list, a conditional entry, an unknown right) counts as "can change": it fails closed.
 */
export function sddlLetsOthersWrite(sddl: string): boolean {
  const m = /^O:(?:S-1-[0-9-]+|[A-Z]{2})(?:G:(?:S-1-[0-9-]+|[A-Z]{2}))?D:((?:P|AI|AR)*)((?:\([^()]*\))*)(?:S:.*)?$/i.exec(sddl.trim());
  if (!m) return true;
  for (const ace of m[2].slice(1, -1).split(')(').filter(Boolean)) {
    const [type, flags, rights, , , sid, ...rest] = ace.split(';');
    if (sid === undefined || rest.length > 0) return true;
    if (/^(D|OD)$/i.test(type)) continue;
    if ((flags.match(/../g) ?? []).some((f) => f.toUpperCase() === 'IO')) continue;
    // LA as a writer only, never as an owner (policyFileOwnerIsTrusted): a file the built-in Administrator owns is still refused.
    // Only the alias: Get-Acl prints LA for this computer's own account; a written-out SID ending in -500 is another computer's
    // or the domain's, whose rights here come through a group IT can change.
    if (POLICY_FILE_OWNERS.has(sid.toUpperCase()) || sid.toUpperCase() === 'LA') continue;
    if (sddlRightsMask(rights) & WRITE_BITS) return true;
  }
  return false;
}

let judgeByAccessList = false;
/**
 * `check-manifest --as-it` and `--fingerprints` only (the command and the CLI wrapper running it), never the gateway: judge the Windows policy file by its access list (sddlLetsOthersWrite)
 * instead of by real write attempts. IT runs that command as an administrator, who can write the file, so the attempts would
 * refuse every policy file. The owner checks, the link check and the read-check-read stay the same. macOS and Linux are not
 * affected: root is judged by owner and mode there already.
 */
export function judgePolicyFileByAccessList(on: boolean): void { if (judgeByAccessList !== on) { judgeByAccessList = on; cached = null; } }

/**
 * Windows only. Why the policy file under ProgramData cannot count as IT's, or null when it can. A standard user can create
 * files in ProgramData, so the file counts only if it AND its folder are owned by Administrators, SYSTEM or TrustedInstaller
 * (the owner read from the security descriptor by PowerShell, as company-connectors.ts does), and this user cannot change
 * either: real attempts to open the file for writing and to create a file in its folder (with judgePolicyFileByAccessList on,
 * the access lists of both instead, see sddlLetsOthersWrite). Throws when the owner cannot be read
 * (the caller then treats the file as unprotected). Not verified on a managed Windows laptop.
 */
function windowsPolicyFileUntrustedReason(path: string): string | null {
  const dir = dirname(path);
  const root = windowsSystemRoot();
  const exe = `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  const script =
    "$ErrorActionPreference='Stop'; Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1'); " +
    "foreach ($x in ($env:SUVEREN_POLICY_PATHS -split '\\|')) { (Microsoft.PowerShell.Security\\Get-Acl -LiteralPath $x).Sddl }";
  const r = spawnSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000,
    env: { ...powerShellEnv(root, ''), SUVEREN_POLICY_PATHS: `${path}|${dir}` },
  });
  const lines = String(r.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (r.error || r.status !== 0 || lines.length !== 2) {
    throw new Error(`Windows PowerShell could not read the owner (${shortText(r.error ? r.error.message : `exit ${r.status ?? r.signal}: ${String(r.stderr || '')}`)})`);
  }
  if (!policyFileOwnerIsTrusted(lines[0])) return 'the file is not owned by Administrators or SYSTEM, so a person using this computer could have made it';
  if (!policyFileOwnerIsTrusted(lines[1])) return `its folder ${dir} is not owned by Administrators or SYSTEM`;
  if (judgeByAccessList) {
    if (sddlLetsOthersWrite(lines[0]) || sddlLetsOthersWrite(lines[1])) return 'a user who is not an administrator can change the file or its folder';
    return null;
  }
  if (canOpenForWriteSync(path)) return 'the user running the gateway can change the file';
  if (canCreateInSync(dir, '\\')) return `the user running the gateway can create files in ${dir}`;
  return null;
}

/**
 * Whether a failed write attempt shows that the system refused this user (true: counts as "cannot write"). Only EACCES, EPERM
 * and EROFS do. Any other error (the probe name is taken, the disk or quota is full, no file handles left, an odd file
 * system) shows nothing about the rights, and a person can cause some of them on purpose, so the place is NOT counted as
 * protected: it fails closed. Such an error is said on stderr when `where` is given, so an unusual machine can be seen.
 */
export function writeAttemptRefused(err: unknown, where: string = ''): boolean {
  const code = String((err as { code?: unknown } | null)?.code ?? '');
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return true;
  if (where) process.stderr.write(`Suveren gateway: the write test on ${where} failed with ${code || 'an error without a code'}. Only a refusal (EACCES, EPERM, EROFS) shows that the gateway's user cannot write there, so ${where} counts as not protected.\n`);
  return false;
}

/** A mode's permission bits as IT types them (644, 755). */
function modeText(mode: number): string {
  return (mode & 0o777).toString(8).padStart(3, '0');
}

/** A real attempt to open `path` for writing, without changing it. True unless the system refused (see writeAttemptRefused). */
function canOpenForWriteSync(path: string): boolean {
  try { closeSync(openSync(path, 'r+')); return true; } catch (err) { return !writeAttemptRefused(err, path); }
}

/** A real attempt to create a file in `dir` (random name), removed again. True unless the system refused (see writeAttemptRefused). */
function canCreateInSync(dir: string, sep = '/'): boolean {
  const probe = `${dir}${sep}.suveren-write-probe-${randomBytes(6).toString('hex')}`;
  try { writeFileSync(probe, '', { flag: 'wx' }); } catch (err) { return !writeAttemptRefused(err, dir); }
  try { unlinkSync(probe); } catch { /* a stray empty file: the folder is refused anyway */ }
  return true;
}

/** Test-only knobs for the macOS/Linux check: who counts as root, who this process is, where the walk up stops. */
export type PosixPolicyCheckOptions = { trustedUid?: number; euid?: number; stopAt?: string };

/**
 * macOS and Linux. Why the policy file cannot count as IT's, or null when it can. `fileStat` is the stat of the handle the
 * content is read from. Its place (/etc/suveren, /Library/Application Support/Suveren) is root's, but IT may have left the
 * file or a folder on the way to a person's account. The file counts only if: root owns it and its folder; neither lets
 * group or others write (mode & 0o022); every folder above up to / is root's and not group- or other-writable (the same rule as
 * the connector folder check, written here because that one is async and this module has no dependency on it); and, for
 * a user who is not root, real attempts to open the file for writing and to create a file in its folder fail with a
 * refusal (EACCES, EPERM, EROFS; any other error means not protected). Run as root those attempts always work, so root
 * decides by owner, mode and folders alone and makes no write attempt.
 */
function posixPolicyFileUntrustedReason(path: string, fileStat: Stats, opts: PosixPolicyCheckOptions = {}): string | null {
  const trustedUid = opts.trustedUid ?? 0;
  const euid = opts.euid ?? (typeof process.geteuid === 'function' ? process.geteuid() : -1);
  const dir = dirname(path);
  if (!fileStat.isFile()) return 'it is not a plain file';
  if (fileStat.uid !== trustedUid) return 'the file is not owned by root, so a person using this computer could have made it';
  if (fileStat.mode & 0o022) return `group or others can write to the file (mode ${modeText(fileStat.mode)}; it must be 644)`;
  const realDir = realpathSync(dir);
  for (let p = realDir; ; p = dirname(p)) {
    const st = statSync(p);
    if (st.uid !== trustedUid) return p === realDir ? `its folder ${dir} is not owned by root` : `the folder ${p} above it is not owned by root`;
    if (st.mode & 0o022) return p === realDir ? `group or others can create files in its folder ${dir} (mode ${modeText(st.mode)}; it must be 755)` : `group or others can change the folder ${p} above it (mode ${modeText(st.mode)})`;
    if (dirname(p) === p || (opts.stopAt !== undefined && p === opts.stopAt)) break;
  }
  if (euid !== 0) {
    if (canOpenForWriteSync(path)) return 'the user running the gateway can change the file';
    if (canCreateInSync(dir)) return `the user running the gateway can create files in ${dir}`;
  }
  return null;
}
export const _posixPolicyFileUntrustedReasonForTests = posixPolicyFileUntrustedReason;

let policyFileTrustForTests: ((path: string) => string | null) | null = null;
/** Test-only: replace the owner/ACL check of the policy file (Windows, or with anyPlatform every system). */
let policyFileCheckAnyPlatform = false;
export function _setPolicyFileTrustForTests(check: ((path: string) => string | null) | null, opts: { anyPlatform?: boolean } = {}): void { policyFileTrustForTests = check; policyFileCheckAnyPlatform = !!(check && opts.anyPlatform); }

/**
 * Why the policy file or its folder is a link or junction, or null (every system). A person may create a junction named
 * `Suveren` in ProgramData that points at someone else's old administrator-owned file, and the owner check would then read the
 * target. Node reports a junction as a symbolic link. Not verified on a managed Windows laptop.
 */
export function policyFileLinkReason(path: string): string | null {
  for (const p of [dirname(path), path]) {
    try { if (lstatSync(p).isSymbolicLink()) return process.platform === 'win32' ? `${p} is a link or junction` : `${p} is a link`; } catch { /* missing: the caller reads the file and reports that */ }
  }
  return null;
}

/** Which file this path names right now: device, file number, size and modification time (null when it cannot be read). */
function fileIdentity(path: string): string | null {
  try { const st = statSync(path, { bigint: true }); return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`; } catch { return null; }
}

/**
 * IT's policy file at its system place. A file that is not owned and protected like IT's (on Windows by Administrators or
 * SYSTEM, on macOS and Linux by root) still gives the keys 0.56.0 honoured (a company whose IT did not restrict the file keeps
 * its AsUrl, Team and PinTls), with a warning; the two keys that name or vouch for a program (ConnectorsDir,
 * ConnectorFingerprints) are never taken from it (see mergeBySource). The fact is kept in `untrustedReason` and shown by
 * readPolicy().policyFileUntrusted. A test that points the system place at its own file is checked only when it asks to be
 * (`_setPolicyFileTrustForTests`), except on Windows.
 */
function readSystemPolicyFile(path: string): SourceRead {
  if (!(process.platform === 'win32' || policyFileCheckAnyPlatform || !systemLocationsForTests?.file)) return readPolicyFileAt(path);
  if (process.platform !== 'win32') return readCheckedPosixPolicyFile(path);
  // The owner check starts PowerShell, which costs a second or more on a warm computer and up to 40 seconds the first time on a cold
  // one (measured on a GitHub Windows runner, 2026-12-18). Only ConnectorsDir and ConnectorFingerprints depend on who owns the
  // file, so a file that sets neither is read as it is, with no check and no PowerShell.
  const first = readPolicyFileAt(path);
  // No file (read, not looked up first: a file that appears just after a look-up must not skip the check below).
  if (!first.present) return first;
  const identityBefore = fileIdentity(path);
  if (!Object.prototype.hasOwnProperty.call(first.values, 'ConnectorsDir') && !Object.prototype.hasOwnProperty.call(first.values, 'ConnectorFingerprints')) return first;
  // A check that cannot be made (PowerShell blocked, a timeout) is "not known to be protected", never a stop: 0.56.0 started here.
  let reason: string | null;
  try { reason = policyFileLinkReason(path) ?? (policyFileTrustForTests ?? windowsPolicyFileUntrustedReason)(path); }
  catch (err) { reason = `it could not be checked (${shortText(err instanceof Error ? err.message : String(err), 160)})`; }
  // What is used is read again after the check. It counts only if the settings are the same as in the first read AND the file is the
  // same file (device, file number, size, modification time) before and after. That catches a file replaced or rewritten during
  // the check, also one put back to the same content. It does not catch a replacement that restores all four values, and it does
  // not stop the swap itself: what protects is that the folder is closed to this user, which the check itself tested.
  const second = readPolicyFileAt(path);
  if (reason === null && (JSON.stringify(second.values) !== JSON.stringify(first.values) || fileIdentity(path) !== identityBefore)) reason = 'the file changed while it was being checked';
  return untrustedOrPlain(path, reason, () => second);
}

/** The warning and the result for a policy file that is not protected (reason set), or the plain read when it is (null). */
function untrustedOrPlain(path: string, reason: string | null, read: () => SourceRead): SourceRead {
  if (!reason) return read();
  // IT's commands (judgeByAccessList: check-manifest --as-it and --fingerprints) are run by an administrator: the fix is said for IT.
  const fix = process.platform === 'win32' && judgeByAccessList
    ? 'only administrators may be able to change the policy file and its folder.'
    : process.platform === 'win32'
    ? 'Administrators or SYSTEM must own the file and its folder, neither may be a link or junction, and the user running the gateway must not be able to change them.'
    : 'root must own the file and every folder above it, with no write access for group or others (file 644, folders 755), and neither the file nor its folder may be a link.';
  process.stderr.write(`Suveren gateway: WARNING: the policy file ${path} does not count as IT's: ${reason}. ConnectorsDir and ConnectorFingerprints in it are ignored, so company connectors named there are not loaded. The other settings in it are used as before. To fix: ${fix}\n`);
  return { ...read(), untrustedReason: reason, untrustedPath: path };
}

/**
 * macOS and Linux: the file is opened ONCE (not following a link where the system can refuse that), the owner and mode are read
 * from that handle, and the content is read from the same handle. So what is checked is what is read, and "no file" and
 * "checked" cannot disagree.
 */
function readCheckedPosixPolicyFile(path: string): SourceRead {
  const source = `the policy file (${path})`;
  const codeOf = (err: unknown) => (err as NodeJS.ErrnoException)?.code;
  const couldNotCheck = (err: unknown) => new Error(`Could not check ${source} (${err instanceof Error ? err.message : String(err)}), so IT's settings cannot be checked. The gateway stops here rather than run without them.`);
  let linkReason: string | null = null;
  let fd: number;
  try { fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)); }
  catch (err) {
    if (codeOf(err) === 'ENOENT') return { values: {}, source, present: false };
    if (codeOf(err) !== 'ELOOP' && codeOf(err) !== 'EMLINK') throw couldNotCheck(err);
    // A link in place of the file: it is read (as 0.56.0 did) but never counts as IT's.
    linkReason = `${path} is a link`;
    try { fd = openSync(path, 'r'); }
    catch (err2) { if (codeOf(err2) === 'ENOENT') return { values: {}, source, present: false }; throw couldNotCheck(err2); }
  }
  try {
    let reason: string | null;
    try { reason = linkReason ?? policyFileLinkReason(path) ?? (policyFileTrustForTests ? policyFileTrustForTests(path) : posixPolicyFileUntrustedReason(path, fstatSync(fd))); }
    catch (err) { reason = `it could not be checked (${shortText(err instanceof Error ? err.message : String(err), 160)})`; }
    let text: string;
    try { text = readFileSync(fd, 'utf8'); } catch (err) { throw new Error(`Could not parse policy file ${path}: ${err instanceof Error ? err.message : String(err)}`); }
    return untrustedOrPlain(path, reason, () => policyValuesFromText(text, path, source));
  } finally {
    closeSync(fd);
  }
}
export const _readSystemPolicyFileForTests = readSystemPolicyFile;

/** Throws (fail closed, audibly) when the file exists but is not valid JSON,
 *  or when it cannot be checked at all (say, a folder on the way that this
 *  account may not enter). Only "no such file" (ENOENT) is the normal "no
 *  policy set" case — `existsSync` would say "no file" on any error. */
function readPolicyFileAt(path: string): SourceRead {
  const source = `the policy file (${path})`;
  try {
    statSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { values: {}, source, present: false };
    throw new Error(`Could not check ${source} (${err instanceof Error ? err.message : String(err)}), so IT's settings cannot be checked. The gateway stops here rather than run without them.`);
  }
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (err) { throw new Error(`Could not parse policy file ${path}: ${err instanceof Error ? err.message : String(err)}`); }
  return policyValuesFromText(text, path, source);
}

/** The settings in a policy file's text. Throws when it is not valid JSON. */
function policyValuesFromText(text: string, path: string, source: string): SourceRead {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`Could not parse policy file ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const values: RawPolicy = {};
  for (const key of POLICY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      values[key] = data[key] as string | number | boolean;
    }
  }
  return { values, source, present: true };
}

/** IT's own policy, in precedence order: HKLM, HKCU, file. */
function readSystemSources(): SourceRead[] {
  const baseKey = systemLocationsForTests?.registryBaseKey ?? DEFAULT_REGISTRY_BASE_KEY;
  return [
    readRegistryKey(`HKLM\\${baseKey}`),
    { ...readRegistryKey(`HKCU\\${baseKey}`), userScope: true },
    readSystemPolicyFile(systemPolicyFilePath()),
  ];
}

function testSwitchesSet(): boolean {
  return Boolean(
    process.env.SUVEREN_POLICY_FILE || process.env.SUVEREN_POLICY_REGISTRY || process.env.SUVEREN_POLICY_REGISTRY_KEY,
  );
}

/** The sources as the test switches redirect them. Used only on a machine
 *  without IT policy (see readPolicy). */
function readSwitchedSources(): SourceRead[] {
  const registryOff = process.env.SUVEREN_POLICY_REGISTRY === 'off';
  const none = (hive: string): SourceRead => ({ values: {}, source: `the registry policy (${registryKeyPath(hive as 'HKLM' | 'HKCU')})`, present: false });
  return [
    registryOff ? none('HKLM') : readRegistryKey(registryKeyPath('HKLM')),
    { ...(registryOff ? none('HKCU') : readRegistryKey(registryKeyPath('HKCU'))), userScope: true },
    readPolicyFileAt(policyFilePath()),
  ];
}

// ─── Merge + validate ───────────────────────────────────────────────────

/** First entry (in precedence order) that defines each key wins. Returns
 *  the merged raw values plus, per key, which source they came from (for
 *  error messages). */
function mergeBySource(entries: SourcedRaw[]): { merged: RawPolicy; sourceOf: Partial<Record<RawPolicyKey, string>>; ignoredByUntrustedFile: string[] } {
  const merged: RawPolicy = {};
  const sourceOf: Partial<Record<RawPolicyKey, string>> = {};
  const droppedFromUntrusted: string[] = [];
  for (const key of POLICY_KEYS) {
    const machineOnly = (MACHINE_WIDE_ONLY as readonly string[]).includes(key);
    for (const entry of entries) {
      if (Object.prototype.hasOwnProperty.call(entry.values, key) && entry.values[key] !== undefined) {
        if (machineOnly && (entry.userScope || entry.untrustedReason)) {
          process.stderr.write(process.platform === 'win32'
            ? `Suveren gateway: ${key} in ${entry.source} is ignored. Only machine-wide policy may set it: the registry under HKLM, or the policy file when it counts as IT's.\n`
            : `Suveren gateway: ${key} in ${entry.source} is ignored. Only the system policy file may set it, and only when it counts as IT's.\n`);
          if (entry.untrustedReason && !droppedFromUntrusted.includes(key)) droppedFromUntrusted.push(key);
          continue;
        }
        merged[key] = entry.values[key];
        sourceOf[key] = entry.source;
        break;
      }
    }
  }
  // Only a key that no other source supplied counts as ignored (HKLM may have set it: then nothing was lost).
  const ignoredByUntrustedFile = droppedFromUntrusted.filter((key) => merged[key as RawPolicyKey] === undefined);
  return { merged, sourceOf, ignoredByUntrustedFile };
}

/** Test-only: the merge on its own, so a test can feed it an HKCU entry (no registry on this platform). */
export const _mergeBySourceForTests = mergeBySource;

let cached: ResolvedPolicy | null = null;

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
 * set` input (see as-config.ts's resolveAsUrl doc comment on failing closed
 * and audibly rather than silently falling back).
 */
function readPolicyUnredacted(): ResolvedPolicy {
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

  const { merged, sourceOf, ignoredByUntrustedFile } = mergeBySource(entries);
  // ConnectorsDir names a folder whose programs the gateway runs: only IT's own policy places may set it, never the test
  // switches (SUVEREN_POLICY_FILE and the like), which the person's environment can reach.
  if (!itPolicyPresent && testSwitchesSet()) { delete merged.ConnectorsDir; delete merged.ConnectorFingerprints; }

  const policy: GatewayPolicy = {};
  const locked = new Set<PolicyKey>();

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
        `Invalid policy PinTls ("${String(merged.PinTls)}") from ${sourceOf.PinTls}: must be a boolean or 0/1.`,
      );
    }
    policy.pinTls = b;
    locked.add('pinTls');
  }

  if (merged.Proxy !== undefined) {
    const v = validateProxyUrl(String(merged.Proxy));
    if (!v.ok) {
      throw new Error(`Invalid policy Proxy ("${String(merged.Proxy)}") from ${sourceOf.Proxy}: ${v.error}`);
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
      throw new Error(`Invalid policy NoProxy ("${String(merged.NoProxy)}") from ${sourceOf.NoProxy}: must not be empty.`);
    }
    policy.noProxy = raw;
    locked.add('noProxy');
  }

  if (merged.Simulation !== undefined) {
    const b = coerceBoolean(merged.Simulation);
    if (b === undefined) {
      throw new Error(
        `Invalid policy Simulation ("${String(merged.Simulation)}") from ${sourceOf.Simulation}: must be a boolean or 0/1.`,
      );
    }
    policy.simulation = b;
    locked.add('simulation');
  }

  if (merged.InstallMethod !== undefined) {
    const raw = String(merged.InstallMethod).trim().toLowerCase();
    if (raw !== 'managed') {
      throw new Error(
        `Invalid policy InstallMethod ("${String(merged.InstallMethod)}") from ${sourceOf.InstallMethod}: only "managed" is supported.`,
      );
    }
    policy.installMethod = 'managed';
    locked.add('installMethod');
  }

  if (merged.Team !== undefined) {
    const v = validateTeamId(String(merged.Team));
    if (!v.ok) {
      throw new Error(`Invalid policy Team ("${String(merged.Team)}") from ${sourceOf.Team}: ${v.error}`);
    }
    policy.team = v.id;
    locked.add('team');
  }

  if (merged.ConnectorsDir !== undefined) {
    const v = validateConnectorsDir(String(merged.ConnectorsDir));
    if (!v.ok) {
      throw new Error(`Invalid policy ConnectorsDir ("${String(merged.ConnectorsDir)}") from ${sourceOf.ConnectorsDir}: ${v.error}`);
    }
    policy.connectorsDir = v.path;
    locked.add('connectorsDir');
  }

  // Outside the checks above on purpose: a bad value is not thrown, it refuses every company connector (see
  // parseConnectorFingerprints), so the gateway still starts.
  if (merged.ConnectorFingerprints !== undefined) {
    policy.connectorFingerprints = parseConnectorFingerprints(merged.ConnectorFingerprints);
    locked.add('connectorFingerprints');
  }

  if (merged.AppOrigin !== undefined) {
    const v = validateAppOrigin(String(merged.AppOrigin));
    if (!v.ok) {
      throw new Error(`Invalid policy AppOrigin ("${merged.AppOrigin}") from ${sourceOf.AppOrigin}: ${v.error}`);
    }
    policy.appOrigin = v.origin;
    locked.add('appOrigin');
  }

  const policyFileUntrusted = entries.find((e) => e.untrustedReason)?.untrustedReason;
  const policyFileUntrustedPath = entries.find((e) => e.untrustedReason)?.untrustedPath;
  // The keys the untrusted file held that no other source supplied. A notice only where company connectors are at stake:
  // ConnectorsDir was lost, or one is in effect (so lost fingerprints matter). A file with only fingerprints and no folder anywhere says nothing.
  const policyFileIgnoredKeys = ignoredByUntrustedFile.includes('ConnectorsDir') || (ignoredByUntrustedFile.length > 0 && merged.ConnectorsDir !== undefined) ? ignoredByUntrustedFile : [];
  cached = { policy, locked, ...(policyFileUntrusted ? { policyFileUntrusted } : {}), ...(policyFileUntrusted && policyFileIgnoredKeys.length > 0 ? { policyFileIgnoredKeys, ...(policyFileUntrustedPath ? { policyFileUntrustedPath } : {}) } : {}) };
  return cached;
}

/** A policy value is echoed in errors; a web address in it may carry a password (`http://user:secret@host`). The part before the
 *  `@` becomes `***`, in every message that leaves readPolicy (screen, gateway.log). */
export function redactUserinfo(text: string): string {
  return String(text).replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s"@]*@/gi, '$1***@');
}

export function readPolicy(): ResolvedPolicy {
  try {
    return readPolicyUnredacted();
  } catch (err) {
    if (err instanceof Error) err.message = redactUserinfo(err.message);
    throw err;
  }
}

/** Convenience: is this one key locked by policy? */
export function isPolicyLocked(key: PolicyKey): boolean {
  return readPolicy().locked.has(key);
}

/** Drop the memoized policy so the next `readPolicy()` call re-reads the
 *  registry/file. Test-only — a real process never needs this, since
 *  policy is only ever consulted again after a restart. */
export function _resetPolicyCacheForTests(): void {
  cached = null;
}
