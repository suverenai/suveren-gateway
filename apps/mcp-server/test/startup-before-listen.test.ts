/**
 * The MCP server finishes its start-up checks BEFORE it opens its port.
 *
 * What may start is decided by those checks (the source folders the environment names, the company's connectors, the
 * check of integrations.json against the manifests). A request that arrived while they ran would reach a start with nothing
 * decided yet. So the port is closed until they are done: here the check of a large profile folder under a policy takes a
 * measurable time, and no connection may succeed before the server says it is done.
 *
 * Runs the built server (dist/http.mjs, built before the tests in CI). Skipped on Windows: creating the folder is slow there.
 */
import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const DIST = resolve(__dirname, '..', 'dist', 'http.mjs');

const freePort = (): Promise<number> => new Promise((ok, fail) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => ok(port)); });
  s.on('error', fail);
});
const tryConnect = (port: number): Promise<boolean> => new Promise((ok) => {
  const c = createConnection({ port, host: '127.0.0.1' });
  c.once('connect', () => { c.destroy(); ok(true); });
  c.once('error', () => ok(false));
});

describe.skipIf(process.platform === 'win32' || !existsSync(DIST))('the port opens only after the start-up checks', () => {
  it('no connection succeeds while a large source folder is being checked under a policy', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'startup-before-listen-')));
    try {
      const big = join(root, 'profiles');
      mkdirSync(big);
      for (let d = 0; d < 50; d++) {
        const sub = join(big, `d${d}`);
        mkdirSync(sub);
        for (let f = 0; f < 800; f++) writeFileSync(join(sub, `f${f}`), '');
      }
      const policy = join(root, 'policy.json');
      writeFileSync(policy, JSON.stringify({ Simulation: false }));
      const port = await freePort();
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH, HOME: process.env.HOME,
        SUVEREN_DATA_DIR: join(root, 'data'), SUVEREN_MCP_PORT: String(port), SUVEREN_CP_PORT: String(await freePort()),
        SUVEREN_INTERNAL_SECRET: 'x'.repeat(64), SUVEREN_DISABLE_AUTO_INTEGRATIONS: '1',
        SUVEREN_POLICY_FILE: policy, SUVEREN_POLICY_REGISTRY: 'off', SUVEREN_PROFILES_DIR: big,
        SUVEREN_INSTALL_SETTINGS_FILE: join(root, 'none.json'),
      };
      const child = spawn(process.execPath, [DIST], { env, stdio: ['ignore', 'ignore', 'pipe'] });
      const started = Date.now();
      let doneAt = 0;
      let log = '';
      child.stderr!.on('data', (b) => {
        log += String(b);
        if (!doneAt && log.includes('Start-up checks done')) doneAt = Date.now();
      });
      let firstConnect = 0;
      let refusedBefore = 0;
      const deadline = Date.now() + 60_000;
      while (!firstConnect && Date.now() < deadline) {
        if (await tryConnect(port)) firstConnect = Date.now(); else if (!doneAt) refusedBefore++;
        await new Promise((r) => setTimeout(r, 10));
      }
      child.kill('SIGKILL');
      expect(firstConnect, log.slice(-600)).toBeGreaterThan(0);
      // The checks took a measurable time, the port stayed closed all through it, and it opened after the server said it was done.
      expect(doneAt, log.slice(-600)).toBeGreaterThan(0);
      expect(doneAt - started).toBeGreaterThan(200);
      expect(refusedBefore).toBeGreaterThan(10);
      expect(firstConnect).toBeGreaterThanOrEqual(doneAt - 100);
      expect(log.indexOf('Start-up checks done')).toBeLessThan(log.indexOf('HTTP server listening'));
      expect(log).toMatch(/IT has set a policy, so SUVEREN_PROFILES_DIR .* is ignored/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
