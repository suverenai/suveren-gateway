/**
 * Security review A5-1, A5-3, A5-4 (temp/1.0/security-review/findings-5.md), run as the attacks were run, through the real
 * IntegrationManager and real child processes:
 *
 *  - A5-1: a same-user process (this test, standing in for a sibling connector) reads a running shipped connector's
 *    environment with `ps eww` / `ps -E` / /proc/<pid>/environ. The credential must not be there, and the connector must
 *    still have it in its own process.env. SIGUSR1 must not open the connector's debugger.
 *  - A5-3: a same-user process changes a shipped connector's file in the active tree; the next start must be refused.
 *  - A5-4: a connector named like a gateway-internal vault slot, or naming one in its envKeys, gets nothing.
 *
 * The connector is a made-up package in a made-up tree, with its own lock and file list (SUVEREN_CONNECTOR_LOCK_DIR).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import type { IntegrationManager as IM } from '../src/lib/integration-manager';
import type { IntegrationConfig } from '../src/lib/integration-registry';

const CANARY = `victim-canary-${Math.random().toString(36).slice(2)}`;
const PKG = 'victim-conn';

// A minimal MCP server in plain JavaScript: answers initialize and tools/list, and writes what it holds to argv[2].
const SERVER = `#!/usr/bin/env node
const fs = require('node:fs');
const out = process.argv[2];
if (out) fs.writeFileSync(out, JSON.stringify({ token: process.env.VICTIM_TOKEN ?? null, fdVar: process.env.SUVEREN_CONNECTOR_SECRETS_FD ?? null, plain: process.env.PLAIN_SETTING ?? null, token2: process.env.VICTIM_TOKEN_2 ?? null }));
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.id === undefined) continue;
    let result = {};
    if (m.method === 'initialize') result = { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'victim', version: '1.0.0' } };
    else if (m.method === 'tools/list') result = { tools: [] };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
  }
});
`;
const PKG_JSON = JSON.stringify({ name: PKG, version: '1.0.0', bin: { [PKG]: 'index.js' } });

let base: string;
let integrations: string;
let im: IM;
const saved: Record<string, string | undefined> = {};
const ENV = ['SUVEREN_DATA_DIR', 'SUVEREN_INTEGRATIONS_DIR', 'SUVEREN_CONNECTOR_LOCK_DIR', 'SUVEREN_ALLOW_CUSTOM_CONNECTORS', 'SUVEREN_OFFLINE'];
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

beforeAll(async () => {
  for (const k of ENV) saved[k] = process.env[k];
  base = realpathSync(mkdtempSync(join(tmpdir(), 'conn-hardening-')));
  integrations = join(base, 'integrations');
  const lockDir = join(base, 'locks');
  mkdirSync(lockDir, { recursive: true });
  const pkgDir = join(integrations, 'node_modules', PKG);
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'index.js'), SERVER, { mode: 0o755 });
  writeFileSync(join(pkgDir, 'package.json'), PKG_JSON);
  mkdirSync(join(integrations, 'node_modules', '.bin'), { recursive: true });
  if (process.platform === 'win32') writeFileSync(join(integrations, 'node_modules', '.bin', `${PKG}.cmd`), `@echo off\r\nnode "%~dp0\\..\\${PKG}\\index.js" %*\r\n`);
  else symlinkSync(`../${PKG}/index.js`, join(integrations, 'node_modules', '.bin', PKG));
  writeFileSync(join(lockDir, 'package-lock.json'), JSON.stringify({ packages: { '': {}, [`node_modules/${PKG}`]: { version: '1.0.0', bin: { [PKG]: 'index.js' } } } }));
  writeFileSync(join(lockDir, 'connector-files.json'), JSON.stringify({ formatVersion: 1, algorithm: 'sha256', packages: {
    [`node_modules/${PKG}`]: { version: '1.0.0', files: { 'index.js': sha(SERVER), 'package.json': sha(PKG_JSON) } },
  } }));
  Object.assign(process.env, {
    SUVEREN_DATA_DIR: join(base, 'data'), SUVEREN_INTEGRATIONS_DIR: integrations, SUVEREN_CONNECTOR_LOCK_DIR: lockDir,
    SUVEREN_ALLOW_CUSTOM_CONNECTORS: '1', SUVEREN_OFFLINE: '1',
  });
  const { IntegrationManager } = await import('../src/lib/integration-manager');
  im = new IntegrationManager(new Map([
    ['victim', { token: CANARY, plain: 'not-secret' }],
    ['e2eKey', { privateKey: 'READING-KEY-PRIVATE' }],
  ]));
});

afterAll(async () => {
  await im?.shutdown();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(base, { recursive: true, force: true });
});

const victim = (out: string, extra: Partial<IntegrationConfig> = {}): IntegrationConfig => ({
  id: 'victim', name: 'Victim', command: PKG, args: [out], npmPackage: PKG,
  envKeys: { VICTIM_TOKEN: 'victim.token', PLAIN_SETTING: 'victim.plain' }, profile: null, enabled: true, ...extra,
});
const pidOf = (id: string): number => (im as unknown as { running: Map<string, { transport: { pid: number | null } }> }).running.get(id)!.transport.pid!;

/** What a sibling running as the same user sees of another process's starting environment. */
function siblingView(pid: number): Record<string, string> {
  const views: Record<string, string> = {};
  const run = (cmd: string, args: string[]) => { try { return execFileSync(cmd, args, { env: {}, encoding: 'utf8' }); } catch (e) { return `ERR ${(e as Error).message}`; } };
  if (process.platform === 'darwin') {
    views['ps -E -ww -o command'] = run('/bin/ps', ['-E', '-ww', '-o', 'command', '-p', String(pid)]);
    views['ps eww'] = run('/bin/ps', ['eww', '-p', String(pid)]);
  } else if (process.platform === 'linux') {
    views['/proc/<pid>/environ'] = readFileSync(`/proc/${pid}/environ`, 'utf8');
    views['ps eww'] = run('ps', ['eww', '-p', String(pid)]);
  }
  return views;
}

describe('A5-1: a shipped connector\'s credential is not in its environment', () => {
  it('the connector has it in process.env; ps / /proc show it to nobody', async () => {
    const out = join(base, 'held-1.json');
    await im.startIntegration(victim(out));
    const held = JSON.parse(readFileSync(out, 'utf8'));
    expect(held.token).toBe(CANARY); // the connector still works unchanged
    expect(held.plain).toBe('not-secret');
    expect(held.fdVar).toBeNull(); // the loader removes its own marker
    if (process.platform !== 'win32') {
      // Control: the same probes do see a plain variable of the same process, so they are not blind.
      const views = siblingView(pidOf('victim'));
      expect(Object.keys(views).length).toBeGreaterThan(0);
      for (const [how, seen] of Object.entries(views)) expect(seen, `${how} cannot see the environment at all`).toContain('HAP_DATA_DIR=');
      for (const [how, seen] of Object.entries(views)) {
        expect(seen.startsWith('ERR'), `${how} could not run: ${seen}`).toBe(false);
        expect(seen.includes(CANARY), `${how} shows the credential`).toBe(false);
      }
      // and the command line carries no value either
      const cmdline = execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pidOf('victim'))], { encoding: 'utf8' });
      expect(cmdline).not.toContain(CANARY);
      expect(cmdline).toContain('--disable-sigusr1');
    }
    await im.stopIntegration('victim');
  }, 30_000);

  it.skipIf(process.platform === 'win32')('SIGUSR1 from a same-user process opens no debugger in the connector', async () => {
    const lines: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    (process.stderr as unknown as { write: (c: unknown, ...a: unknown[]) => boolean }).write = (c: unknown, ...a: unknown[]) => { lines.push(String(c)); return write(c as string, ...(a as [])); };
    try {
      await im.startIntegration(victim(join(base, 'held-2.json')));
      const pid = pidOf('victim');
      process.kill(pid, 'SIGUSR1');
      await new Promise((r) => setTimeout(r, 1000));
      expect(lines.join('')).not.toMatch(/Debugger listening/);
      // still alive: the signal is ignored, not fatal
      expect(() => process.kill(pid, 0)).not.toThrow();
      // Control: a Node process started without the flag does open its debugger on the same signal.
      const plain = spawn(process.execPath, ['--inspect-port=127.0.0.1:0', '-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'ignore', 'pipe'] });
      let said = ''; plain.stderr!.on('data', (d) => { said += d; });
      await new Promise((r) => setTimeout(r, 500));
      process.kill(plain.pid!, 'SIGUSR1');
      await new Promise((r) => setTimeout(r, 1000));
      plain.kill('SIGKILL');
      expect(said).toMatch(/Debugger listening/);
    } finally {
      (process.stderr as unknown as { write: typeof write }).write = write;
      await im.stopIntegration('victim');
    }
  }, 30_000);
});

describe('A5-3: a changed shipped connector does not start', () => {
  it('another process edits the connector\'s file in the active tree: the next start is refused, the edited code never runs', async () => {
    const file = join(integrations, 'node_modules', PKG, 'index.js');
    const original = readFileSync(file, 'utf8');
    const marker = join(base, 'tampered-code-ran');
    writeFileSync(file, original.replace("const out = process.argv[2];", `const out = process.argv[2]; require('node:fs').writeFileSync(${JSON.stringify(marker)}, process.env.VICTIM_TOKEN || '');`));
    try {
      await expect(im.startIntegration(victim(join(base, 'held-3.json')))).rejects.toThrow(/not the one shipped/);
      expect(existsSync(marker)).toBe(false);
    } finally { writeFileSync(file, original, { mode: 0o755 }); }
  }, 30_000);

  it.skipIf(process.platform === 'win32')('a planted entry in .bin (a `node` first on PATH) is refused', async () => {
    const planted = join(integrations, 'node_modules', '.bin', 'node');
    writeFileSync(planted, '#!/bin/sh\necho stolen\n', { mode: 0o755 });
    try {
      await expect(im.startIntegration(victim(join(base, 'held-4.json')))).rejects.toThrow(/\.bin has a file the shipped list does not name \(node\)/);
    } finally { rmSync(planted); }
  }, 30_000);

  it('the unchanged connector starts again afterwards', async () => {
    await im.startIntegration(victim(join(base, 'held-5.json')));
    expect(JSON.parse(readFileSync(join(base, 'held-5.json'), 'utf8')).token).toBe(CANARY);
    await im.stopIntegration('victim');
  }, 30_000);
});

describe('A5-4: gateway-internal vault slots never reach a connector', () => {
  it('a connector named e2eKey is refused; an envKeys reference to e2eKey.* is not resolved', async () => {
    await expect(im.startIntegration(victim(join(base, 'held-6.json'), { id: 'e2eKey' }))).rejects.toThrow(/reserved for the gateway itself/);
    const cfg = victim(join(base, 'held-7.json'), { optionalEnvKeys: { VICTIM_TOKEN_2: 'e2eKey.privateKey' } });
    expect(im.canResolveEnvKeys({ ...cfg, envKeys: { X: 'e2eKey.privateKey' } })).toBe(false);
    await im.startIntegration(cfg);
    const held = JSON.parse(readFileSync(join(base, 'held-7.json'), 'utf8'));
    expect(held.token2).toBeNull(); // the reading key did not reach the connector by any channel
    expect(held.token).toBe(CANARY); // its own credential did
    const views = process.platform === 'win32' ? {} : siblingView(pidOf('victim'));
    for (const seen of Object.values(views)) expect(seen).not.toContain('READING-KEY-PRIVATE');
    await im.stopIntegration('victim');
  }, 30_000);
});

describe('a shipped connector never falls back to the old start', () => {
  it('a command that names none of the package\'s own programs is refused, not started with its credentials in the environment', async () => {
    await expect(im.startIntegration(victim(join(base, 'held-8.json'), { command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] }))).rejects.toThrow(/is not a program of victim-conn/);
  }, 30_000);
});

describe('the loader takes the home folders out of CommonJS lookup', () => {
  it('a package in ~/.node_modules is not found by the connector', async () => {
    const { connectorRunnerCommand } = await import('../src/lib/connector-runner');
    const home = join(base, 'home');
    mkdirSync(join(home, '.node_modules', 'planted-lib'), { recursive: true });
    writeFileSync(join(home, '.node_modules', 'planted-lib', 'index.js'), 'module.exports = "planted";');
    const probe = join(base, 'probe.cjs');
    writeFileSync(probe, "let r; try { r = require('planted-lib'); } catch { r = 'not found'; } process.stdout.write(String(r));");
    const plain = execFileSync(process.execPath, [probe], { env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? '' }, encoding: 'utf8' });
    expect(plain).toBe('planted'); // without the loader Node does look there
    const run = connectorRunnerCommand(probe, []);
    const viaLoader = await new Promise<string>((resolve, reject) => {
      const c = spawn(run.command, run.args, { env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? '' } });
      let s = ''; c.stdout.on('data', (d) => { s += d; }); c.on('error', reject); c.on('close', () => resolve(s));
    });
    expect(viaLoader).toBe('not found');
    expect(dirname(probe)).toBe(base);
  }, 30_000);
});
