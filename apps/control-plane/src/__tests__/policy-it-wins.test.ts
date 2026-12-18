/**
 * IT's policy cannot be switched off by whoever starts the gateway.
 *
 * Three environment variables exist for tests only (SUVEREN_POLICY_FILE,
 * SUVEREN_POLICY_REGISTRY=off, SUVEREN_POLICY_REGISTRY_KEY). Up to gateway
 * 0.52.1 they were honoured always, so `SUVEREN_POLICY_FILE=/nowhere` undid
 * every lock IT had set. Now they count only on a machine without IT policy.
 *
 * "IT's own place" is moved to a temp file with the in-process test hook
 * `_setSystemPolicyLocationsForTests` — not an environment variable, so
 * nothing outside the process can do the same. Runs against all three copies
 * of the reader: the CLI's (bundle/lib/policy.mjs) and the control plane's
 * here; the MCP server's in apps/mcp-server/test/policy-it-wins.test.ts.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as bundle from '../../../../bundle/lib/policy.mjs';
import * as controlPlane from '../lib/policy';

const SWITCHES = ['SUVEREN_POLICY_FILE', 'SUVEREN_POLICY_REGISTRY', 'SUVEREN_POLICY_REGISTRY_KEY'] as const;
const saved = Object.fromEntries(SWITCHES.map((k) => [k, process.env[k]]));

const dirs: string[] = [];
function file(name: string, contents: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'policy-it-wins-'));
  dirs.push(dir);
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(contents), 'utf8');
  return path;
}
function absent(): string {
  const dir = mkdtempSync(join(tmpdir(), 'policy-it-wins-'));
  dirs.push(dir);
  return join(dir, 'absent.json');
}

const modules = [
  ['bundle/lib/policy.mjs (CLI, server.js)', bundle],
  ['control-plane lib/policy.ts', controlPlane],
] as const;

afterEach(() => {
  for (const [, m] of modules) { m._setSystemPolicyLocationsForTests(null); m._setPolicyFileTrustForTests(null); }
  for (const k of SWITCHES) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe.each(modules)('%s — IT policy wins over the test switches', (_name, m) => {
  it('SUVEREN_POLICY_FILE pointing nowhere does not unlock IT\'s settings', () => {
    m._setSystemPolicyLocationsForTests({ file: file('it.json', { AsUrl: 'https://as.company.internal', Simulation: false }) }); m._setPolicyFileTrustForTests(() => null); // stands for IT's protected file (the real Windows owner check: mcp-server/test/policy-file-owner-windows.test.ts)
    process.env.SUVEREN_POLICY_FILE = absent();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const r = m.readPolicy();
    expect(r.policy.asUrl).toBe('https://as.company.internal');
    expect(r.policy.simulation).toBe(false);
    expect(r.locked.has('asUrl')).toBe(true);
    expect(r.locked.has('simulation')).toBe(true);
  });

  it('SUVEREN_POLICY_FILE pointing at a file of one\'s own is ignored', () => {
    m._setSystemPolicyLocationsForTests({ file: file('it.json', { AsUrl: 'https://as.company.internal' }) }); m._setPolicyFileTrustForTests(() => null); // stands for IT's protected file (the real Windows owner check: mcp-server/test/policy-file-owner-windows.test.ts)
    process.env.SUVEREN_POLICY_FILE = file('mine.json', { AsUrl: 'https://elsewhere.example', Simulation: true });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const r = m.readPolicy();
    expect(r.policy.asUrl).toBe('https://as.company.internal');
    expect(r.policy.simulation).toBeUndefined();
    expect(r.locked.has('simulation')).toBe(false);
  });

  it('SUVEREN_POLICY_REGISTRY=off and SUVEREN_POLICY_REGISTRY_KEY do not unlock IT\'s settings', () => {
    m._setSystemPolicyLocationsForTests({ file: file('it.json', { PinTls: true }) }); m._setPolicyFileTrustForTests(() => null); // stands for IT's protected file (the real Windows owner check: mcp-server/test/policy-file-owner-windows.test.ts)
    process.env.SUVEREN_POLICY_REGISTRY = 'off';
    process.env.SUVEREN_POLICY_REGISTRY_KEY = 'SOFTWARE\\Policies\\Suveren\\Nowhere';
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const r = m.readPolicy();
    expect(r.policy.pinTls).toBe(true);
    expect(r.locked.has('pinTls')).toBe(true);
  });

  it('an empty IT policy file still counts as IT\'s: a switched file adds nothing', () => {
    m._setSystemPolicyLocationsForTests({ file: file('it.json', {}) }); m._setPolicyFileTrustForTests(() => null); // stands for IT's protected file (the real Windows owner check: mcp-server/test/policy-file-owner-windows.test.ts)
    process.env.SUVEREN_POLICY_FILE = file('mine.json', { Simulation: true });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const r = m.readPolicy();
    expect(r.locked.size).toBe(0);
  });

  it('says once on stderr that the switches are ignored', () => {
    m._setSystemPolicyLocationsForTests({ file: file('it.json', { AsUrl: 'https://as.company.internal' }) }); m._setPolicyFileTrustForTests(() => null); // stands for IT's protected file (the real Windows owner check: mcp-server/test/policy-file-owner-windows.test.ts)
    process.env.SUVEREN_POLICY_FILE = absent();
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    m.readPolicy();
    m.readPolicy();
    const lines = write.mock.calls.map((c) => String(c[0])).filter((s) => s.includes('SUVEREN_POLICY_FILE'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/IT has set a policy on this computer/);
  });

  it('without IT policy the switches still work (tests, Rehearsal, suveren-e2e)', () => {
    m._setSystemPolicyLocationsForTests({ file: absent() }); m._setPolicyFileTrustForTests(() => null); // stands for IT's protected file (the real Windows owner check: mcp-server/test/policy-file-owner-windows.test.ts)
    process.env.SUVEREN_POLICY_FILE = file('mine.json', { AsUrl: 'https://as.test.example' });
    const r = m.readPolicy();
    expect(r.policy.asUrl).toBe('https://as.test.example');
    expect(r.locked.has('asUrl')).toBe(true);
  });

  it('a broken IT policy file fails closed even when a switch points elsewhere', () => {
    const it = file('it.json', {});
    writeFileSync(it, '{ not json', 'utf8');
    m._setSystemPolicyLocationsForTests({ file: it }); m._setPolicyFileTrustForTests(() => null); // stands for IT's protected file (the real Windows owner check: mcp-server/test/policy-file-owner-windows.test.ts)
    process.env.SUVEREN_POLICY_FILE = absent();
    expect(() => m.readPolicy()).toThrow(/Could not parse policy file/);
  });
});
