/**
 * verify-install, the read-only items R1 to R17. Nothing here changes a setting, a mandate or a file.
 *
 * Each check says "passed" only for what it actually looked at, once, now. A timeout, an unreadable answer or an
 * exception is never "passed": it is "FAILED" when the thing is wrong and "not checked" when it could not be looked at.
 * All outside access (the gateway, the Authority Server, the policy, the pairing file, the MCP endpoint) comes in through
 * `ReadOnlyDeps`, so the unit tests give it fake answers and the real command gives it the real ones (verify-install-cli.ts).
 */
import { createHash } from 'node:crypto';
import type { Pairing } from '../as-pairing';
import type { ResolvedPolicy } from '../policy';
import type { CompanyLoadResult } from '../company-connectors';
import { isLoopbackBind, resolveBindHost } from '../agent-access';
import { item, plainUrl, type ItemResult, type ItemStatus } from './items';
import { W } from './words';

export type Answer =
  /** `pinMatched`: set only when a pin is on file; true when it was compared on this connection and matched. */
  | { ok: true; status: number; json: unknown; pinMatched?: boolean }
  | { ok: false; kind: 'tls-trust' | 'tls-pin' | 'tls-ca' | 'network' | 'timeout' | 'redirect'; message: string };

export type McpProbe =
  | { kind: 'ok' }
  | { kind: 'unauthorized' }
  | { kind: 'down'; message: string }
  | { kind: 'other'; status: number };

export interface AsTlsSettings {
  caFile?: string;
  pinTls: boolean;
  pinnedSpkiHex?: string;
}

export interface ReadOnlyDeps {
  dataDir: string;
  cpPort: number;
  mcpPort: number;
  env: NodeJS.ProcessEnv;
  /** Where this copy of the gateway sits on disk. */
  installPath: string;
  /** NODE_TLS_REJECT_UNAUTHORIZED=0 (or the like) was set in this terminal: certificate checking is off for other programs. */
  insecureTls?: boolean;
  /** `--hosted`: Suveren's own tests may run against Suveren's hosted server. */
  hosted: boolean;
  /** The protocol versions this gateway speaks (hap-core's SUPPORTED_VERSIONS). */
  supportedVersions: readonly string[];
  getGateway(url: string): Promise<Answer>;
  getAs(url: string, tls: AsTlsSettings): Promise<Answer>;
  readPolicy(): ResolvedPolicy;
  /** Where the IT policy was read from, for the person to find it. */
  policySource(): string;
  readPairing(dataDir: string): Pairing | null;
  resolveAsUrl(dataDir: string): string | undefined;
  resolveCaFile(dataDir: string): string | undefined;
  resolvePinTls(dataDir: string): boolean;
  probeMcp(url: string, token: string): Promise<McpProbe>;
  checkConnectors(dir: string): Promise<CompanyLoadResult>;
}

/** What the gateway told us and what we resolved, shared by the items that follow each other. */
export interface ReadOnlyFacts {
  gatewayVersion: string;
  asUrl: string;
}

interface Part { status: ItemStatus; text: string }

/**
 * The address in one normal form (what a request and the hosted-server guard both see): scheme and host in lower case, no user,
 * password, query or fragment, no trailing slash. Empty when it is not an address.
 */
export function normalizeServerUrl(url: string): string {
  if (!url) return '';
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

export function isHostedUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
    return host === 'suveren.ai' || host.endsWith('.suveren.ai');
  } catch {
    return false;
  }
}

function sameServer(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.origin.toLowerCase() === y.origin.toLowerCase() && x.pathname.replace(/\/+$/, '') === y.pathname.replace(/\/+$/, '');
  } catch {
    return a === b;
  }
}

function parseSemver(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Negative when a < b. Null when either is not a version number (a Docker image reports a build id). */
export function compareVersions(a: string, b: string): number | null {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function fingerprint(publicKeyHex: string): string {
  const bytes = /^[0-9a-fA-F]+$/.test(publicKeyHex) && publicKeyHex.length % 2 === 0 ? Buffer.from(publicKeyHex, 'hex') : Buffer.from(publicKeyHex);
  const hex = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  return hex.match(/.{4}/g)!.join(' ');
}

function why(a: Extract<Answer, { ok: false }>): string {
  return a.kind === 'timeout' ? 'no answer in time' : a.message;
}

export async function runReadOnly(deps: ReadOnlyDeps): Promise<{ items: ItemResult[]; facts: ReadOnlyFacts }> {
  const items: ItemResult[] = [];
  const push = (id: string, status: ItemResult['status'], text: string) => { items.push(item(id, status, text)); };
  // Several lines about one item become ONE item (one per id): failed beats not checked beats passed beats note.
  const pushMerged = (id: string, parts: Part[]) => {
    const rank: ItemStatus[] = ['failed', 'not-checked', 'passed', 'note'];
    const status = rank.find((r) => parts.some((p) => p.status === r)) ?? 'note';
    // Failed and refused parts come first, so they survive the length cut.
    const ordered = [...parts].sort((a, b) => rank.indexOf(a.status) - rank.indexOf(b.status));
    push(id, status, ordered.map((p) => p.text).join(' '));
  };

  // R1 ── the gateway answers
  const cp = await deps.getGateway(`http://127.0.0.1:${deps.cpPort}/health`);
  const health = cp.ok && cp.status === 200 && isObject(cp.json) && cp.json.status === 'ok' && typeof cp.json.version === 'string' ? cp.json : null;
  const version = health ? String(health.version) : '';
  if (!cp.ok) push('R1', 'failed', W.r1.cpDown(deps.cpPort));
  else if (!health) push('R1', 'failed', W.r1.badAnswer(deps.cpPort));
  else {
    const mcp = await deps.getGateway(`http://127.0.0.1:${deps.mcpPort}/health`);
    if (!mcp.ok) push('R1', 'failed', W.r1.mcpDown(deps.mcpPort, why(mcp)));
    else if (mcp.status !== 200 || !isObject(mcp.json) || mcp.json.status !== 'ok') push('R1', 'failed', W.r1.mcpDown(deps.mcpPort, `it answered ${mcp.status}`));
    else push('R1', 'passed', W.r1.ok(version));
  }

  // R2 ── install method and path
  if (health) {
    const method = typeof health.installMethod === 'string' ? health.installMethod : '';
    push('R2', 'note', W.r2.note(W.r2.methods[method] ?? (method || 'unknown'), deps.installPath));
  } else push('R2', 'not-checked', W.r2.unknown);

  // R3 ── where this copy came from: nothing to check
  push('R3', 'not-checked', W.r3);

  // R4 ── the IT policy
  let policy: ResolvedPolicy | null = null;
  try {
    policy = deps.readPolicy();
    if (policy.policyFileUntrusted) push('R4', 'failed', W.r4.untrusted(policy.policyFileUntrustedPath ?? deps.policySource(), policy.policyFileUntrusted));
    else if (policy.locked.size > 0) push('R4', 'note', W.r4.some(deps.policySource(), [...policy.locked].sort().join(', ')));
    else push('R4', 'note', W.r4.none);
  } catch (e) {
    push('R4', 'failed', W.r4.bad((e as Error).message));
  }

  // R5 ── the Authority Server address. Without the gateway's own answer it is only what the settings name: not "passed".
  let asUrl = '';
  if (health && typeof health.spUrl === 'string' && health.spUrl) asUrl = health.spUrl;
  else if (!health) {
    try { asUrl = deps.resolveAsUrl(deps.dataDir) ?? ''; } catch { asUrl = ''; }
  }
  // One normal form, used for the guard, the requests and the printed lines alike: no user, password, query or fragment.
  asUrl = normalizeServerUrl(asUrl);
  const shown = asUrl;
  if (!asUrl) push('R5', 'failed', W.r5.none);
  else if (!health) push('R5', 'not-checked', W.r5.fromSettings(shown));
  else {
    const byIt = policy ? policy.locked.has('asUrl') : Array.isArray(health.policyLocked) && health.policyLocked.includes('asUrl');
    push('R5', 'passed', W.r5.ok(shown, byIt ? 'it' : 'you'));
  }

  // R6 ── the hosted-server guard: Suveren's hosted server is never contacted without --hosted
  let remote = Boolean(asUrl);
  if (!asUrl) push('R6', 'not-checked', W.r6.skipped);
  else if (isHostedUrl(asUrl)) {
    if (deps.hosted) push('R6', 'note', W.r6.hostedAllowed(shown));
    else { push('R6', 'not-checked', W.r6.hosted(shown)); remote = false; }
  } else push('R6', 'passed', W.r6.ok(shown));

  const skipText = !asUrl ? W.r6.skipped : W.r6.skippedHosted;
  let pairing: Pairing | null = null;
  try { pairing = deps.readPairing(deps.dataDir); } catch { pairing = null; }

  let caFile: string | undefined;
  let pinTls = false;
  let settingsError: string | null = null;
  try { caFile = deps.resolveCaFile(deps.dataDir); pinTls = deps.resolvePinTls(deps.dataDir); } catch (e) { settingsError = (e as Error).message; }
  const insecure = deps.insecureTls === true || deps.env.NODE_TLS_REJECT_UNAUTHORIZED === '0';

  if (!remote) {
    for (const id of ['R7', 'R8', 'R9', 'R10']) push(id, 'not-checked', skipText);
  } else if (settingsError !== null) {
    // The trust settings cannot be read: no call is made with defaults in their place.
    for (const id of ['R7', 'R9', 'R10']) push(id, 'not-checked', W.r8.settingsUnread);
    push('R8', 'failed', W.r8.settings(settingsError));
  } else {
    const tls: AsTlsSettings = { caFile, pinTls, pinnedSpkiHex: pairing?.tlsSpkiPinHex };

    // R7 ── AS health
    const h = await deps.getAs(`${asUrl}/api/health`, tls);
    if (!h.ok && (h.kind === 'tls-trust' || h.kind === 'tls-pin' || h.kind === 'tls-ca')) push('R7', 'failed', W.r7.certificate(shown));
    else if (!h.ok) push('R7', 'failed', W.r7.down(shown, why(h)));
    else if (!isObject(h.json) || !isObject(h.json.checks)) push('R7', 'failed', W.r7.notAs(shown));
    else {
      const checks = h.json.checks as Record<string, unknown>;
      const bad: string[] = [];
      if (checks.store !== true) bad.push(W.r7.dbDown);
      if (checks.signingKey !== true) bad.push(W.r7.noKey);
      if (checks.config !== true) bad.push(W.r7.badConfig);
      if (h.status === 200 && h.json.status === 'ok' && bad.length === 0) push('R7', 'passed', W.r7.ok(typeof h.json.version === 'string' ? h.json.version : 'unknown'));
      else push('R7', 'failed', W.r7.unhealthy(bad.length > 0 ? bad.join(', and ') : W.r7.notHealthy));
    }

    // R8 ── TLS trust or pin (decided by the same request as R7). The pin is mentioned only when it was compared.
    if (insecure) push('R8', 'failed', W.r8.insecure);
    else if (!/^https:/i.test(asUrl)) push('R8', 'not-checked', W.r8.plain);
    else if (!h.ok && h.kind === 'tls-ca') push('R8', 'failed', W.r8.bad(W.r8.caUnreadableWhy));
    else if (!h.ok && (h.kind === 'tls-trust' || h.kind === 'tls-pin')) push('R8', 'failed', W.r8.bad(h.message));
    else if (!h.ok) push('R8', 'not-checked', W.r8.unreached);
    else push('R8', 'passed', W.r8.ok(caFile ?? null, h.pinMatched === true) + (tls.pinnedSpkiHex && h.pinMatched === false ? ` ${W.r8.pinDiffers(pinTls)}` : ''));

    // R9 ── protocol and minimum gateway version
    const c = await deps.getAs(`${asUrl}/api/as/compat`, tls);
    if (!c.ok) push('R9', 'not-checked', W.r9.unreached);
    else if (c.status !== 200 || !isObject(c.json) || !Array.isArray(c.json.supportedVersions)) push('R9', 'failed', W.r9.bad);
    else {
      const server = c.json.supportedVersions.filter((v): v is string => typeof v === 'string');
      const mine = deps.supportedVersions.join(', ');
      const min = typeof c.json.minGatewayVersion === 'string' && c.json.minGatewayVersion ? c.json.minGatewayVersion : null;
      const cmp = min && version ? compareVersions(version, min) : null;
      if (!deps.supportedVersions.some((v) => server.includes(v))) push('R9', 'failed', W.r9.noCommon(server.join(', '), mine));
      else if (min && cmp === null) push('R9', 'not-checked', W.r9.minUnknown(min, version || 'unknown'));
      else if (min && cmp !== null && cmp < 0) push('R9', 'failed', W.r9.tooOld(min, version));
      else push('R9', 'passed', W.r9.ok(server.join(', '), mine));
    }

    // R10 ── the live key is the paired key
    if (!pairing) push('R10', 'not-checked', W.r10.noPairing);
    else if (!sameServer(pairing.asUrl, asUrl)) push('R10', 'failed', W.r10.otherUrl(plainUrl(pairing.asUrl)));
    else {
      const k = await deps.getAs(`${asUrl}/api/as/pubkey`, tls);
      if (!k.ok) push('R10', 'not-checked', W.r10.unreached);
      else if (k.status !== 200 || !isObject(k.json) || typeof k.json.publicKey !== 'string' || !k.json.publicKey) push('R10', 'failed', W.r10.badKey);
      else if (k.json.publicKey.toLowerCase() !== pairing.publicKeyHex.toLowerCase()) push('R10', 'failed', W.r10.bad);
      else push('R10', 'passed', W.r10.ok(fingerprint(pairing.publicKeyHex)));
    }
  }

  // R11 / R12 ── connected to the server (a session, not only an open vault), vault unlocked
  const session = health && isObject(health.session) ? health.session : null;
  const active = session?.state === 'active';
  if (!health) push('R11', 'not-checked', W.r11.unreached);
  else if (session?.lockedReason === 'managed-wrong-team') push('R11', 'failed', W.r11.wrongTeam);
  else if (!active) push('R11', 'not-checked', W.r11.notConnected);
  else if (typeof health.asSession !== 'boolean') push('R11', 'not-checked', W.r11.cannotTell); // a gateway that predates the field
  else if (health.asSession !== true) push('R11', 'not-checked', W.r11.noSession);
  else {
    // The team words come from the gateway's own list of locked settings, not from this command's own policy read.
    const gatewayLocksTeam = Array.isArray(health.policyLocked) && health.policyLocked.includes('team');
    push('R11', 'passed', W.r11.ok(gatewayLocksTeam ? policy?.policy.team ?? null : null));
  }
  if (!health) push('R12', 'not-checked', W.r12.unreached);
  else if (active && health.vaultUnlocked === true) push('R12', 'passed', W.r12.ok);
  else push('R12', 'not-checked', W.r12.locked);

  // R13 / R14 ── device keys, simulation
  if (health) push('R13', 'note', W.r13.note(health.deviceKeys === true));
  else push('R13', 'not-checked', W.r13.unreached);
  if (health) push('R14', 'note', health.simulation === true ? W.r14.on : W.r14.off);
  else push('R14', 'not-checked', W.r14.unreached);

  // R15 ── company connectors (fingerprints wait for the file-list check). One item: the worst part decides.
  const dir = policy?.policy.connectorsDir;
  if (!policy) push('R15', 'not-checked', W.r15.policyUnread);
  else if (!dir) push('R15', 'note', W.r15.none);
  else {
    const parts: Part[] = [];
    try {
      const r = await deps.checkConnectors(dir);
      if (r.folderReason) parts.push({ status: 'failed', text: W.r15.folder(r.dir, r.folderReason) });
      for (const id of r.loaded) parts.push({ status: 'passed', text: W.r15.ok(id) });
      for (const x of r.refused) parts.push({ status: 'failed', text: W.r15.refused(x.id, x.reason) });
      if (!r.folderReason && r.loaded.length + r.refused.length === 0) parts.push({ status: 'note', text: W.r15.empty(dir) });
    } catch (e) {
      parts.push({ status: 'failed', text: W.r15.failed((e as Error).message) });
    }
    parts.push({ status: 'not-checked', text: W.r15.fingerprints });
    pushMerged('R15', parts);
  }

  // R16 ── the MCP endpoint. One item: the worst part decides.
  const mcpUrl = `http://127.0.0.1:${deps.mcpPort}/mcp`;
  const token = deps.env.SUVEREN_MCP_TOKEN?.trim() ?? '';
  const bindHost = resolveBindHost(deps.env);
  const r16: Part[] = [];
  if (!token && !isLoopbackBind(bindHost)) r16.push({ status: 'failed', text: W.r16.exposed(bindHost) });
  const probe = await deps.probeMcp(mcpUrl, token);
  if (probe.kind === 'ok') {
    r16.push({ status: 'passed', text: W.r16.ok(mcpUrl) });
    if (token) r16.push({ status: 'note', text: W.r16.tokenNote });
  } else if (probe.kind === 'unauthorized') r16.push({ status: 'not-checked', text: token ? W.r16.wrongToken(mcpUrl) : W.r16.needsToken(mcpUrl) });
  else if (probe.kind === 'down') r16.push({ status: 'failed', text: W.r16.down(mcpUrl, probe.message) });
  else r16.push({ status: 'failed', text: W.r16.down(mcpUrl, `it answered ${probe.status}`) });
  r16.push({ status: 'note', text: W.r16.listenNote });
  pushMerged('R16', r16);

  // R17 ── shipped connector files against the built-in file list: not built yet
  push('R17', 'not-checked', W.r17);

  return { items, facts: { gatewayVersion: version, asUrl: shown } };
}
