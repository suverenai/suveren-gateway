/**
 * `suveren-gateway config get|set app-origin` and the IT policy key `AppOrigin`: where people open the phone app for a
 * company's own Authority Server. Runs the REAL shipped CLI, like gateway-cli-managed-settings.test.ts.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../bundle/bin/suveren-gateway.js');
const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'cli-app-origin-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function run(dataDir: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, SUVEREN_DATA_DIR: dataDir, SUVEREN_CP_PORT: '19761', SUVEREN_MCP_PORT: '19762', ...env },
    encoding: 'utf-8', timeout: 15_000,
  });
  return { status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

describe('config set app-origin', () => {
  it('saves a bare https origin (trailing slash dropped) and config get reads it back', () => {
    const d = tmp();
    const set = run(d, ['config', 'set', 'app-origin', 'https://approve.company.example/']);
    expect(set.status).toBe(0);
    expect(set.stdout).toContain('Saved app-origin: https://approve.company.example');
    expect(JSON.parse(readFileSync(join(d, 'config.json'), 'utf8')).appOrigin).toBe('https://approve.company.example');
    expect(run(d, ['config', 'get', 'app-origin']).stdout.trim()).toBe('https://approve.company.example');
    expect(run(d, ['config', 'get']).stdout).toContain('app-origin: https://approve.company.example');
  });

  it('refuses anything that is not a bare origin, and saves nothing', () => {
    const d = tmp();
    for (const bad of ['http://approve.company.example', 'https://approve.company.example/app', 'https://u@approve.company.example', 'approve.company.example']) {
      const r = run(d, ['config', 'set', 'app-origin', bad]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('Invalid app-origin');
    }
    expect(run(d, ['config', 'get', 'app-origin']).stdout.trim()).toBe('');
  });
});

describe('IT policy AppOrigin', () => {
  const policy = (o: object) => { const f = join(tmp(), 'policy.json'); writeFileSync(f, JSON.stringify(o)); return f; };

  it('locks the setting: config set is refused, config get shows it as set by IT', () => {
    const d = tmp();
    const env = { SUVEREN_POLICY_FILE: policy({ AppOrigin: 'https://app.it.example' }) };
    const r = run(d, ['config', 'set', 'app-origin', 'https://other.example'], env);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('app-origin is set by your IT policy (https://app.it.example)');
    expect(run(d, ['config', 'get', 'app-origin'], env).stdout).toContain('https://app.it.example  (set by your IT)');
  });
});
