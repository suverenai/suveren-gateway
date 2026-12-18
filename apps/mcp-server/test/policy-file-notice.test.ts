/** What the MCP server puts into its /internal/manifests answer about IT's policy file (the page shows exactly this). */
import { it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { policyFileNotice } from '../src/lib/policy-file-notice';
import { _resetPolicyCacheForTests, _setPolicyFileTrustForTests, _setSystemPolicyLocationsForTests } from '../src/lib/policy';

afterEach(() => { _resetPolicyCacheForTests(); _setPolicyFileTrustForTests(null); _setSystemPolicyLocationsForTests(null); vi.restoreAllMocks(); });

function mcpReads(contents: unknown, trust: string | null) {
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const path = join(mkdtempSync(join(tmpdir(), 'mcp-pfn-')), 'gateway-policy.json');
  writeFileSync(path, JSON.stringify(contents));
  _setSystemPolicyLocationsForTests({ file: path });
  _resetPolicyCacheForTests();
  _setPolicyFileTrustForTests(() => trust, { anyPlatform: true });
  return path;
}

it('an untrusted file that held ConnectorsDir gives the notice: reason, the keys it did not use, the path', () => {
  const path = mcpReads({ Team: 't1', ConnectorsDir: '/x', ConnectorFingerprints: 'a-b=v1:sha256:' + 'a'.repeat(64) }, 'the file is not owned by root');
  expect(policyFileNotice()).toEqual({ reason: 'the file is not owned by root', ignoredKeys: ['ConnectorsDir', 'ConnectorFingerprints'], path });
});

it('nothing to say for a trusted file, or an untrusted one without the connector keys', () => {
  mcpReads({ Team: 't1', ConnectorsDir: '/x' }, null);
  expect(policyFileNotice()).toBeUndefined();
  mcpReads({ Team: 't1' }, 'the file is not owned by root');
  expect(policyFileNotice()).toBeUndefined();
});

it('a policy that cannot be read gives no notice (and does not throw)', () => {
  expect(policyFileNotice(() => { throw new Error('unreadable'); })).toBeUndefined();
});
