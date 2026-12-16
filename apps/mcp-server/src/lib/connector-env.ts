/**
 * The environment a connector process starts with.
 *
 * Connectors used to inherit the gateway's whole environment (`...process.env`).
 * That handed every connector the gateway's own secrets — `SUVEREN_INTERNAL_SECRET`
 * (which opens the control-plane ↔ MCP `/internal/*` routes) and
 * `SUVEREN_AS_API_KEY` when set — plus whatever else the user's shell carried.
 * A connector now gets only:
 *
 * - what the operating system and Node need to run a program (below),
 * - the corporate proxy and CA settings (W1: connectors must reach their
 *   service through the same proxy and trust the same company root),
 * - variables its manifest names in `mcp.passEnv` (e.g. erp's
 *   `ERP_COMPANY_FILE`, a seed file the operator sets on the gateway),
 * - and, added by the caller: PATH, HAP_DATA_DIR, the manifest's `mcp.env`,
 *   and its OWN credentials from the vault.
 *
 * What a connector still holds is its own system's credential, for as long as
 * it runs — inherent to a local MCP connector, and stated in docs/security.md.
 */
import { readPolicy, type ResolvedPolicy } from './policy';


/** Needed to run a program at all, per platform. Superset of the MCP SDK's
 *  `getDefaultEnvironment()` list. */
const RUNTIME_VARS = [
  // POSIX
  'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
  // Windows (names are case-insensitive there; matched case-insensitively below)
  'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH',
  'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
];

/** Network settings a connector must share with the gateway. */
const NETWORK_VARS = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
];

/**
 * Pick the inherited part of a connector's environment from `parent`.
 * Names match case-insensitively (Windows env names are; proxy variables are
 * conventionally read in both cases), and the original spelling is kept.
 */
export function inheritedConnectorEnv(
  parent: NodeJS.ProcessEnv,
  passEnv: readonly string[] = [],
): Record<string, string> {
  const allowed = new Set([...RUNTIME_VARS, ...NETWORK_VARS, ...passEnv].map((n) => n.toUpperCase()));
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(parent)) {
    if (value === undefined) continue;
    if (allowed.has(name.toUpperCase())) out[name] = value;
  }
  return out;
}

/**
 * The environment `npm` runs in when the gateway installs a connector: the connector allowlist, PATH, and npm's own
 * settings (`npm_config_*`, in either case) so a company registry, proxy, certificate or token set for npm in the
 * environment still applies. Nothing else of the gateway's environment reaches npm. Install scripts stay off whatever
 * the environment says: the last entry wins.
 */
export function npmInstallEnv(parent: NodeJS.ProcessEnv, it: ResolvedPolicy = readPolicy()): Record<string, string> {
  const out: Record<string, string> = { ...inheritedConnectorEnv(parent), PATH: parent.PATH ?? '' };
  for (const [name, value] of Object.entries(parent)) {
    if (value !== undefined && name.toLowerCase().startsWith('npm_config_')) out[name] = value;
  }
  // npm's own settings must not route around what IT locked: with `Proxy`
  // locked, npm uses IT's proxy (and IT's `NoProxy`, or none); with `CaFile`
  // locked, IT's CA file (below); wherever IT has a policy, certificate checks stay on.
  const proxyLocked = it.locked.has('proxy');
  const caLocked = it.locked.has('caFile');
  const drop = new Set(['npm_config_ignore_scripts']);
  if (proxyLocked) for (const k of ['proxy', 'https_proxy', 'http_proxy', 'noproxy', 'no_proxy']) drop.add(`npm_config_${k}`);
  if (caLocked) for (const k of ['cafile', 'ca']) drop.add(`npm_config_${k}`);
  if (it.locked.size > 0) drop.add('npm_config_strict_ssl');
  for (const name of Object.keys(out)) if (drop.has(name.toLowerCase().replace(/-/g, '_'))) delete out[name];
  if (proxyLocked && it.policy.proxy) {
    out.npm_config_proxy = it.policy.proxy;
    out.npm_config_https_proxy = it.policy.proxy;
    if (it.policy.noProxy) out.npm_config_noproxy = it.policy.noProxy;
  }
  // IT's CA file is ADDED to npm's normal trust, the way it is for Node itself: through NODE_EXTRA_CA_CERTS, not npm's
  // `cafile`, which REPLACES npm's list. As `cafile` it left npm trusting only the company CA, so the public registry
  // (or a proxy CA that re-signs it) failed with UNABLE_TO_GET_ISSUER_CERT_LOCALLY. The gateway's own process already
  // runs this way (bundle/server.js); a CA file saved with `config set ca-file` reaches npm through the same variable.
  if (caLocked && it.policy.caFile) {
    for (const name of Object.keys(out)) if (name.toUpperCase() === 'NODE_EXTRA_CA_CERTS') delete out[name];
    out.NODE_EXTRA_CA_CERTS = it.policy.caFile;
  }
  out.npm_config_ignore_scripts = 'true';
  return out;
}
