/**
 * `suveren-gateway verify-install` — checks this computer's Suveren setup, one item at a time (the read-only part).
 *
 * Runs as the person, never as an administrator or root. Talks only to the gateway's existing /health routes, the MCP
 * endpoint (as a client named suveren-verify-install) and the Authority Server's public routes. It never approves,
 * signs, types a password or reads the API key. The signed items are listed as "not checked" in this version.
 *
 * Exit code: 0 everything passed, 1 something failed, 2 it could not run, 3 nothing failed but something was not checked.
 * Built as its own tsup entry (package.json `build`), like check-manifest-cli.ts. Every printed line is in
 * src/lib/verify-install/words.ts.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { checkServerIdentity as defaultCheckServerIdentity, rootCertificates, type PeerCertificate } from 'node:tls';
import { Agent, ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';
import { SUPPORTED_VERSIONS } from '@hap/core';
import { loadProfiles } from '../src/lib/profile-loader';
import { getAllManifests, loadManifests } from '../src/lib/manifest-loader';
import { loadCompanyConnectorsFrom } from '../src/lib/company-connectors';
import { policyFilePath, readPolicy } from '../src/lib/policy';
import { readPairing } from '../src/lib/as-pairing';
import { resolveAsUrl, resolveCaFile, resolvePinTls } from '../src/lib/as-config';
import { spkiSha256Hex } from '../src/lib/as-tls-pin';
import { selectProxyUrl } from '../src/lib/proxy-env';
import { clean, counts, exitCodeFor, plainUrl, signedPlaceholders, type ItemResult } from '../src/lib/verify-install/items';
import { runReadOnly, type Answer, type AsTlsSettings, type McpProbe, type ReadOnlyDeps } from '../src/lib/verify-install/readonly';
import { buildResult, writeResultFile } from '../src/lib/verify-install/result-file';
import { HEADER_LINES, HELP, LAST_LINE, REFUSE_ADMIN, STATUS_WORDS, cannotRun, cannotSave, summaryLine, unknownArgument } from '../src/lib/verify-install/words';

export interface VerifyInstallOptions {
  dataDir: string;
  cpPort: number;
  mcpPort: number;
  /** Where this copy of the gateway sits (the bundle root). */
  installPath: string;
  /** The gateway's own profiles and manifests, so the connector check has what the running gateway has. */
  profilesDir?: string;
  manifestsDir?: string;
  /** Version of this command's own package. */
  version?: string;
  env?: NodeJS.ProcessEnv;
  out?: (line: string) => void;
  /** Tests only. */
  isPrivileged?: () => boolean;
  deps?: Partial<ReadOnlyDeps>;
  now?: () => Date;
}

/** Running as root (macOS, Linux) or as an administrator with an elevated token (Windows). */
export function isPrivilegedUser(): boolean {
  if (process.platform === 'win32') {
    const r = spawnSync('net', ['session'], { windowsHide: true, stdio: 'ignore' });
    return Boolean(r.error) || r.status === 0; // a check that cannot run refuses, never lets it through
  }
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

const PLAIN_TIMEOUT_MS = 3000;
const AS_TIMEOUT_MS = 10_000;
const MAX_BODY = 1_000_000;

async function readAnswer(res: Response, url: string, pinMatched?: boolean): Promise<Answer> {
  // No server call follows a redirect: the answer would come from another address than the one that was checked.
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get('location');
    let target = 'another address';
    if (loc) { try { target = plainUrl(new URL(loc, url).toString()) || target; } catch { /* keep the generic words */ } }
    return { ok: false, kind: 'redirect', message: `it answered with a redirect to ${target}` };
  }
  const text = (await res.text()).slice(0, MAX_BODY);
  let json: unknown;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { ok: true, status: res.status, json, ...(pinMatched !== undefined ? { pinMatched } : {}) };
}

const TLS_CODE = /^(UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO|CERT_|ERR_TLS_CERT|ERR_SSL|HOSTNAME_MISMATCH|ERR_TLS_)/;
const PIN_CODE = 'EVERIFY_PIN_MISMATCH';

/** Every `code` and `message` along the whole `cause` chain, outermost first. */
function chain(e: unknown): Array<{ code: string; message: string }> {
  const out: Array<{ code: string; message: string }> = [];
  let cur: unknown = e;
  for (let i = 0; i < 6 && cur instanceof Error; i++) {
    out.push({ code: String((cur as NodeJS.ErrnoException).code ?? ''), message: cur.message });
    cur = (cur as { cause?: unknown }).cause;
  }
  return out;
}

/** A message never carries a web address (it could hold a user and password): the address part is left out. */
function noAddress(m: string): string {
  return m.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<address>');
}

function classify(e: unknown): Answer {
  const links = chain(e);
  const err = e as { name?: string };
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return { ok: false, kind: 'timeout', message: 'no answer in time' };
  const pin = links.find((l) => l.code === PIN_CODE);
  if (pin) return { ok: false, kind: 'tls-pin', message: noAddress(pin.message) };
  const tls = links.find((l) => TLS_CODE.test(l.code));
  if (tls) return { ok: false, kind: 'tls-trust', message: noAddress(`${tls.code} (${tls.message})`) };
  const code = links.map((l) => l.code).find((c) => c) ?? '';
  const inner = links[links.length - 1]?.message ?? 'no answer';
  return { ok: false, kind: 'network', message: noAddress(code || inner) };
}

async function getGateway(url: string): Promise<Answer> {
  try {
    return await readAnswer(await fetch(url, { signal: AbortSignal.timeout(PLAIN_TIMEOUT_MS), headers: { accept: 'application/json' }, redirect: 'manual' }), url);
  } catch (e) {
    return classify(e);
  }
}

/**
 * The company certificate and the pin go to THIS request, never through NODE_EXTRA_CA_CERTS (Node reads that once, at
 * start). The pin is always compared when one is on file; it is enforced when pin-tls is on, and the answer says whether it
 * was compared and matched. A company proxy is used the way the gateway uses it. Certificate checking is never switched off.
 */
function buildDispatcher(url: string, ca: string[] | undefined, pinnedSpkiHex: string | undefined, enforce: boolean, state: { pinMatched?: boolean }): Dispatcher {
  const want = pinnedSpkiHex?.toLowerCase();
  const connect = {
    ...(ca ? { ca } : {}),
    rejectUnauthorized: true,
    checkServerIdentity: (hostname: string, cert: PeerCertificate): Error | undefined => {
      const bad = defaultCheckServerIdentity(hostname, cert);
      if (bad) return bad;
      if (!want) return undefined;
      let actual: string | null = null;
      try { actual = spkiSha256Hex(cert); } catch { actual = null; }
      state.pinMatched = actual === want;
      if (actual === want || !enforce) return undefined;
      const mismatch = new Error('the certificate does not match the pinned fingerprint');
      (mismatch as NodeJS.ErrnoException).code = PIN_CODE;
      return mismatch;
    },
  };
  const proxy = selectProxyUrl(url);
  return proxy ? new ProxyAgent({ uri: proxy, requestTls: connect }) : new Agent({ connect });
}

async function getAs(url: string, tls: AsTlsSettings): Promise<Answer> {
  let ca: string[] | undefined;
  if (tls.caFile) {
    try { ca = [...rootCertificates, readFileSync(tls.caFile, 'utf-8')]; } catch { return { ok: false, kind: 'tls-ca', message: 'the company certificate file cannot be read' }; }
  }
  const init = { signal: AbortSignal.timeout(AS_TIMEOUT_MS), headers: { accept: 'application/json' }, redirect: 'manual' as const };
  try {
    if (!/^https:/i.test(url)) return await readAnswer(await fetch(url, init), url);
    if (tls.pinTls && !tls.pinnedSpkiHex) return { ok: false, kind: 'tls-pin', message: 'pin-tls is on but no certificate is pinned yet' };
    const state: { pinMatched?: boolean } = {};
    const dispatcher = buildDispatcher(url, ca, tls.pinnedSpkiHex, tls.pinTls, state);
    try {
      const res = await undiciFetch(url, { ...init, dispatcher }) as unknown as Response;
      return await readAnswer(res, url, tls.pinnedSpkiHex ? state.pinMatched === true : undefined);
    } finally {
      void dispatcher.close().catch(() => {});
    }
  } catch (e) {
    return classify(e);
  }
}

async function probeMcp(url: string, token: string, version: string): Promise<McpProbe> {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'suveren-verify-install', version } },
      }),
    });
    const text = (await res.text()).slice(0, MAX_BODY);
    const session = res.headers.get('mcp-session-id');
    if (session) void fetch(url, { method: 'DELETE', headers: { ...headers, 'mcp-session-id': session }, signal: AbortSignal.timeout(2000) }).catch(() => {});
    if (res.status === 401) return { kind: 'unauthorized' };
    if (res.status === 200 && text.includes('"result"')) return { kind: 'ok' };
    return { kind: 'other', status: res.status };
  } catch (e) {
    const a = classify(e);
    return { kind: 'down', message: a.ok ? 'no answer' : a.message };
  }
}

function realDeps(opts: VerifyInstallOptions, hosted: boolean): ReadOnlyDeps {
  return {
    dataDir: opts.dataDir,
    cpPort: opts.cpPort,
    mcpPort: opts.mcpPort,
    env: opts.env ?? process.env,
    installPath: opts.installPath,
    hosted,
    supportedVersions: SUPPORTED_VERSIONS,
    getGateway,
    getAs,
    readPolicy,
    policySource: () => (process.platform === 'win32' ? 'the Windows policy settings' : policyFilePath()),
    readPairing,
    resolveAsUrl: (d) => resolveAsUrl(d),
    resolveCaFile,
    resolvePinTls,
    probeMcp: (url, token) => probeMcp(url, token, opts.version ?? 'unknown'),
    checkConnectors: async (dir) => {
      const quiet = console.error;
      console.error = () => {};
      try {
        loadProfiles(opts.profilesDir);
        loadManifests(opts.manifestsDir);
        const bundledIds = new Set(getAllManifests().map((m) => m.id));
        return await loadCompanyConnectorsFrom(dir, { register: false, enforceTrust: true, bundledIds });
      } finally {
        console.error = quiet;
      }
    },
  };
}

export async function runVerifyInstallCli(args: string[], opts: VerifyInstallOptions): Promise<number> {
  const out = opts.out ?? ((l: string) => console.log(l));
  if (args.includes('--help') || args.includes('-h')) { out(HELP); return 0; }
  const known = new Set(['--read-only', '--hosted']);
  const bad = args.find((a) => !known.has(a));
  if (bad) { out(clean(unknownArgument(bad))); out(HELP); return 2; }
  // --read-only is accepted: in this version every check changes nothing, so it changes nothing either.
  const hosted = args.includes('--hosted');

  // It runs as the person, never as the administrator or root: it refuses before it reads or contacts anything.
  if ((opts.isPrivileged ?? isPrivilegedUser)()) { out(REFUSE_ADMIN); return 2; }

  // Certificate checking switched off in this terminal: said by R8, and removed for this run so no call is made unchecked.
  const insecureTls = (opts.env ?? process.env).NODE_TLS_REJECT_UNAUTHORIZED === '0' || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0';
  if (insecureTls) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;

  const now = opts.now ?? (() => new Date());
  const startedAt = now();
  let items: ItemResult[];
  let gatewayVersion: string;
  let asUrl: string;
  try {
    const run = await runReadOnly({ ...realDeps(opts, hosted), insecureTls, ...opts.deps });
    items = [...run.items, ...signedPlaceholders()];
    gatewayVersion = run.facts.gatewayVersion || opts.version || 'unknown';
    asUrl = run.facts.asUrl;
  } catch (e) {
    out(clean(cannotRun((e as Error).message)));
    return 2;
  }

  for (const l of HEADER_LINES) out(l);
  out('');
  for (const i of items) out(`${STATUS_WORDS[i.status].padEnd(11)}  ${i.text}`);
  out('');

  const exitCode = exitCodeFor(items);
  const finishedAt = now();
  let file: string;
  try {
    file = writeResultFile(opts.dataDir, buildResult({ gatewayVersion, asUrl, startedAt, finishedAt, items, exitCode }), finishedAt);
  } catch (e) {
    out(clean(cannotSave((e as Error).message)));
    out(LAST_LINE);
    return 2;
  }
  const c = counts(items);
  out(clean(summaryLine(c.passed, c.failed, c.notChecked, file)));
  out(LAST_LINE);
  return exitCode;
}
