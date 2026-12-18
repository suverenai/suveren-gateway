/**
 * The MCP server itself, started on its own, also ignores the environment's say over custom connectors and the
 * manifest folder where IT has set a policy (the installed gateway's server.js removes them, but this is the second wall).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { customConnectorsAllowed } from '../src/lib/registry-check';
import { manifestDir } from '../src/lib/manifest-loader';
import { _resetPolicyCacheForTests, _setPolicyFileTrustForTests, _setSystemPolicyLocationsForTests } from '../src/lib/policy';

const dirs: string[] = [];
const saved = { m: process.env.SUVEREN_MANIFESTS_DIR };
afterEach(() => {
  _setSystemPolicyLocationsForTests(null);
  _setPolicyFileTrustForTests(null);
  _resetPolicyCacheForTests();
  if (saved.m === undefined) delete process.env.SUVEREN_MANIFESTS_DIR; else process.env.SUVEREN_MANIFESTS_DIR = saved.m;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function policy(contents: unknown): void {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-policy-env-'));
  dirs.push(dir);
  const file = join(dir, 'policy.json');
  writeFileSync(file, JSON.stringify(contents));
  _setSystemPolicyLocationsForTests({ file });
  _setPolicyFileTrustForTests(() => null); // stands for IT's protected file; the real owner check is tested in policy-file-owner-windows.test.ts
  _resetPolicyCacheForTests();
}

describe('the MCP server and the environment, under IT policy', () => {
  it('without policy the switches still work', () => {
    _setSystemPolicyLocationsForTests({ file: join(tmpdir(), 'no-such-policy-file.json') });
    _resetPolicyCacheForTests();
    process.env.SUVEREN_MANIFESTS_DIR = '/x/y';
    expect(customConnectorsAllowed({ SUVEREN_ALLOW_CUSTOM_CONNECTORS: '1' })).toBe(true);
    expect(manifestDir(undefined, '/anywhere')).toBe(resolve('/x/y'));
  });
  it('with policy they do not', () => {
    policy({ Simulation: false });
    process.env.SUVEREN_MANIFESTS_DIR = '/x/y';
    expect(customConnectorsAllowed({ SUVEREN_ALLOW_CUSTOM_CONNECTORS: '1' })).toBe(false);
    expect(manifestDir(undefined, '/anywhere')).not.toBe(resolve('/x/y'));
  });
});
