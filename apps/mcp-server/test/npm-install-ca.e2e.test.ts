/**
 * Real npm against local HTTPS registry stand-ins: an IT-locked `CaFile` must be ADDED to npm's trust, never replace it.
 *
 * Seen in a setup test: the policy CaFile (a company CA that signs only the internal Authority Server) was handed to npm
 * as `cafile`, which replaces npm's list, so registry.npmjs.org failed with UNABLE_TO_GET_ISSUER_CERT_LOCALLY.
 *
 * Two registries, two CAs, no internet:
 * - "company" registry: signed by the company CA (the shape of a TLS-inspecting proxy that re-signs the public registry);
 * - "public" registry: signed by a CA that stands in for the machine's normal roots. Node reads those from SSL_CERT_FILE
 *   under --use-openssl-ca, so the test machine's real roots stay out of it.
 * The environment is built by the shipped `npmInstallEnv`; `npm view` is the real npm binary.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { execFileSync, execFile } from 'node:child_process';
import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { npmInstallEnv } from '../src/lib/connector-env';

const dir = mkdtempSync(join(tmpdir(), 'npm-ca-'));
const sh = (args: string[]) => execFileSync('openssl', args, { stdio: 'ignore' });

function makeCa(name: string) {
  const key = join(dir, `${name}-ca.key`), cert = join(dir, `${name}-ca.pem`);
  sh(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', `/CN=${name} test CA`]);
  return { key, cert };
}

function makeLeaf(name: string, ca: { key: string; cert: string }) {
  const key = join(dir, `${name}.key`), csr = join(dir, `${name}.csr`), cert = join(dir, `${name}.pem`), ext = join(dir, `${name}.ext`);
  writeFileSync(ext, 'subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\n');
  sh(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', csr, '-subj', '/CN=localhost']);
  sh(['x509', '-req', '-in', csr, '-CA', ca.cert, '-CAkey', ca.key, '-CAcreateserial', '-out', cert, '-days', '1', '-extfile', ext]);
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

function registry(name: string, ca: { key: string; cert: string }): Promise<{ server: Server; url: string }> {
  const server = createServer(makeLeaf(name, ca), (req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      name: 'stand-in-pkg', 'dist-tags': { latest: '1.2.3' },
      versions: { '1.2.3': { name: 'stand-in-pkg', version: '1.2.3', dist: { tarball: `https://localhost/${req.url}.tgz`, shasum: '0' } } },
    }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () =>
    resolve({ server, url: `https://localhost:${(server.address() as AddressInfo).port}/` })));
}

let companyCa: ReturnType<typeof makeCa>, publicCa: ReturnType<typeof makeCa>, otherCa: ReturnType<typeof makeCa>;
let company: Awaited<ReturnType<typeof registry>>, pub: Awaited<ReturnType<typeof registry>>;

beforeAll(async () => {
  companyCa = makeCa('company'); publicCa = makeCa('public'); otherCa = makeCa('other');
  company = await registry('company-registry', companyCa);
  pub = await registry('public-registry', publicCa);
});
afterAll(() => {
  company.server.close(); pub.server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Real `npm view` with the environment the gateway gives npm for an IT-locked CaFile. */
async function npmView(registryUrl: string, caFile: string, mutate: (env: Record<string, string>) => void = () => {}) {
  const home = mkdtempSync(join(dir, 'home-'));
  mkdirSync(join(home, 'cache'));
  const env = npmInstallEnv(
    { PATH: process.env.PATH, HOME: home },
    { policy: { caFile }, locked: new Set(['caFile']) } as never,
  );
  Object.assign(env, {
    npm_config_registry: registryUrl, npm_config_cache: join(home, 'cache'), npm_config_userconfig: join(home, 'npmrc'),
    npm_config_update_notifier: 'false', npm_config_fetch_retries: '0',
    // The machine's normal roots, stood in for by a file.
    NODE_OPTIONS: '--use-openssl-ca', SSL_CERT_FILE: publicCa.cert,
  });
  mutate(env);
  // Async: the registry stand-ins live in this process, a blocking spawn would starve them.
  return new Promise<{ ok: boolean; out: string }>((resolve) => {
    execFile('npm', ['view', 'stand-in-pkg', 'version'], { env, encoding: 'utf8', timeout: 60_000 }, (err, stdout, stderr) =>
      resolve({ ok: !err && stdout.trim() === '1.2.3', out: `${stdout}${stderr}` }));
  });
}

// POSIX only: the point is npm's own handling of the variable, the same on every platform; Windows needs npm.cmd through a
// shell and a full system environment, which this stand-in of the machine's roots does not model. The env itself is
// covered on every platform by npm-install-env.test.ts.
describe.skipIf(process.platform === 'win32')('IT-locked CaFile and real npm', () => {
  it('trusts a registry signed by the company CA (a proxy that re-signs the public registry)', async () => {
    const r = await npmView(company.url, companyCa.cert);
    expect(r.out).not.toMatch(/UNABLE_TO_GET_ISSUER_CERT_LOCALLY|SELF_SIGNED|ERR_SSL/);
    expect(r.ok).toBe(true);
  });

  it("still trusts the machine's normal roots (a company CA that signs only the internal server)", async () => {
    const r = await npmView(pub.url, companyCa.cert);
    expect(r.out).not.toMatch(/UNABLE_TO_GET_ISSUER_CERT_LOCALLY/);
    expect(r.ok).toBe(true);
  });

  it('does not trust a CA that is neither', async () => {
    expect((await npmView(company.url, otherCa.cert)).ok).toBe(false);
  });

  it('control: as npm `cafile` (the old behaviour) the normal roots are lost', async () => {
    const r = await npmView(pub.url, companyCa.cert, (env) => {
      delete env.NODE_EXTRA_CA_CERTS;
      env.npm_config_cafile = companyCa.cert;
    });
    expect(r.ok).toBe(false);
    expect(r.out).toMatch(/UNABLE_TO_(GET_ISSUER_CERT_LOCALLY|VERIFY_LEAF_SIGNATURE)/);
  });
});
