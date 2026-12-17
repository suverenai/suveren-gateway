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
import { rootCertificates } from 'node:tls';
import { Agent, fetch as undiciFetch } from 'undici';
import { SUPPORTED_VERSIONS } from '@hap/core';
import { loadProfiles } from '../src/lib/profile-loader';
import { getAllManifests, loadManifests } from '../src/lib/manifest-loader';
import { loadCompanyConnectorsFrom } from '../src/lib/company-connectors';
import { policyFilePath, readPolicy } from '../src/lib/policy';
import { readPairing } from '../src/lib/as-pairing';
import { resolveAsUrl, resolveCaFile, resolvePinTls } from '../src/lib/as-config';
import { AsTlsMismatchError, fetchAs, isUnknownIssuerError } from '../src/lib/as-tls-pin';
import { clean, counts, exitCodeFor, signedPlaceholders, type ItemResult } from '../src/lib/verify-install/items';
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
    return r.status === 0;
  }
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

const PLAIN_TIMEOUT_MS = 3000;
const AS_TIMEOUT_MS = 10_000;
const MAX_BODY = 1_000_000;

async function readAnswer(res: Response | { status: number; text(): Promise<string> }): Promise<Answer> {
  const text = (await res.text()).slice(0, MAX_BODY);
  let json: unknown;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { ok: true, status: res.status, json };
}

function classify(e: unknown): Answer {
  if (e instanceof AsTlsMismatchError) return { ok: false, kind: 'tls-pin', message: e.message };
  const err = e as { name?: string; code?: string; message?: string; cause?: { code?: string; message?: string } };
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return { ok: false, kind: 'timeout', message: 'no answer in time' };
  const code = err?.cause?.code ?? err?.code ?? '';
  if (isUnknownIssuerError(e) || /^(UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO|CERT_|ERR_TLS_CERT|HOSTNAME_MISMATCH)/.test(code)) {
    return { ok: false, kind: 'tls-trust', message: `${code || 'certificate'}${err?.cause?.message ? ` (${err.cause.message})` : ''}` };
  }
  return { ok: false, kind: 'network', message: code || err?.cause?.message || err?.message || 'no answer' };
}

async function getGateway(url: string): Promise<Answer> {
  try {
    return await readAnswer(await fetch(url, { signal: AbortSignal.timeout(PLAIN_TIMEOUT_MS), headers: { accept: 'application/json' } }));
  } catch (e) {
    return classify(e);
  }
}

/**
 * The same trust rules the gateway itself uses for the server: the company CA file, the pin on file, a proxy. A CA file
 * that cannot be read is a failure here, never a silent fall-back to the default trust store.
 */
async function getAs(url: string, tls: AsTlsSettings): Promise<Answer> {
  let pem: string | undefined;
  if (tls.caFile) {
    try { pem = readFileSync(tls.caFile, 'utf-8'); } catch { return { ok: false, kind: 'tls-ca', message: 'the company certificate file cannot be read' }; }
  }
  const init: RequestInit = { signal: AbortSignal.timeout(AS_TIMEOUT_MS), headers: { accept: 'application/json' } };
  try {
    if (!url.startsWith('https:')) return await readAnswer(await fetch(url, init));
    if (tls.pinnedSpkiHex || tls.pinTls) {
      if (tls.caFile) process.env.NODE_EXTRA_CA_CERTS = tls.caFile; // the pinned path reads its CA from here, on every call
      const r = await fetchAs(url, init, { enforce: tls.pinTls, pinnedSpkiHex: tls.pinnedSpkiHex });
      return await readAnswer(r.res);
    }
    if (pem) {
      const dispatcher = new Agent({ connect: { ca: [...rootCertificates, pem] } });
      try {
        return await readAnswer(await undiciFetch(url, { ...(init as Record<string, unknown>), dispatcher }) as unknown as Response);
      } finally {
        void dispatcher.close().catch(() => {});
      }
    }
    const r = await fetchAs(url, init, { enforce: false });
    return await readAnswer(r.res);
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
  const readOnly = args.includes('--read-only');
  const hosted = args.includes('--hosted');

  // It runs as the person, never as the administrator or root: it refuses before it reads or contacts anything.
  if ((opts.isPrivileged ?? isPrivilegedUser)()) { out(REFUSE_ADMIN); return 2; }

  const now = opts.now ?? (() => new Date());
  const startedAt = now();
  let items: ItemResult[];
  let gatewayVersion: string;
  let asUrl: string;
  try {
    const run = await runReadOnly({ ...realDeps(opts, hosted), ...opts.deps });
    items = [...run.items, ...signedPlaceholders(readOnly)];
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
