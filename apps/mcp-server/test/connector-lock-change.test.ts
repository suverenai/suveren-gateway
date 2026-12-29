/**
 * A gateway update that changes only a package BELOW a connector in the shipped lock (a patched dependency, the connector's
 * own version unchanged) reinstalls that connector from the new lock at its next start. Found in the 0.57.0 release
 * candidate: after 0.56.0 → 0.57.0 the records, crm and erp connectors kept uuid 10.0.0 although the lock ships 11.1.1,
 * because only the connector's own version was compared.
 *
 * Made-up packages ("@example/alpha-mcp" loads "@example/dep"; "@example/beta-mcp" loads nothing; "@example/gamma-mcp"
 * loads "@example/dep" too) and a fake npm that installs exactly the lock and writes npm's record of it: only the registry
 * is replaced, the decision is the gateway's own code.
 *
 *  - the first connector that starts after the lock changed reinstalls the whole tree from it (an install from the lock
 *    installs all of it); the others start from that tree without another install;
 *  - a second start does not install again;
 *  - a reinstall that fails (no network) starts the connector from the tree in use while the shipped-file check only reports;
 *  - a running connector whose closure changed in a new tree is restarted from it; one whose closure did not keeps its process.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';

const FAKE_NPM_DIR = join(import.meta.dirname, 'fixtures', 'fake-npm');
// @ts-expect-error a plain .mjs fixture without types
import { writeFakeFileList } from './fixtures/fake-npm/file-list.mjs';

let work: string; let integrations: string; let manifests: string; let locks: string; let npmLog: string;
let im: InstanceType<typeof import('../src/lib/integration-manager').IntegrationManager>;
const saved: Record<string, string | undefined> = {};

function manifest(id: string, pkg: string, version: string) {
  return { id, name: id, version: '1', description: 'x', icon: 'x', profile: 'test-profile', mcp: { command: pkg.split('/').pop()!, args: [] },
    credentials: { fields: [], envMapping: {} }, oauth: null, npmPackage: pkg, npmVersion: version, toolGating: { default: { executionMapping: {} }, overrides: {} } };
}
// Started by the package's own bin, as a shipped connector is (through the loader, connector-runner.ts).
const cfg = (id: string, pkg: string) => ({ id, name: id, command: pkg.split('/').pop()!, args: [] as string[], envKeys: {}, profile: null, npmPackage: pkg, enabled: true });

/** The shipped lock, with `@example/dep` at `depVersion`; the connectors' own versions never change. */
function shipLock(depVersion: string) {
  writeFileSync(join(locks, 'package-lock.json'), JSON.stringify({ packages: {
    '': {},
    'node_modules/@example/alpha-mcp': { version: '1.0.0', integrity: 'sha512-alpha', dependencies: { '@example/dep': '*' } },
    'node_modules/@example/beta-mcp': { version: '1.0.0', integrity: 'sha512-beta' },
    'node_modules/@example/gamma-mcp': { version: '1.0.0', integrity: 'sha512-gamma', dependencies: { '@example/dep': '*' } },
    'node_modules/@example/dep': { version: depVersion, integrity: `sha512-dep-${depVersion}` },
  } }));  writeFakeFileList(locks); // the file check is enforced (shipped-files.ts): the list matches what the fake npm installs
}
const installs = (): number => (existsSync(npmLog) ? readFileSync(npmLog, 'utf8').split('\n').filter((l) => l === 'ci').length : 0);
const activeTree = (): string => join(integrations, 'trees', (JSON.parse(readFileSync(join(integrations, 'current-tree.json'), 'utf8')) as { name: string }).name);
const installedDep = (): string => (JSON.parse(readFileSync(join(activeTree(), 'node_modules', '@example', 'dep', 'package.json'), 'utf8')) as { version: string }).version;
const transportOf = (id: string): unknown => (im as unknown as { running: Map<string, { transport: unknown }> }).running.get(id)?.transport;

beforeAll(async () => {
  for (const k of ['PATH', 'SUVEREN_INTEGRATIONS_DIR', 'SUVEREN_CONNECTOR_LOCK_DIR']) saved[k] = process.env[k];
  work = mkdtempSync(join(tmpdir(), 'suveren-lockchange-'));
  integrations = join(work, 'integrations'); manifests = join(work, 'manifests'); locks = join(work, 'locks'); npmLog = join(work, 'npm.log');
  for (const d of [integrations, manifests, locks]) mkdirSync(d, { recursive: true });
  writeFileSync(join(work, 'fake-npm-control.json'), JSON.stringify({ log: npmLog }));
  process.env.PATH = `${FAKE_NPM_DIR}${delimiter}${saved.PATH ?? ''}`;
  process.env.SUVEREN_INTEGRATIONS_DIR = integrations;
  process.env.SUVEREN_CONNECTOR_LOCK_DIR = locks;
  writeFileSync(join(locks, 'package.json'), '{}');
  shipLock('1.0.0');
  const index: Record<string, string> = {};
  for (const [id, pkg] of [['alpha', '@example/alpha-mcp'], ['beta', '@example/beta-mcp'], ['gamma', '@example/gamma-mcp']]) {
    index[id] = `${id}.json`;
    writeFileSync(join(manifests, `${id}.json`), JSON.stringify(manifest(id, pkg, '1.0.0')));
  }
  writeFileSync(join(manifests, 'index.json'), JSON.stringify({ integrations: index }));
  const m = await import('../src/lib/integration-manager'); const l = await import('../src/lib/manifest-loader');
  l.loadManifests(manifests);
  im = new m.IntegrationManager(new Map());
});
afterAll(async () => {
  await im.shutdown();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(work, { recursive: true, force: true });
});

describe('a change in the shipped lock below a connector reaches installs that already have the connector', () => {
  it('first install from the lock; a second start installs nothing', async () => {
    await im.startIntegration(cfg('alpha', '@example/alpha-mcp'));
    expect(installs()).toBe(1);
    expect(installedDep()).toBe('1.0.0');
    await im.stopIntegration('alpha');
    await im.startIntegration(cfg('alpha', '@example/alpha-mcp'));
    await im.startIntegration(cfg('beta', '@example/beta-mcp'));
    expect(installs()).toBe(1);
    expect(im.isRunning('alpha') && im.isRunning('beta')).toBe(true);
  }, 60_000);

  it('no network after an update to dep 2.0.0: the reinstall fails and the connector does not start (the tree in use is not the shipped lock any more)', async () => {
    await im.shutdown();
    shipLock('2.0.0');
    writeFileSync(join(work, 'fake-npm-control.json'), JSON.stringify({ log: npmLog, fail: true }));
    try {
      // Enforced file check (shipped-files.ts): dep 1.0.0 is no longer what this gateway ships, so the old tree would be
      // refused anyway; the failed install is the reason given. The tree in use is left as it was.
      await expect(im.startIntegration(cfg('alpha', '@example/alpha-mcp'))).rejects.toThrow(/Failed to install/);
      expect(im.isRunning('alpha')).toBe(false);
      expect(installedDep()).toBe('1.0.0');
    } finally {
      writeFileSync(join(work, 'fake-npm-control.json'), JSON.stringify({ log: npmLog }));
    }
    await im.shutdown();
  }, 60_000);

  it('the gateway ships dep 2.0.0 (alpha still 1.0.0): the first start reinstalls the tree once, then nothing more', async () => {
    const before = installs();
    await im.startIntegration(cfg('beta', '@example/beta-mcp'));
    expect(installs()).toBe(before + 1);
    expect(installedDep()).toBe('2.0.0');
    await im.startIntegration(cfg('alpha', '@example/alpha-mcp'));
    expect(installs()).toBe(before + 1);
    expect(im.isRunning('alpha') && im.isRunning('beta')).toBe(true);

    // Every later start: the tree is the lock, nothing is installed again.
    await im.stopIntegration('alpha');
    await im.startIntegration(cfg('alpha', '@example/alpha-mcp'));
    await im.startIntegration(cfg('gamma', '@example/gamma-mcp'));
    expect(installs()).toBe(before + 1);
  }, 60_000);

  it('a new tree restarts the running connector whose closure changed, and leaves the other running', async () => {
    const alphaBefore = transportOf('alpha'); const betaBefore = transportOf('beta');
    expect(alphaBefore && betaBefore).toBeTruthy();
    await im.stopIntegration('gamma');
    const before = installs();
    shipLock('3.0.0');
    await im.startIntegration(cfg('gamma', '@example/gamma-mcp'));
    expect(installs()).toBe(before + 1);
    expect(installedDep()).toBe('3.0.0');
    for (let i = 0; i < 100 && (transportOf('alpha') === alphaBefore || !im.isRunning('alpha')); i++) await new Promise((r) => setTimeout(r, 100));
    expect(transportOf('alpha')).not.toBe(alphaBefore);
    expect(transportOf('beta')).toBe(betaBefore);
    expect(im.isRunning('alpha') && im.isRunning('beta') && im.isRunning('gamma')).toBe(true);
    expect(installs()).toBe(before + 1); // the restart did not install again
  }, 60_000);
});
