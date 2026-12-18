/**
 * The manifests answer carries `policyFileNotice` only when the MCP SERVER said so. The control plane's own reading of the policy
 * is never used for it: the page shows what the MCP server, which loads the connectors, actually did.
 */
import { it, expect, afterEach, vi } from 'vitest';
import express from 'express';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withPolicyFileNotice, createMCPRouter } from '../routes/mcp';
import { _resetPolicyCacheForTests, _setPolicyFileTrustForTests, _setSystemPolicyLocationsForTests } from '../lib/policy';

const NOTICE = { reason: 'the file is not owned by root', ignoredKeys: ['ConnectorsDir'], path: '/etc/suveren/gateway-policy.json' };
// What the MCP server answers; each test sets it. The route and the control plane's policy reader are the real ones.
let mcpAnswer: () => Promise<unknown> = async () => ({ manifests: [], companyConnectors: null });
vi.mock('../lib/mcp-bridge', async (orig) => ({ ...(await orig<typeof import('../lib/mcp-bridge')>()), getManifests: () => mcpAnswer() }));

afterEach(() => { _resetPolicyCacheForTests(); _setPolicyFileTrustForTests(null); _setSystemPolicyLocationsForTests(null); vi.restoreAllMocks(); });

/** The control plane's OWN reader sees IT's policy file as untrusted (or trusted), with a connector key in it. */
function controlPlaneReads(trust: string | null) {
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const path = join(mkdtempSync(join(tmpdir(), 'pfn-')), 'gateway-policy.json');
  writeFileSync(path, JSON.stringify({ Team: 't1', ConnectorsDir: '/x' }));
  _setSystemPolicyLocationsForTests({ file: path });
  _resetPolicyCacheForTests();
  _setPolicyFileTrustForTests(() => trust, { anyPlatform: true });
}

async function getManifestsOverHttp(): Promise<{ status: number; body: Record<string, unknown> }> {
  const app = express();
  app.use('/mcp', createMCPRouter());
  const srv = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${(srv.address() as { port: number }).port}/mcp/integrations/manifests`);
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  } finally { srv.close(); }
}

it('passes the MCP server\'s notice through and keeps the rest of the answer as it was', () => {
  const out = withPolicyFileNotice({ manifests: [1], companyConnectors: null, policyFileNotice: NOTICE }) as Record<string, unknown>;
  expect(out).toEqual({ manifests: [1], companyConnectors: null, policyFileNotice: NOTICE });
});

it('drops a notice that is not of the expected shape, and adds nothing of its own', () => {
  for (const bad of [null, 'text', { reason: 1, ignoredKeys: [], path: '/p' }, { reason: 'r', ignoredKeys: 'ConnectorsDir', path: '/p' }, { reason: 'r', ignoredKeys: [1], path: '/p' }, { reason: 'r', ignoredKeys: [] }]) {
    expect(withPolicyFileNotice({ manifests: [], policyFileNotice: bad })).toEqual({ manifests: [] });
  }
  expect(withPolicyFileNotice({ manifests: [] })).toEqual({ manifests: [] });
});

it('MCP server says untrusted, the control plane\'s own reader says trusted: the page gets the notice', async () => {
  controlPlaneReads(null);
  mcpAnswer = async () => ({ manifests: [], companyConnectors: null, policyFileNotice: NOTICE });
  const { status, body } = await getManifestsOverHttp();
  expect(status).toBe(200);
  expect(body.policyFileNotice).toEqual(NOTICE);
});

it('MCP server says nothing, the control plane\'s own reader says untrusted: the page gets no notice', async () => {
  controlPlaneReads('the file is not owned by root');
  mcpAnswer = async () => ({ manifests: [], companyConnectors: null });
  const { status, body } = await getManifestsOverHttp();
  expect(status).toBe(200);
  expect('policyFileNotice' in body).toBe(false);
});

it('MCP server unreachable: no answer, so no notice, whatever the control plane\'s own reader says', async () => {
  controlPlaneReads('the file is not owned by root');
  mcpAnswer = async () => { throw new Error('Failed to fetch manifests'); };
  const { status, body } = await getManifestsOverHttp();
  expect(status).toBe(502);
  expect('policyFileNotice' in body).toBe(false);
});
