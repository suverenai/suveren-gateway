/**
 * There is no default Authority Server (decided 2026-12-11): suveren.ai is used only where someone chose it. This scans
 * the runtime code (not tests, not docs) and fails when an address of suveren.ai appears in code again, or when any
 * value falls back to it (`?? '…suveren.ai…'`, `|| '…suveren.ai…'`).
 *
 * The allowlist names the few places that legitimately carry the address: metadata about the product (not a server to
 * talk to), and the one-time step that keeps an existing gateway on the server it already used. Adding to it needs a
 * reason in the line's own comment.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

/** Runtime code: what an installed gateway, the Docker image or the phone app runs. */
const SCAN = [
  'apps/control-plane/src', 'apps/mcp-server/src', 'apps/mcp-server/bin', 'apps/ui/src', 'apps/approve/src',
  'apps/approve/public', 'apps/approve/index.html', 'packages', 'bundle/server.js', 'bundle/lib', 'bundle/bin',
  'bundle/package.json.tpl', 'docker-compose.yml', 'Dockerfile',
];

const SKIP_DIR = new Set(['node_modules', 'dist', '__tests__', '__fixtures__', 'test', 'tests', 'fixture', 'e2e', '.build', 'Tests', 'bin-debug']);
const CODE = /\.(ts|tsx|js|mjs|cjs|json|tpl|html|yml|yaml|go|swift|cmd|ps1)$|Dockerfile$/;
const isTest = (p: string) => /\.(test|spec|pw)\.[a-z]+$/.test(p) || /_test\.go$/.test(p) || /test-kit\.ts$/.test(p);

/** [file, a piece of the line] that may name suveren.ai's address. */
const ALLOWED: Array<[string, string]> = [
  ['apps/control-plane/src/lib/claude-desktop-extension.ts', "url: 'https://www.suveren.ai'"], // the extension's author (metadata)
  ['apps/control-plane/src/lib/claude-desktop-extension.ts', "homepage: 'https://www.suveren.ai'"], // its homepage (metadata)
  ['bundle/package.json.tpl', '"homepage": "https://www.suveren.ai"'], // the npm package's homepage (metadata)
  ['bundle/lib/autostart-templates.mjs', 'Documentation=https://www.suveren.ai'], // the login service's documentation link
  ['bundle/lib/as-url-migration.mjs', "PREVIOUS_DEFAULT_AS_URL = 'https://www.suveren.ai'"], // keeps an existing install on it
  ['apps/ui/src/components/AuthorityServerCard.tsx', 'href="https://www.suveren.ai/security"'], // the public security page, linked only while suveren.ai is the server in use (isHostedAs)
];

const ADDRESS = /https?:\/\/(?:www\.)?suveren\.ai(?![\w.-])/i;
const FALLBACK = /(?:\?\?|\|\|)\s*\(?\s*['"`][^'"`\n]*suveren\.ai/i;

function files(path: string, out: string[] = []): string[] {
  if (!existsSync(path)) return out;
  if (statSync(path).isFile()) { out.push(path); return out; }
  for (const name of readdirSync(path)) {
    if (SKIP_DIR.has(name)) continue;
    const p = join(path, name);
    if (statSync(p).isDirectory()) files(p, out);
    else if (CODE.test(name) && !isTest(name)) out.push(p);
  }
  return out;
}

/** A line that is only a comment: a doc line names the address in words, it is not code. */
const commentOnly = (line: string) => /^\s*(\/\/|\*|\/\*|#|<!--)/.test(line);

describe('no default Authority Server in the runtime code', () => {
  const found: string[] = [];
  for (const base of SCAN) {
    for (const file of files(join(ROOT, base))) {
      const rel = relative(ROOT, file).split(sep).join('/');
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (FALLBACK.test(line)) { found.push(`${rel}:${i + 1} falls back to suveren.ai: ${line.trim()}`); return; }
        if (!ADDRESS.test(line) || commentOnly(line)) return;
        if (ALLOWED.some(([f, piece]) => f === rel && line.includes(piece))) return;
        found.push(`${rel}:${i + 1} names suveren.ai's address: ${line.trim()}`);
      });
    }
  }

  it('scans real files (the scan itself is not empty)', () => {
    expect(files(join(ROOT, 'apps/control-plane/src')).length).toBeGreaterThan(50);
    expect(files(join(ROOT, 'bundle/lib')).length).toBeGreaterThan(5);
  });

  it('finds no address and no fallback outside the allowlist', () => {
    expect(found).toEqual([]);
  });

  it('every allowlisted line still exists (a stale entry would hide nothing and should go)', () => {
    for (const [f, piece] of ALLOWED) expect(readFileSync(join(ROOT, f), 'utf8')).toContain(piece);
  });

  it('would catch the old fallbacks', () => {
    expect(FALLBACK.test("const X = process.env.SUVEREN_AS_URL ?? 'https://www.suveren.ai';")).toBe(true);
    expect(FALLBACK.test("const url = (raw ?? 'https://suveren.ai').replace(/\\/+$/, '');")).toBe(true);
    expect(ADDRESS.test("export const DEFAULT_AS_URL = 'https://www.suveren.ai';")).toBe(true);
    expect(ADDRESS.test('https://app.suveren.ai')).toBe(false); // the phone app, named where the hosted server is in use
  });
});
