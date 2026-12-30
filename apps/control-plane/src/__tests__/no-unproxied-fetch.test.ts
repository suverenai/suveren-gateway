/**
 * Under a corporate proxy (IT's `Proxy` policy, or HTTP(S)_PROXY), Node's
 * global `fetch` and `http(s).request` do NOT use the proxy: a call to an
 * outside service made with them goes direct and fails, or goes around the
 * proxy IT requires. Outbound calls go through `proxiedFetch`
 * (control-plane lib/proxied-fetch.ts) or, for the Authority Server,
 * `fetchAs` (lib/as-tls-pin.ts in both apps).
 *
 * This guard keeps it that way for both apps (control plane, MCP server and
 * its CLIs). A network call that can skip the proxy is allowed only in the
 * files listed below, each with the reason it may.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const APPS = join(__dirname, '..', '..', '..');

/** File (relative to apps/) → why a bare network call is allowed there. */
const ALLOWED: Record<string, string> = {
  'control-plane/src/lib/proxied-fetch.ts': 'makes the proxy decision itself',
  'control-plane/src/lib/as-tls-pin.ts': 'makes the proxy decision itself (Authority Server calls)',
  'control-plane/src/lib/mcp-bridge.ts': 'calls only the MCP server on this computer (checked below)',
  'mcp-server/src/lib/as-tls-pin.ts': 'makes the proxy decision itself (Authority Server calls)',
  'mcp-server/src/lib/sp-client.ts': 'its own method named fetch, which calls fetchAs',
  'mcp-server/src/lib/cp-notify.ts': 'calls only the control plane on this computer (checked below)',
  'mcp-server/src/lib/cp-content-client.ts': 'calls only the control plane on this computer (checked below)',
  'mcp-server/src/lib/cp-mandate.ts': 'calls only the control plane on this computer (checked below)',
  'mcp-server/bin/verify-install-cli.ts': 'the Authority Server calls take the proxy road through its own dispatcher (selectProxyUrl); every other call is to this computer',
  'mcp-server/src/lib/device-decisions.ts': 'calls only the control plane on this computer (checked below)',
  'control-plane/src/lib/internal-auth.ts': 'one signed call to the URL its callers give: the other half on this computer (callers checked below)',
  'mcp-server/src/lib/internal-auth.ts': 'one signed call to the URL its callers give: the other half on this computer (callers checked below)',
};

/** Ways to reach the network without the proxy decision. */
const NETWORK_CALLS: RegExp[] = [
  /(^|[^.\w$])fetch\(/, // global fetch
  /\bglobalThis\.fetch\b/,
  /\bfetch\s+as\s+\w+/, // a renamed fetch import (undici's, say)
  /\b(?:https?|request|get)\s*\.\s*(?:request|get)\s*\(/, // http.request(…), https.get(…)
  /import\s*\{[^}]*\b(?:request|get)\b[^}]*\}\s*from\s*['"](?:node:)?https?['"]/, // import { request } from 'node:https'
  /import\s*\*\s*as\s+\w+\s+from\s*['"](?:node:)?https?['"]/, // import * as http from 'node:http'
  /import\s+\w+\s+from\s*['"](?:node:)?https?['"]/, // default import of node:http(s)
  /require\(\s*['"](?:node:)?https?['"]\s*\)/,
  /import\(\s*['"](?:node:)?https?['"]\s*\)/,
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' || name === 'node_modules' ? [] : sourceFiles(path);
    return /\.(m?ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

const ROOTS = ['control-plane/src', 'mcp-server/src', 'mcp-server/bin'];
const isComment = (line: string) => /^\s*(\/\/|\*|\/\*)/.test(line);

describe('outbound calls honour the proxy (control plane and MCP server)', () => {
  it('no network call that can skip the proxy outside the listed files', () => {
    const offenders: string[] = [];
    let scanned = 0;
    for (const root of ROOTS) {
      for (const file of sourceFiles(join(APPS, root))) {
        scanned += 1;
        const rel = relative(APPS, file).split('\\').join('/');
        if (rel in ALLOWED) continue;
        readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
          if (isComment(line)) return;
          if (NETWORK_CALLS.some((re) => re.test(line))) offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
        });
      }
    }
    expect(scanned).toBeGreaterThan(100);
    expect(offenders).toEqual([]);
  });

  it('the guard recognises each way of calling out', () => {
    for (const line of [
      "const r = await fetch(url);",
      "await globalThis.fetch(url)",
      "import { fetch as get } from 'undici';",
      "https.request({ host })",
      "http.get(url, cb)",
      "import { request } from 'node:https';",
      "import * as http from 'node:http';",
      "import http from 'http';",
      "const https = require('https');",
      "const m = await import('node:https');",
    ]) {
      expect(NETWORK_CALLS.some((re) => re.test(line)), line).toBe(true);
    }
    for (const line of ["import { Agent as HttpsAgent } from 'node:https';", 'this.fetchAs(url)', 'proxiedFetch(url)']) {
      expect(NETWORK_CALLS.some((re) => re.test(line)), line).toBe(false);
    }
  });

  it('the files allowed for "this computer only" call only the other local server', () => {
    // They call the other half through the signed call of lib/internal-auth.ts (re-check R1 F1), never `fetch` itself.
    const local: Record<string, RegExp> = {
      'control-plane/src/lib/mcp-bridge.ts': /mcpFetch\(`\$\{MCP_BASE\}/,
      'mcp-server/src/lib/cp-notify.ts': /internalFetch\(`\$\{CP_BASE\}/,
      'mcp-server/src/lib/cp-content-client.ts': /internalFetch\(`\$\{CP_BASE\}/,
      'mcp-server/src/lib/cp-mandate.ts': /internalFetch\(`\$\{CP_BASE\}/,
      'mcp-server/src/lib/device-decisions.ts': /internalFetch\(`\$\{cpBase\(\)\}/,
    };
    const SIGNED_CALL = /(^|[^.\w$])(?:mcpFetch|internalFetch)\(/;
    for (const [rel, shape] of Object.entries(local)) {
      const lines = readFileSync(join(APPS, rel), 'utf8').split('\n').filter((l) => !isComment(l));
      expect(lines.filter((l) => NETWORK_CALLS.some((re) => re.test(l))), rel).toEqual([]);
      const calls = lines.filter((l) => SIGNED_CALL.test(l) && !/^\s*(?:export\s+)?(?:async\s+)?function\b/.test(l) && !/\breturn internalFetch\(url,/.test(l));
      expect(calls.length, rel).toBeGreaterThan(0);
      for (const call of calls) expect(call, rel).toMatch(shape);
    }
    for (const rel of ['control-plane/src/lib/internal-auth.ts', 'mcp-server/src/lib/internal-auth.ts']) {
      const calls = readFileSync(join(APPS, rel), 'utf8').split('\n').filter((l) => !isComment(l) && NETWORK_CALLS.some((re) => re.test(l)));
      expect(calls, rel).toHaveLength(1); // the one inside internalFetch
    }
  });

  it('sp-client: its fetch method goes through fetchAs', () => {
    const src = readFileSync(join(APPS, 'mcp-server/src/lib/sp-client.ts'), 'utf8');
    const calls = src.split('\n').filter((l) => !isComment(l) && NETWORK_CALLS.some((re) => re.test(l)));
    for (const call of calls) expect(call).toMatch(/private async fetch\(|this\.fetch\(/);
    expect(src).toMatch(/fetchAs\(/);
  });
});
