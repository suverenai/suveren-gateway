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

const APPS = join(__dirname, '..', '..');
const ROOTS = ['mcp-server/src', 'mcp-server/bin', 'control-plane/src'].map((r) => join(APPS, r));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.(ts|mts|js|mjs)$/.test(name) && !/\.test\./.test(name) ? [p] : [];
  });
}

describe('internal secret readers', () => {
  it('reads SUVEREN_INTERNAL_SECRET from the environment only in internal-secret.ts', () => {
    const offenders = ROOTS.flatMap(sources)
      .filter((f) => !f.endsWith('internal-secret.ts'))
      .filter((f) => /\bSUVEREN_INTERNAL_SECRET\b(?!_FD)/.test(readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')))
      .map((f) => relative(APPS, f));
    expect(offenders).toEqual([]);
  });
});
