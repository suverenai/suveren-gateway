/**
 * The MCP server does not start without the control plane <-> MCP secret: `/internal/*` is never served open.
 * Spawns the REAL `bin/http.ts` with no secret in the environment and none on a pipe.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requireInternalSecret } from '../src/lib/internal-secret';

const PORT = 13071;
const workDir = mkdtempSync(join(tmpdir(), 'suveren-require-secret-'));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

function startWithoutSecret(): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('npx', ['tsx', 'bin/http.ts'], {
      cwd: join(__dirname, '..'),
      env: {
        ...process.env,
        SUVEREN_MCP_PORT: String(PORT),
        SUVEREN_AS_URL: 'https://www.suveren.ai',
        SUVEREN_DATA_DIR: join(workDir, 'data'),
        SUVEREN_DISABLE_AUTO_INTEGRATIONS: '1',
        SUVEREN_INTERNAL_SECRET: '',
        SUVEREN_INTERNAL_SECRET_FD: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    });
    let stderr = '';
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
    const timer = setTimeout(() => { child.kill(); reject(new Error(`still running after 60 s:\n${stderr}`)); }, 60_000);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, stderr }); });
  });
}

describe('the MCP server requires the internal secret', () => {
  it('refuses to start without one, and never listens', async () => {
    const r = await startWithoutSecret();
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/Refusing to start: No internal secret/);
    const reachable = await fetch(`http://127.0.0.1:${PORT}/health`).then(() => true, () => false);
    expect(reachable).toBe(false);
  }, 90_000);

  it('requireInternalSecret throws when none is configured and returns it when one is', () => {
    const before = process.env.SUVEREN_INTERNAL_SECRET;
    try {
      process.env.SUVEREN_INTERNAL_SECRET = '';
      expect(() => requireInternalSecret()).toThrow(/No internal secret/);
      process.env.SUVEREN_INTERNAL_SECRET = 'set-by-the-test';
      expect(requireInternalSecret()).toBe('set-by-the-test');
    } finally {
      if (before === undefined) delete process.env.SUVEREN_INTERNAL_SECRET; else process.env.SUVEREN_INTERNAL_SECRET = before;
    }
  });
});
