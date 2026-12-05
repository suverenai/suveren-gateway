/**
 * B3: the control plane <-> MCP secret travels on a pipe at file descriptor 3, never in the environment.
 * Runs the real loader in a child process the way bundle/server.js starts one.
 */
import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const LOADER = join(__dirname, '..', 'src', 'lib', 'internal-secret.ts');

function runChild(secret: string | null, env: Record<string, string>): Promise<{ out: string; code: number | null }> {
  const script = `
    import { loadInternalSecret, internalSecret } from ${JSON.stringify(pathToFileURL(LOADER).href)};
    loadInternalSecret();
    console.log(JSON.stringify({ secret: internalSecret(), envHasSecret: 'SUVEREN_INTERNAL_SECRET' in process.env, fdVarLeft: 'SUVEREN_INTERNAL_SECRET_FD' in process.env }));
  `;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: join(__dirname, '..'),
      env: { ...process.env, SUVEREN_INTERNAL_SECRET: '', ...env } as NodeJS.ProcessEnv,
      stdio: ['inherit', 'pipe', 'inherit', 'pipe'],
    });
    if (secret !== null) child.stdio[3]!.end(secret); else child.stdio[3]!.end();
    let out = '';
    child.stdout!.on('data', (c) => { out += c; });
    child.on('exit', (code) => resolve({ out, code }));
  });
}

describe('internal secret on a pipe', () => {
  it('reads the secret from file descriptor 3 and leaves it out of the environment', async () => {
    const r = await runChild('pipe-secret-123', { SUVEREN_INTERNAL_SECRET_FD: '3', SUVEREN_INTERNAL_SECRET: '' });
    expect(r.code).toBe(0);
    const got = JSON.parse(r.out.trim().split('\n').pop()!);
    expect(got.secret).toBe('pipe-secret-123');
    expect(got.fdVarLeft).toBe(false);
  }, 30_000);

  it('an empty pipe is an error, not "no secret"', async () => {
    const r = await runChild('', { SUVEREN_INTERNAL_SECRET_FD: '3' });
    expect(r.code).not.toBe(0);
  }, 30_000);
});
