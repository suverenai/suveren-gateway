/**
 * bundle/server.js builds its children's environment with childEnv
 * (bundle/lib/child-env.mjs). On Windows environment names are
 * case-insensitive, so a `node_extra_ca_certs` or `suveren_simulation` someone
 * set must lose to the gateway's own upper-case value, and a removed name
 * (the internal secret) must be gone in every spelling.
 *
 * The pure rule runs everywhere; the last test starts a real child on
 * windows-latest (bundle-smoke's unit job) to show what the child sees.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { childEnv } from '../../../../bundle/lib/child-env.mjs';

const someoneSet = {
  PATH: '/usr/bin',
  node_extra_ca_certs: 'C:\\Users\\someone\\my-proxy-ca.pem',
  Suveren_Simulation: '1',
  suveren_internal_secret: 'leaked',
};
const gateway = {
  NODE_EXTRA_CA_CERTS: 'C:\\ProgramData\\Company\\it-ca.pem',
  SUVEREN_SIMULATION: '0',
  SUVEREN_INTERNAL_SECRET: undefined,
};

describe('childEnv', () => {
  it('Windows: every spelling of a name the gateway sets or removes is dropped; only its value remains', () => {
    expect(childEnv(someoneSet, gateway, 'win32')).toEqual({
      PATH: '/usr/bin',
      NODE_EXTRA_CA_CERTS: 'C:\\ProgramData\\Company\\it-ca.pem',
      SUVEREN_SIMULATION: '0',
    });
  });

  it('macOS/Linux: names are case-sensitive, so only the exact name is replaced', () => {
    expect(childEnv(someoneSet, gateway, 'linux')).toEqual({
      ...someoneSet,
      NODE_EXTRA_CA_CERTS: 'C:\\ProgramData\\Company\\it-ca.pem',
      SUVEREN_SIMULATION: '0',
    });
  });

  it('does not change the environment it was given', () => {
    const base = { ...someoneSet };
    childEnv(base, gateway, 'win32');
    expect(base).toEqual(someoneSet);
  });

  it('bundle/server.js builds both child environments with it and passes no secret by environment', () => {
    const server = readFileSync(join(__dirname, '..', '..', '..', '..', 'bundle', 'server.js'), 'utf8');
    expect(server).not.toMatch(/env:\s*\{\s*\.\.\.process\.env/);
    expect(server).toMatch(/const env = childEnv\(process\.env, \{/);
    expect(server).toMatch(/SUVEREN_INTERNAL_SECRET: undefined/);
  });

  it('under IT policy, both child environments drop NODE_OPTIONS and the CA-changing variables', () => {
    const server = readFileSync(join(__dirname, '..', '..', '..', '..', 'bundle', 'server.js'), 'utf8');
    expect(server).toMatch(/NODE_OPTIONS: undefined, SSL_CERT_FILE: undefined, SSL_CERT_DIR: undefined, NODE_COMPILE_CACHE: undefined/);
    expect(server.match(/childEnv\(process\.env, \{\s*\.\.\.POLICY_REMOVED_ENV,/g)).toHaveLength(2);
  });

  it('REFUSAL: with IT policy set, server.js refuses to run when NODE_OPTIONS is set (real process)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'suveren-node-options-'));
    try {
      const policy = join(dir, 'policy.json');
      writeFileSync(policy, JSON.stringify({ AsUrl: 'https://as.company.internal' }));
      const r = spawnSync(process.execPath, [join(__dirname, '..', '..', '..', '..', 'bundle', 'server.js')], {
        env: {
          ...process.env,
          SUVEREN_POLICY_FILE: policy,
          SUVEREN_DATA_DIR: join(dir, 'data'),
          SUVEREN_CP_PORT: '3951',
          SUVEREN_MCP_PORT: '3952',
          NODE_OPTIONS: '--no-warnings',
        },
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(r.status, r.stderr).toBe(1);
      expect(r.stderr).toContain('refuses to run while NODE_OPTIONS is set');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'win32')('Windows, real child: it sees the gateway\'s values, not the lower-case ones', () => {
    const base = { ...process.env, ...someoneSet, PATH: process.env.PATH ?? '' };
    // A CA file that does not exist only makes Node warn on stderr; the value is what is checked.
    const env = childEnv(base, gateway, 'win32');
    const r = spawnSync(
      process.execPath,
      ['-e', 'process.stdout.write(JSON.stringify({ca: process.env.NODE_EXTRA_CA_CERTS, sim: process.env.SUVEREN_SIMULATION, secret: process.env.SUVEREN_INTERNAL_SECRET ?? null}))'],
      { env, encoding: 'utf8' },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ ca: 'C:\\ProgramData\\Company\\it-ca.pem', sim: '0', secret: null });
  });
});
