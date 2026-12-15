/**
 * `ConnectorsDir` is an IT policy key and nothing else: it is read from the policy file or the registry, never from
 * the environment, a flag or a saved setting. All three copies of the policy reader know it and agree.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import * as mcpServer from '../src/lib/policy';
import * as controlPlane from '../../control-plane/src/lib/policy';
// @ts-expect-error plain-ESM reader with its own type file
import * as cli from '../../../bundle/lib/policy.mjs';

const dirs: string[] = [];
const saved = { ...process.env };
function policyFile(contents: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'policy-connectors-'));
  dirs.push(dir);
  const path = join(dir, 'policy.json');
  writeFileSync(path, JSON.stringify(contents), 'utf8');
  return path;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  mcpServer._resetPolicyCacheForTests();
  controlPlane._resetPolicyCacheForTests();
  cli._resetPolicyCacheForTests?.();
  vi.restoreAllMocks();
});

const readers = [['mcp-server', mcpServer], ['control-plane', controlPlane], ['CLI and server.js (bundle/lib/policy.mjs)', cli]] as const;
const folder = resolve(tmpdir(), 'it-connectors');

describe.each(readers)('%s reads ConnectorsDir', (_name, m) => {
  it('as IT\'s policy, and locks it', () => {
    process.env.SUVEREN_POLICY_FILE = policyFile({ ConnectorsDir: folder });
    const r = m.readPolicy();
    expect(r.policy.connectorsDir).toBe(folder);
    expect([...r.locked]).toContain('connectorsDir');
  });

  it('a folder that does not exist is no error: the gateway shows it as refused', () => {
    process.env.SUVEREN_POLICY_FILE = policyFile({ ConnectorsDir: join(folder, 'nowhere-at-all') });
    expect(() => m.readPolicy()).not.toThrow();
  });

  it('refuses a path that is not a full path, and names the key', () => {
    process.env.SUVEREN_POLICY_FILE = policyFile({ ConnectorsDir: 'connectors' });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(() => m.readPolicy()).toThrow(/Invalid policy ConnectorsDir \("connectors"\).*not a full path/);
  });

  it('is not set by anything but policy', () => {
    process.env.SUVEREN_CONNECTORS_DIR = folder;
    process.env.SUVEREN_COMPANY_CONNECTORS_DIR = folder;
    process.env.SUVEREN_POLICY_FILE = policyFile({ Simulation: false });
    expect(m.readPolicy().policy.connectorsDir).toBeUndefined();
    expect(isAbsolute(folder)).toBe(true);
  });
});
