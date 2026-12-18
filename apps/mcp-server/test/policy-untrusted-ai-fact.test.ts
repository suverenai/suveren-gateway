/**
 * What the AI is told when IT's policy file was not trusted and named the company connectors folder: ONE fact through
 * list-authorizations, never the reason or the path. Real policy reader, real handler.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listAuthorizationsHandler } from '../src/tools/authorizations';
import { _resetPolicyCacheForTests, _setPolicyFileTrustForTests, _setSystemPolicyLocationsForTests } from '../src/lib/policy';
import type { SharedState } from '../src/lib/shared-state';

const FACT = "The company's own connectors are not available. The company's IT has to fix that; nothing the person can do here helps.";

afterEach(() => { _resetPolicyCacheForTests(); _setPolicyFileTrustForTests(null); _setSystemPolicyLocationsForTests(null); vi.restoreAllMocks(); });

function policy(contents: unknown, trust: string | null): string {
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const path = join(mkdtempSync(join(tmpdir(), 'pua-')), 'gateway-policy.json');
  writeFileSync(path, JSON.stringify(contents));
  _setSystemPolicyLocationsForTests({ file: path });
  _resetPolicyCacheForTests();
  _setPolicyFileTrustForTests(() => trust, { anyPlatform: true });
  return path;
}

const state = {
  getEnrichedAuthorizations: () => [],
  spClient: { isUnlocked: () => true },
  cache: { getAllAuthorizations: () => [], getAuthorization: () => null, getPublicKey: async () => 'k', getPendingAttestations: async () => [], syncAuthorization: async () => null, cacheAuthorization: () => {} },
} as unknown as SharedState;

describe('list-authorizations and an untrusted policy file', () => {
  it('gives the AI the one fact, without reason or path', async () => {
    const path = policy({ ConnectorsDir: '/opt/c' }, 'the file is not owned by root');
    const text = (await listAuthorizationsHandler(state)()).content[0].text;
    expect(text).toContain(FACT);
    expect(text).not.toContain('not owned by root');
    expect(text).not.toContain(path);
  });
  it('says nothing for a trusted file, or an untrusted one without ConnectorsDir', async () => {
    policy({ ConnectorsDir: '/opt/c' }, null);
    expect((await listAuthorizationsHandler(state)()).content[0].text).not.toContain(FACT);
    policy({ Team: 't1' }, 'the file is not owned by root');
    expect((await listAuthorizationsHandler(state)()).content[0].text).not.toContain(FACT);
  });
});
