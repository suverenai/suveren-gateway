/**
 * verify-install against a REAL TLS server on localhost (a throwaway self-signed certificate made with the system openssl,
 * as as-tls-pin.test.ts does). The command's own getAs runs: company CA, pin, redirects, certificate checking switched off.
 */
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { runVerifyInstallCli } from '../../../bin/verify-install-cli';
import type { ReadOnlyDeps } from '../verify-install/readonly';

const KEY = 'ab'.repeat(32);
let work: string;
let certFile: string;
let keyFile: string;
let spki: string;
let tlsSrv: https.Server;
let tlsUrl: string;
let redirSrv: http.Server;
let redirUrl: string;
const hits: string[] = [];

const body = (u: string) => u.startsWith('/api/health') ? { status: 'ok', version: '0.5.0', checks: { store: true, signingKey: true, config: true } }
  : u.startsWith('/api/as/compat') ? { supportedVersions: ['0.8', '0.7'], minGatewayVersion: null }
  : { publicKey: KEY };

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'vi-tls-'));
  certFile = join(work, 'cert.pem');
  keyFile = join(work, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  spki = createHash('sha256').update(new X509Certificate(readFileSync(certFile)).publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  tlsSrv = https.createServer({ key: readFileSync(keyFile), cert: readFileSync(certFile) }, (req, res) => {
    hits.push(`tls ${req.url}`);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(body(req.url ?? '')));
  });
  await new Promise<void>((r) => tlsSrv.listen(0, '127.0.0.1', () => r()));
  tlsUrl = `https://localhost:${(tlsSrv.address() as AddressInfo).port}`;
  redirSrv = http.createServer((req, res) => { hits.push(`redirect ${req.url}`); res.writeHead(302, { location: `${tlsUrl}${req.url}` }); res.end(); });
  await new Promise<void>((r) => redirSrv.listen(0, '127.0.0.1', () => r()));
  redirUrl = `http://127.0.0.1:${(redirSrv.address() as AddressInfo).port}`;
});
afterAll(() => {
  tlsSrv.closeAllConnections(); tlsSrv.close(); redirSrv.close();
  rmSync(work, { recursive: true, force: true });
});
const savedEnv = { ...process.env };
afterEach(() => {
  for (const k of ['NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS']) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  hits.length = 0;
});

async function run(opts: { asUrl?: string; ca?: string | boolean; pin?: string; pinTls?: boolean } = {}) {
  const asUrl = opts.asUrl ?? tlsUrl;
  const dataDir = mkdtempSync(join(work, 'd-'));
  const lines: string[] = [];
  const caFile = typeof opts.ca === 'string' ? opts.ca : opts.ca ? certFile : undefined;
  const deps: Partial<ReadOnlyDeps> = {
    getGateway: async () => ({ ok: true, status: 200, json: { status: 'ok', version: '0.57.0', spUrl: asUrl, installMethod: 'npm', vaultUnlocked: true, asSession: true, session: { state: 'active' } } }),
    readPolicy: () => ({ policy: {}, locked: new Set() }),
    policySource: () => 'x',
    readPairing: () => ({ asUrl, publicKeyHex: KEY, pairedAt: '', ...(opts.pin ? { tlsSpkiPinHex: opts.pin } : {}) }),
    resolveCaFile: () => caFile,
    resolvePinTls: () => opts.pinTls === true,
    probeMcp: async () => ({ kind: 'ok' }),
  };
  const code = await runVerifyInstallCli(['--read-only'], { dataDir, cpPort: 1, mcpPort: 2, installPath: '/x', out: (l) => lines.push(l), isPrivileged: () => false, deps });
  return { code, lines, text: lines.join('\n') };
}
const line = (lines: string[], re: RegExp) => lines.find((l) => re.test(l)) ?? '';

describe('verify-install over real TLS', () => {
  it('company certificate, no pin on file: trusted, all server items pass', async () => {
    const r = await run({ ca: true });
    const l = line(r.lines, /certificate is trusted/);
    expect(l).toMatch(/^passed/);
    expect(l).toContain('(company certificate from ');
    expect(l).not.toMatch(/pinned/);
    expect(line(r.lines, /signing key is the one/)).toMatch(/^passed/);
  });

  it('company certificate AND a pin on file, pin-tls off: still trusted (the CA reaches the request)', async () => {
    const r = await run({ ca: true, pin: 'aa'.repeat(32) });
    expect(line(r.lines, /Authority Server answers/)).toMatch(/^passed/);
    expect(line(r.lines, /certificate is trusted/)).toMatch(/^passed/);
  });

  it('a wrong pin that is not enforced is never claimed as a match, and is said to differ', async () => {
    const r = await run({ ca: true, pin: 'aa'.repeat(32) });
    const l = line(r.lines, /certificate is trusted/);
    expect(l).not.toContain('matches the pinned fingerprint');
    expect(l).toContain('does not match');
    expect(l).toContain('not enforced');
  });

  it('the right pin is compared and named', async () => {
    const r = await run({ ca: true, pin: spki });
    expect(line(r.lines, /certificate is trusted/)).toContain('matches the pinned fingerprint');
  });

  it('pin-tls on and a wrong pin: R8 failed', async () => {
    const r = await run({ ca: true, pin: 'aa'.repeat(32), pinTls: true });
    expect(line(r.lines, /certificate is not trusted/)).toMatch(/^FAILED/);
    expect(r.code).toBe(1);
  });

  it('pin-tls on and no pin on file: R8 failed', async () => {
    const r = await run({ ca: true, pinTls: true });
    expect(line(r.lines, /certificate is not trusted/)).toMatch(/^FAILED/);
  });

  it('an untrusted certificate is a certificate failure, not "does not answer"', async () => {
    const r = await run({});
    expect(line(r.lines, /certificate is not trusted/)).toMatch(/^FAILED/);
    expect(r.text).not.toMatch(/does not answer: fetch failed/);
    expect(line(r.lines, /certificate was refused/)).toMatch(/^FAILED/);
  });

  it('NODE_TLS_REJECT_UNAUTHORIZED=0: R8 failed, and nothing is accepted unverified', async () => {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    const r = await run({});
    expect(line(r.lines, /switched off/)).toMatch(/^FAILED/);
    expect(line(r.lines, /signing key is the one/)).not.toMatch(/^passed/);
    expect(hits).toEqual([]);
    expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
  });

  it('a company certificate file that does not exist is a failure, not a fall-back', async () => {
    const r = await run({ ca: join(work, 'missing.pem') });
    expect(line(r.lines, /certificate is not trusted/)).toMatch(/^FAILED/);
    expect(hits).toEqual([]);
  });

  it('a redirect is not followed: the other address is never contacted, and it is named', async () => {
    const r = await run({ asUrl: redirUrl });
    expect(hits.some((h) => h.startsWith('tls'))).toBe(false);
    expect(line(r.lines, /does not answer/)).toContain('redirect to');
    expect(r.code).toBe(1);
  });
});
