/** The manifests answer carries policyFileNotice only when an untrusted policy file held a key that was not used. */
import { it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withPolicyFileNotice } from '../routes/mcp';
import { _resetPolicyCacheForTests, _setPolicyFileTrustForTests, _setSystemPolicyLocationsForTests } from '../lib/policy';

afterEach(() => { _resetPolicyCacheForTests(); _setPolicyFileTrustForTests(null); _setSystemPolicyLocationsForTests(null); vi.restoreAllMocks(); });

function setup(contents: unknown, trust: string | null) {
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const path = join(mkdtempSync(join(tmpdir(), 'pfn-')), 'gateway-policy.json');
  writeFileSync(path, JSON.stringify(contents));
  _setSystemPolicyLocationsForTests({ file: path });
  _resetPolicyCacheForTests();
  _setPolicyFileTrustForTests(() => trust, { anyPlatform: true });
}

it('adds the notice, keeping the rest of the answer as it was', () => {
  setup({ Team: 't1', ConnectorsDir: '/x' }, 'the file is not owned by root');
  const out = withPolicyFileNotice({ manifests: [1], companyConnectors: null }) as Record<string, unknown>;
  expect(out.manifests).toEqual([1]);
  expect(out.companyConnectors).toBeNull();
  expect(out.policyFileNotice).toMatchObject({ reason: 'the file is not owned by root', ignoredKeys: ['ConnectorsDir'], path: expect.stringMatching(/gateway-policy\.json$/) });
});

it('adds nothing for a trusted file, or an untrusted file without the connector keys', () => {
  setup({ Team: 't1', ConnectorsDir: '/x' }, null);
  expect(withPolicyFileNotice({ manifests: [] })).toEqual({ manifests: [] });
  setup({ Team: 't1' }, 'the file is not owned by root');
  expect(withPolicyFileNotice({ manifests: [] })).toEqual({ manifests: [] });
});
