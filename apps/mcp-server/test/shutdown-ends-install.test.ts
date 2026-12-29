/**
 * Stopping the gateway while a connector install (npm) is still running ends that install and waits for it.
 *
 * Found in CI: the bundle smoke removed its data folder right after `stop` and failed with ENOTEMPTY / EBUSY under
 * integrations/trees/<tree>/node_modules, because npm kept writing there: the install child was not tracked, so
 * shutdown() stopped only the running connectors.
 *
 * The fake npm (fixtures/fake-npm) is told to hang: it writes its pid, then keeps writing into node_modules until killed.
 * Only the registry is replaced; the install, the lock and the shutdown are the gateway's own code.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';

const FAKE_NPM_DIR = join(import.meta.dirname, 'fixtures', 'fake-npm');
// @ts-expect-error a plain .mjs fixture without types
import { writeFakeFileList } from './fixtures/fake-npm/file-list.mjs';

let work: string; let integrations: string; let manifests: string; let locks: string; let hangFile: string;
let im: InstanceType<typeof import('../src/lib/integration-manager').IntegrationManager>;
const saved: Record<string, string | undefined> = {};

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

beforeAll(async () => {
  for (const k of ['PATH', 'SUVEREN_INTEGRATIONS_DIR', 'SUVEREN_CONNECTOR_LOCK_DIR']) saved[k] = process.env[k];
  work = mkdtempSync(join(tmpdir(), 'suveren-shutdown-install-'));
  integrations = join(work, 'integrations'); manifests = join(work, 'manifests'); locks = join(work, 'locks'); hangFile = join(work, 'npm.pid');
  for (const d of [integrations, manifests, locks]) mkdirSync(d, { recursive: true });
  writeFileSync(join(work, 'fake-npm-control.json'), JSON.stringify({ hang: hangFile }));
  process.env.PATH = `${FAKE_NPM_DIR}${delimiter}${saved.PATH ?? ''}`;
  process.env.SUVEREN_INTEGRATIONS_DIR = integrations;
  process.env.SUVEREN_CONNECTOR_LOCK_DIR = locks;
  writeFileSync(join(locks, 'package.json'), '{}');
  writeFileSync(join(locks, 'package-lock.json'), JSON.stringify({ packages: {
    '': {}, 'node_modules/@example/alpha-mcp': { version: '1.0.0', integrity: 'sha512-alpha' },
  } }));
  writeFakeFileList(locks);
  writeFileSync(join(manifests, 'alpha.json'), JSON.stringify({ id: 'alpha', name: 'alpha', version: '1', description: 'x', icon: 'x', profile: 'test-profile',
    mcp: { command: 'alpha-mcp', args: [] }, credentials: { fields: [], envMapping: {} }, oauth: null, npmPackage: '@example/alpha-mcp', npmVersion: '1.0.0',
    toolGating: { default: { executionMapping: {} }, overrides: {} } }));
  writeFileSync(join(manifests, 'index.json'), JSON.stringify({ integrations: { alpha: 'alpha.json' } }));
  const m = await import('../src/lib/integration-manager'); const l = await import('../src/lib/manifest-loader');
  l.loadManifests(manifests);
  im = new m.IntegrationManager(new Map());
});
afterAll(() => {
  // A failing run must not leave the hanging fake npm behind.
  try { process.kill(Number(readFileSync(hangFile, 'utf8')), 'SIGKILL'); } catch { /* not started, or already gone */ }
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(work, { recursive: true, force: true });
});

describe('shutdown while a connector install is running', () => {
  it('ends npm, waits for it, rejects the install and activates no tree', async () => {
    const starting = im.startIntegration({ id: 'alpha', name: 'alpha', command: 'alpha-mcp', args: [], envKeys: {}, profile: null, npmPackage: '@example/alpha-mcp', enabled: true });
    const outcome = starting.then(() => null, (e: Error) => e);
    for (let i = 0; i < 200 && !existsSync(hangFile); i++) await sleep(50);
    expect(existsSync(hangFile), 'the fake npm never started').toBe(true);
    const pid = Number(readFileSync(hangFile, 'utf8'));
    expect(alive(pid)).toBe(true);

    await im.shutdown();

    // shutdown() returned only after npm exited: nothing is writing any more.
    expect(alive(pid)).toBe(false);
    const err = await outcome;
    expect(err?.message).toMatch(/shutting down/);
    expect(im.isRunning('alpha')).toBe(false);
    expect(existsSync(join(integrations, 'current-tree.json'))).toBe(false);
    // The half-written tree was discarded by the gateway itself, before the test removes anything.
    const trees = join(integrations, 'trees');
    expect(existsSync(trees) ? readdirSync(trees) : []).toEqual([]);
    // The folder can be removed right away, and stays removed: no late write from npm recreates it.
    rmSync(integrations, { recursive: true, force: true });
    await sleep(200);
    expect(existsSync(integrations)).toBe(false);
    expect(readdirSync(work)).not.toContain('integrations');
  }, 60_000);

  it('a final shutdown (the process is ending) refuses installs that were queued behind the one it ended', async () => {
    rmSync(hangFile, { force: true });
    const cfg = { id: 'alpha', name: 'alpha', command: 'alpha-mcp', args: [] as string[], envKeys: {}, profile: null, npmPackage: '@example/alpha-mcp', enabled: true };
    // Different ids (and one repeated): the shape that queues several installs behind the install lock.
    const outcomes = ['alpha', 'a2', 'a3', 'a4', 'a5', 'alpha'].map((id) => im.startIntegration({ ...cfg, id }).then(() => null, (e: Error) => e));
    for (let i = 0; i < 200 && !existsSync(hangFile); i++) await sleep(50);
    expect(existsSync(hangFile), 'the fake npm never started').toBe(true);
    const pid = Number(readFileSync(hangFile, 'utf8'));

    await im.shutdown({ final: true });
    const results = await Promise.all(outcomes);
    expect(results.every((e) => e !== null && /shutting down/.test(e.message))).toBe(true);
    expect(alive(pid)).toBe(false);
    expect((im as unknown as { installs: Set<unknown> }).installs.size).toBe(0);
    // Nothing started npm after shutdown returned: the pid file is still the one from the first install.
    await sleep(300);
    expect(Number(readFileSync(hangFile, 'utf8'))).toBe(pid);
  }, 60_000);
});
