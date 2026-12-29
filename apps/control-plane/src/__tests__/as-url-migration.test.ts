/**
 * bundle/lib/as-url-migration.mjs — the one-time step that keeps an existing gateway on the Authority Server it already
 * used, now that there is no default (decided 2026-12-11). Every case from the plan: pairing present, MCP tracker only,
 * vault only, env set, policy set, installer setting, a saved value, a broken config.json, a fresh install.
 * The real wiring (bundle/server.js before both children start) is checked by running the built bundle (see the PR).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keepUsedAuthorityServer, keptAuthorityServerLine, PREVIOUS_DEFAULT_AS_URL } from '../../../../bundle/lib/as-url-migration.mjs';
import { _resetPolicyCacheForTests } from '../../../../bundle/lib/policy.mjs';

const dirs: string[] = [];
function dataDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'as-url-migration-'));
  dirs.push(d);
  return d;
}
const config = (d: string) => JSON.parse(readFileSync(join(d, 'config.json'), 'utf8')) as Record<string, unknown>;
const pairing = (d: string, asUrl: string) =>
  writeFileSync(join(d, 'as-pairing.json'), JSON.stringify({ asUrl, publicKeyHex: 'aa', pairedAt: '2026-01-01T00:00:00.000Z' }));
const mcpPairing = (d: string, asUrl: string) => writeFileSync(join(d, 'mcp-as-pairing.json'), JSON.stringify({ asUrl }));
const vault = (d: string) => writeFileSync(join(d, 'vault.enc.json'), '{"credentials":{}}');
const noEnv = {} as Record<string, string | undefined>;

afterEach(() => {
  delete process.env.SUVEREN_POLICY_FILE;
  _resetPolicyCacheForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('keepUsedAuthorityServer', () => {
  it('pairing present: writes its EXACT stored address, so the "server changed" check never fires', () => {
    const d = dataDir();
    pairing(d, 'https://www.suveren.ai');
    mcpPairing(d, 'https://www.suveren.ai');
    vault(d);
    expect(keepUsedAuthorityServer(d, { env: noEnv })).toEqual({ kept: 'https://www.suveren.ai', from: 'as-pairing' });
    expect(config(d).asUrl).toBe('https://www.suveren.ai');
  });

  it('pairing present with a self-hosted address: that one, not the old default', () => {
    const d = dataDir();
    pairing(d, 'https://as.company.example');
    vault(d);
    expect(keepUsedAuthorityServer(d, { env: noEnv })).toEqual({ kept: 'https://as.company.example', from: 'as-pairing' });
  });

  it('the MCP tracker only: its address', () => {
    const d = dataDir();
    mcpPairing(d, 'https://www.suveren.ai');
    expect(keepUsedAuthorityServer(d, { env: noEnv })).toEqual({ kept: 'https://www.suveren.ai', from: 'mcp-as-pairing' });
    expect(config(d).asUrl).toBe('https://www.suveren.ai');
  });

  it('vault only: the address it was set up with while that was the default', () => {
    const d = dataDir();
    vault(d);
    expect(keepUsedAuthorityServer(d, { env: noEnv })).toEqual({ kept: PREVIOUS_DEFAULT_AS_URL, from: 'vault' });
    expect(config(d).asUrl).toBe('https://www.suveren.ai');
  });

  it('a pairing whose address is not usable falls through to the next source', () => {
    const d = dataDir();
    pairing(d, 'http://as.example.com'); // http beyond localhost: never valid
    mcpPairing(d, 'https://as.example.org');
    expect(keepUsedAuthorityServer(d, { env: noEnv })).toEqual({ kept: 'https://as.example.org', from: 'mcp-as-pairing' });
  });

  it('keeps every other setting in config.json', () => {
    const d = dataDir();
    writeFileSync(join(d, 'config.json'), JSON.stringify({ deviceKeys: 'on', simulation: true, somethingNew: 1 }));
    pairing(d, 'https://www.suveren.ai');
    keepUsedAuthorityServer(d, { env: noEnv });
    expect(config(d)).toEqual({ version: 1, deviceKeys: 'on', simulation: true, somethingNew: 1, asUrl: 'https://www.suveren.ai' }); // V10: the format stamp
  });

  it('env SUVEREN_AS_URL set: nothing written', () => {
    const d = dataDir();
    pairing(d, 'https://www.suveren.ai');
    expect(keepUsedAuthorityServer(d, { env: { SUVEREN_AS_URL: 'https://as.example.com' } })).toEqual({ skipped: 'env' });
    expect(existsSync(join(d, 'config.json'))).toBe(false);
  });

  it('IT policy AsUrl set: nothing written', () => {
    const d = dataDir();
    const policy = join(d, 'policy.json');
    writeFileSync(policy, JSON.stringify({ AsUrl: 'https://policy.example.com' }));
    process.env.SUVEREN_POLICY_FILE = policy;
    _resetPolicyCacheForTests();
    pairing(d, 'https://www.suveren.ai');
    expect(keepUsedAuthorityServer(d, { env: noEnv })).toEqual({ skipped: 'policy' });
    expect(existsSync(join(d, 'config.json'))).toBe(false);
  });

  it('the installer named a server (MSI AS_URL): nothing written', () => {
    const d = dataDir();
    vault(d);
    expect(keepUsedAuthorityServer(d, { env: noEnv, installAsUrl: 'https://as.example.com' })).toEqual({ skipped: 'install' });
    expect(existsSync(join(d, 'config.json'))).toBe(false);
  });

  it('config.json already names a server: left exactly as it is', () => {
    const d = dataDir();
    writeFileSync(join(d, 'config.json'), JSON.stringify({ asUrl: 'https://saved.example.com' }));
    pairing(d, 'https://www.suveren.ai');
    expect(keepUsedAuthorityServer(d, { env: noEnv })).toEqual({ skipped: 'saved' });
    expect(config(d).asUrl).toBe('https://saved.example.com');
  });

  it('a broken config.json: never touched (the gateway refuses it with its own message)', () => {
    const d = dataDir();
    writeFileSync(join(d, 'config.json'), '{ not json');
    pairing(d, 'https://www.suveren.ai');
    expect(keepUsedAuthorityServer(d, { env: noEnv })).toEqual({ skipped: 'config-unreadable' });
    expect(readFileSync(join(d, 'config.json'), 'utf8')).toBe('{ not json');
  });

  it('a fresh install (none of the files): stays unconfigured, nothing written', () => {
    const d = dataDir();
    expect(keepUsedAuthorityServer(d, { env: noEnv })).toEqual({ skipped: 'fresh' });
    expect(existsSync(join(d, 'config.json'))).toBe(false);
  });

  it('runs once: the second time the saved value stands', () => {
    const d = dataDir();
    vault(d);
    keepUsedAuthorityServer(d, { env: noEnv });
    expect(keepUsedAuthorityServer(d, { env: noEnv })).toEqual({ skipped: 'saved' });
  });

  it('the log line (approved wording)', () => {
    expect(keptAuthorityServerLine('https://www.suveren.ai')).toBe('Kept Authority Server https://www.suveren.ai, which this gateway already used.');
  });
});
