/** The manifests answer carries policyFileNotice only when an untrusted policy file held a key that was not used. */
import { it, expect, afterEach, vi } from 'vitest';
import express from 'express';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withPolicyFileNotice, createMCPRouter } from '../routes/mcp';
import { _resetPolicyCacheForTests, _setPolicyFileTrustForTests, _setSystemPolicyLocationsForTests } from '../lib/policy';

// The MCP server is the boundary: it answers with its own manifests. The route and the policy reader are the real ones.
vi.mock('../lib/mcp-bridge', async (orig) => ({ ...(await orig<typeof import('../lib/mcp-bridge')>()), getManifests: async () => ({ manifests: [], companyConnectors: null }) }));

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

async function getManifestsOverHttp(): Promise<Record<string, unknown>> {
  const app = express();
  app.use('/mcp', createMCPRouter());
  const srv = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${(srv.address() as { port: number }).port}/mcp/integrations/manifests`);
    expect(res.status).toBe(200);
    return await res.json() as Record<string, unknown>;
  } finally { srv.close(); }
}

it('GET /mcp/integrations/manifests carries policyFileNotice for an untrusted file with ConnectorsDir, and only then', async () => {
  setup({ Team: 't1', ConnectorsDir: '/x' }, 'the file is not owned by root');
  const withNotice = await getManifestsOverHttp();
  expect(withNotice.manifests).toEqual([]);
  expect(withNotice.policyFileNotice).toMatchObject({ reason: 'the file is not owned by root', ignoredKeys: ['ConnectorsDir'] });
  setup({ Team: 't1', ConnectorsDir: '/x' }, null);
  expect('policyFileNotice' in await getManifestsOverHttp()).toBe(false);
});
