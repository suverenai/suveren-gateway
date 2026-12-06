/**
 * The installed gateway hands the control plane <-> MCP server secret over a pipe on fd 3 (bundle/server.js) and never
 * puts it in the environment. Code that reads `process.env.SUVEREN_INTERNAL_SECRET` itself therefore sees nothing on a
 * real install, while every test stack that sets the variable still passes. 0.52.0 shipped exactly that: the device
 * check read the environment, failed closed, and an installed gateway with device keys honoured no mandate at all.
 *
 * Rule: only internal-secret.ts (one copy per app) reads the variable; everything else calls internalSecret().
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = join(__dirname, '..', '..', '..');
const ROOTS = ['apps', 'packages', 'bundle'].map((r) => join(REPO, r));
/** The supervisor that makes the secret and the two readers that take it over. */
const ALLOWED = new Set([
  'bundle/server.js',
  'apps/mcp-server/src/lib/internal-secret.ts',
  'apps/control-plane/src/lib/internal-secret.ts',
]);
/** Developer scripts that call a running dev gateway from outside it (never shipped, never read the pipe). */
const DEV_SCRIPTS = /(^|\/)scripts\//;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.turbo']);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return SKIP_DIRS.has(name) ? [] : sources(p);
    return /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(name) && !/\.test\./.test(name) ? [p] : [];
  });
}

// Any read of the variable through an env object: `process.env.X`, `env.X`, `env['X']`, `{ X } = process.env`.
const READ = /env\s*(\.\s*SUVEREN_INTERNAL_SECRET\b(?!_FD)|\[\s*['"`]SUVEREN_INTERNAL_SECRET['"`]\s*\])|\bSUVEREN_INTERNAL_SECRET\b(?!_FD)[^}\n]*\}\s*=\s*process\.env/;

describe('internal secret readers', () => {
  it('reads SUVEREN_INTERNAL_SECRET from the environment only where the pipe is handled', () => {
    const offenders = ROOTS.flatMap(sources)
      .map((f) => relative(REPO, f).split('\\').join('/'))
      .filter((f) => !ALLOWED.has(f) && !DEV_SCRIPTS.test(f))
      .filter((f) => READ.test(readFileSync(join(REPO, f), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('would catch the 0.52.0 reader', () => {
    expect(READ.test("const u = 'http://x'; const secret = process.env.SUVEREN_INTERNAL_SECRET ?? '';")).toBe(true);
    expect(READ.test("const s = env['SUVEREN_INTERNAL_SECRET'];")).toBe(true);
    expect(READ.test('SUVEREN_INTERNAL_SECRET_FD: \'3\',')).toBe(false);
  });
});
