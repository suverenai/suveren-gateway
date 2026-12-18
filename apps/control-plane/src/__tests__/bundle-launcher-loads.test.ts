/**
 * Every script the launcher loads must at least parse, and the launcher must start: a syntax slip in a help text once made
 * every `suveren-gateway` command fail while the unit tests of the code behind it passed.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const BUNDLE = join(__dirname, '..', '..', '..', '..', 'bundle');

function scripts(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : scripts(p);
    return /\.(m?js)$/.test(e.name) ? [p] : [];
  });
}

describe('the bundle launcher loads', () => {
  const files = [...scripts(join(BUNDLE, 'bin')), ...scripts(join(BUNDLE, 'lib')), join(BUNDLE, 'server.js')];

  it('finds the scripts it is meant to check', () => {
    expect(files.length).toBeGreaterThan(10);
    expect(files.some((f) => f.endsWith('suveren-gateway.js'))).toBe(true);
  });

  it.each(files.map((f) => [f.slice(BUNDLE.length + 1), f]))('%s parses', (_name, file) => {
    // --check reads a .js file with module syntax as a module only when it is told so: pipe it in with the right type.
    const asModule = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: require('node:fs').readFileSync(file, 'utf8'), encoding: 'utf8' });
    const asScript = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    expect(asModule.status === 0 || asScript.status === 0, `${asModule.stderr}\n${asScript.stderr}`).toBe(true);
  });

  it('`suveren-gateway help` runs and exits 0', () => {
    const r = spawnSync(process.execPath, [join(BUNDLE, 'bin', 'suveren-gateway.js'), 'help'], { encoding: 'utf8', env: { ...process.env, SUVEREN_DATA_DIR: join(require('node:os').tmpdir(), 'launcher-loads-test') } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('verify-install');
  });
});
