/**
 * The REAL bundle/server.js, started under an IT policy from an install folder that belongs to the person (a per-user
 * install), still loads its own profiles, manifests and guides.
 *
 * It is a regression test for a gateway that, under any policy, treated its own user-owned install folders as untrusted
 * and started with no profiles at all. Runs where the bundle has been built (`node bundle/build.mjs`, then
 * `npm install` in bundle/dist); skipped otherwise. The CI smoke job (.github/workflows/bundle-smoke.yml) runs the same
 * check on Linux, macOS and Windows against the packed install.
 */
import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SERVER = resolve(__dirname, '..', '..', '..', 'bundle', 'dist', 'server.js');
const freePort = (): Promise<number> => new Promise((ok, fail) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => ok(port)); });
  s.on('error', fail);
});

describe.skipIf(!existsSync(SERVER) || !existsSync(join(SERVER, '..', 'node_modules')))('bundle/server.js under an IT policy, user-owned install', () => {
  it('loads profiles, manifests and guides from its own install', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bundle-under-policy-')));
    try {
      const policy = join(root, 'policy.json');
      writeFileSync(policy, JSON.stringify({ AsUrl: 'https://as.example.com' })); // one key is enough to be "under policy"
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH, HOME: process.env.HOME,
        SUVEREN_DATA_DIR: join(root, 'data'), SUVEREN_CP_PORT: String(await freePort()), SUVEREN_MCP_PORT: String(await freePort()),
        SUVEREN_POLICY_FILE: policy, SUVEREN_POLICY_REGISTRY: 'off', SUVEREN_INSTALL_SETTINGS_FILE: join(root, 'none.json'),
        SUVEREN_DISABLE_AUTO_INTEGRATIONS: '1',
      };
      const child = spawn(process.execPath, [SERVER], { env, stdio: ['ignore', 'ignore', 'pipe'] });
      let log = '';
      child.stderr!.on('data', (b) => { log += String(b); });
      const deadline = Date.now() + 90_000;
      while (!log.includes('Start-up checks done') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
      child.kill('SIGKILL');
      expect(log, log.slice(-800)).toContain('Start-up checks done');
      expect(log).toMatch(/\[ProfileLoader\] Loaded [1-9]\d* profile\(s\) from .*profiles/);
      expect(log).not.toContain('NO PROFILES LOADED');
      expect(log).toMatch(/\[ManifestLoader\] Loaded [1-9]\d* integration manifest\(s\)/);
      expect(log).toMatch(/\[Suveren MCP\] Guides: [1-9]\d* default guide\(s\)/);
      expect(log).not.toMatch(/is ignored: .* is not owned by the system/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
