/**
 * Under a corporate proxy (IT's `Proxy` policy, or HTTP(S)_PROXY), Node's
 * global `fetch` does NOT use the proxy: a bare `fetch()` to an outside
 * service goes direct and fails, or goes around the proxy IT requires.
 * Outbound calls go through `proxiedFetch` (lib/proxied-fetch.ts) or, for
 * the Authority Server, `fetchAs` (lib/as-tls-pin.ts).
 *
 * This guard keeps it that way: a bare `fetch(` is allowed only in the files
 * below — the two that make the proxy decision themselves, and the bridge to
 * the gateway's own MCP server on this computer (loopback, never proxied).
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(__dirname, '..');
const ALLOWED = new Set(['lib/proxied-fetch.ts', 'lib/as-tls-pin.ts', 'lib/mcp-bridge.ts']);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

describe('control plane: outbound calls honour the proxy', () => {
  it('no bare fetch() outside the files that decide about the proxy or only reach this computer', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const rel = relative(SRC, file).split('\\').join('/');
      if (ALLOWED.has(rel)) continue;
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (/^\s*(\/\/|\*)/.test(line)) return;
        if (/(^|[^.\w])fetch\(/.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it('the bridge only calls the MCP server on this computer', () => {
    const bridge = readFileSync(join(SRC, 'lib', 'mcp-bridge.ts'), 'utf8');
    const calls = bridge.split('\n').filter((l) => /(^|[^.\w])fetch\(/.test(l) && !/^\s*(\/\/|\*)/.test(l));
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call).toMatch(/fetch\(`\$\{MCP_BASE\}/);
  });
});
