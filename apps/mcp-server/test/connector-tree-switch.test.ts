/**
 * An install from the shipped lock goes into a FRESH tree and never touches the one connectors run from.
 * Made-up packages ("@example/alpha-mcp", "@example/beta-mcp", "@example/gamma-mcp") and a fake npm: only the registry is replaced.
 *
 *  - a running connector keeps its files (nothing is deleted under it: on Windows a loaded .node file could not be);
 *  - the switch is one pointer file, naming the new tree;
 *  - only the connector whose pinned version changed is restarted; the other keeps its process;
 *  - old trees are removed at the next start, when nothing runs from them.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';

const FAKE_NPM_DIR = join(import.meta.dirname, 'fixtures', 'fake-npm');
// @ts-expect-error a plain .mjs fixture without types
import { writeFakeFileList, writeFakePackage } from './fixtures/fake-npm/file-list.mjs';

let work: string; let integrations: string; let manifests: string; let locks: string;
let im: InstanceType<typeof import('../src/lib/integration-manager').IntegrationManager>;
let mods: { removeOldConnectorTrees: () => void; loadManifests: (d: string) => number };
const saved: Record<string, string | undefined> = {};

function manifest(id: string, pkg: string, version: string) {
  return { id, name: id, version: '1', description: 'x', icon: 'x', profile: 'test-profile', mcp: { command: pkg.split('/').pop()!, args: [] },
    credentials: { fields: [], envMapping: {} }, oauth: null, npmPackage: pkg, npmVersion: version, toolGating: { default: { executionMapping: {} }, overrides: {} } };
}
function writeManifests(e: Record<string, unknown>) {
  const index: Record<string, string> = {};
  for (const [id, m] of Object.entries(e)) { index[id] = `${id}.json`; writeFileSync(join(manifests, `${id}.json`), JSON.stringify(m)); }
  writeFileSync(join(manifests, 'index.json'), JSON.stringify({ integrations: index }));
}
function preInstall(pkg: string, version: string) {
  const dir = join(integrations, 'node_modules', ...pkg.split('/')); const bin = join(integrations, 'node_modules', '.bin');
  mkdirSync(dir, { recursive: true }); mkdirSync(bin, { recursive: true });
  // As the fake npm installs it, so the enforced file check (shipped-files.ts) passes on the tree in use.
  writeFakePackage(integrations, pkg, version);
  // npm's record of what it installed, as every npm install writes it.
  const recordPath = join(integrations, 'node_modules', '.package-lock.json');
  const record = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, 'utf8')) as { packages: Record<string, unknown> } : { packages: {} };
  record.packages[`node_modules/${pkg}`] = lockEntry(version);
  writeFileSync(recordPath, JSON.stringify(record));
}
// Started by the package's own bin, as a shipped connector is (through the loader, connector-runner.ts).
const cfg = (id: string, pkg: string) => ({ id, name: id, command: pkg.split('/').pop()!, args: [] as string[], envKeys: {}, profile: null, npmPackage: pkg, enabled: true });
const lockEntry = (version: string) => ({ version, integrity: 'sha512-fixture' });

beforeAll(async () => {
  for (const k of ['PATH', 'SUVEREN_INTEGRATIONS_DIR', 'SUVEREN_CONNECTOR_LOCK_DIR']) saved[k] = process.env[k];
  work = mkdtempSync(join(tmpdir(), 'suveren-tree-'));
  integrations = join(work, 'integrations'); manifests = join(work, 'manifests'); locks = join(work, 'locks');
  for (const d of [integrations, manifests, locks]) mkdirSync(d, { recursive: true });
  writeFileSync(join(work, 'fake-npm-control.json'), JSON.stringify({ log: join(work, 'npm.log') }));
  process.env.PATH = `${FAKE_NPM_DIR}${delimiter}${saved.PATH ?? ''}`;
  process.env.SUVEREN_INTEGRATIONS_DIR = integrations;
  process.env.SUVEREN_CONNECTOR_LOCK_DIR = locks;
  // The lock the connectors in use were installed from: alpha 1.0.0, beta 1.0.0.
  writeFileSync(join(locks, 'package.json'), '{}');
  writeFileSync(join(locks, 'package-lock.json'), JSON.stringify({ packages: {
    '': {}, 'node_modules/@example/alpha-mcp': lockEntry('1.0.0'), 'node_modules/@example/beta-mcp': lockEntry('1.0.0') } }));
  writeFakeFileList(locks);
  // Connectors in use today (an older install, no pointer file): alpha 1.0.0, beta 1.0.0.
  preInstall('@example/alpha-mcp', '1.0.0'); preInstall('@example/beta-mcp', '1.0.0');
  writeManifests({ alpha: manifest('alpha', '@example/alpha-mcp', '1.0.0'), beta: manifest('beta', '@example/beta-mcp', '1.0.0'), gamma: manifest('gamma', '@example/gamma-mcp', '1.0.0') });
  const m = await import('../src/lib/integration-manager'); const l = await import('../src/lib/manifest-loader');
  mods = { removeOldConnectorTrees: m.removeOldConnectorTrees, loadManifests: l.loadManifests };
  mods.loadManifests(manifests);
  im = new m.IntegrationManager(new Map());
});
afterAll(async () => {
  await im.shutdown();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(work, { recursive: true, force: true });
});

describe('an install switches to a new tree under running connectors', () => {
  it('leaves the running tree alone, switches by pointer, restarts only the connector whose version changed', async () => {
    await im.startIntegration(cfg('alpha', '@example/alpha-mcp'));
    await im.startIntegration(cfg('beta', '@example/beta-mcp'));
    expect(im.isRunning('alpha') && im.isRunning('beta')).toBe(true);
    const betaBefore = (im as unknown as { running: Map<string, { transport: unknown }> }).running.get('beta')!.transport;
    const alphaBefore = (im as unknown as { running: Map<string, { transport: unknown }> }).running.get('alpha')!.transport;

    // A gateway update: the shipped lock now holds alpha 2.0.0, beta 1.0.0, gamma 1.0.0, and alpha's pin moves to 2.0.0;
    // starting gamma (not installed) installs a new tree.
    writeFileSync(join(locks, 'package-lock.json'), JSON.stringify({ packages: {
      '': {}, 'node_modules/@example/alpha-mcp': lockEntry('2.0.0'), 'node_modules/@example/beta-mcp': lockEntry('1.0.0'), 'node_modules/@example/gamma-mcp': lockEntry('1.0.0') } }));
  writeFakeFileList(locks);
    writeManifests({ alpha: manifest('alpha', '@example/alpha-mcp', '2.0.0'), beta: manifest('beta', '@example/beta-mcp', '1.0.0'), gamma: manifest('gamma', '@example/gamma-mcp', '1.0.0') });
    mods.loadManifests(manifests);
    await im.startIntegration(cfg('gamma', '@example/gamma-mcp'));
    await new Promise((r) => setTimeout(r, 1500)); // the restart of changed connectors runs after the switch

    // Nothing was deleted under the running connectors.
    expect(existsSync(join(integrations, 'node_modules', '@example', 'beta-mcp', 'index.js'))).toBe(true);
    expect(existsSync(join(integrations, 'node_modules', '@example', 'alpha-mcp', 'index.js'))).toBe(true);
    // One pointer names the new tree, and it holds all three.
    const pointer = JSON.parse(readFileSync(join(integrations, 'current-tree.json'), 'utf8')) as { name: string };
    const tree = join(integrations, 'trees', pointer.name, 'node_modules', '@example');
    expect(JSON.parse(readFileSync(join(tree, 'alpha-mcp', 'package.json'), 'utf8')).version).toBe('2.0.0');
    expect(existsSync(join(tree, 'gamma-mcp', 'package.json'))).toBe(true);
    // beta (version unchanged) kept its process; alpha (1.0.0 -> 2.0.0) was restarted; gamma runs.
    const running = (im as unknown as { running: Map<string, { transport: unknown }> }).running;
    expect(running.get('beta')!.transport).toBe(betaBefore);
    expect(running.get('alpha')!.transport).not.toBe(alphaBefore);
    expect(im.isRunning('gamma') && im.isRunning('alpha') && im.isRunning('beta')).toBe(true);
  }, 60_000);

  it('removes the replaced tree only at the next start', async () => {
    const before = JSON.parse(readFileSync(join(integrations, 'current-tree.json'), 'utf8')) as { name: string };
    mkdirSync(join(integrations, 'trees', 'tOLDTREE1', 'node_modules'), { recursive: true });
    await im.shutdown();
    mods.removeOldConnectorTrees();
    expect(existsSync(join(integrations, 'trees', 'tOLDTREE1'))).toBe(false);
    expect(existsSync(join(integrations, 'trees', before.name, 'node_modules'))).toBe(true);
  });
});
