/**
 * The CLI says when the gateway uses Suveren's test server (the default Authority Server), and says nothing
 * for any other server. Approved words 2026-12-10 (B3).
 *
 * The pure helpers from bundle/lib/config.mjs, plus the REAL shipped CLI (`bundle/bin/suveren-gateway.js`)
 * spawned for `config get` and `config help` (same convention as gateway-cli-simulation.test.ts). `start`
 * itself spawns a gateway, so its note is checked through `testServerStartNote`, the one function it prints.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_AS_URL, isDefaultAsUrl, testServerStartNote, describeAsUrl, TEST_SERVER_START_NOTE } from '../../../../bundle/lib/config.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(__dirname, '../../../../bundle/bin/suveren-gateway.js');

const START_NOTE = "Note: this gateway uses Suveren's test server, for testing only. To use your own: suveren-gateway config set as-url <address>";
const DEFAULT_DESCRIPTION = "default (https://www.suveren.ai, Suveren's test server, for testing only)";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

/** A port nothing in this repo ever binds. */
const UNUSED_PORT = '19753';

function run(args: string[], asUrl?: string): { status: number; stdout: string } {
  const dataDir = mkdtempSync(join(tmpdir(), 'cli-test-server-'));
  dirs.push(dataDir);
  const env: Record<string, string | undefined> = {
    ...process.env,
    SUVEREN_DATA_DIR: dataDir,
    SUVEREN_CP_PORT: UNUSED_PORT,
    SUVEREN_MCP_PORT: String(Number(UNUSED_PORT) + 1),
  };
  delete env.SUVEREN_AS_URL;
  if (asUrl) env.SUVEREN_AS_URL = asUrl;
  const res = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf-8', timeout: 15_000 });
  return { status: res.status ?? -1, stdout: res.stdout ?? '' };
}

describe('isDefaultAsUrl — compared by origin with DEFAULT_AS_URL', () => {
  it('the default server, however written', () => {
    for (const u of [DEFAULT_AS_URL, 'https://www.suveren.ai/', 'https://suveren.ai', 'https://WWW.SUVEREN.AI/x']) expect(isDefaultAsUrl(u), u).toBe(true);
  });
  it('any other server, or nothing', () => {
    for (const u of ['https://as.example-company.com', 'http://localhost:4100', 'http://www.suveren.ai', 'https://www.suveren.ai:8443',
      'https://staging.suveren.ai', 'https://suveren.ai.example.com', 'not a url', '', undefined, null]) expect(isDefaultAsUrl(u), String(u)).toBe(false);
  });
});

describe('start: the note', () => {
  it('has the approved words', () => expect(TEST_SERVER_START_NOTE).toBe(START_NOTE));
  it('is printed for the default Authority Server', () => expect(testServerStartNote(DEFAULT_AS_URL)).toBe(START_NOTE));
  it('is not printed for another Authority Server', () => expect(testServerStartNote('https://as.example-company.com')).toBeNull());
});

describe('help and config get: the default description', () => {
  it('describeAsUrl', () => {
    expect(describeAsUrl(DEFAULT_AS_URL)).toBe(DEFAULT_DESCRIPTION);
    expect(describeAsUrl('https://as.example-company.com')).toBe('https://as.example-company.com');
  });

  it('config get, default Authority Server: says it is the test server', () => {
    const { status, stdout } = run(['config', 'get']);
    expect(status).toBe(0);
    expect(stdout).toContain(`as-url:  ${DEFAULT_DESCRIPTION}`);
  });

  it('config get, another Authority Server: the address only, no note', () => {
    const { status, stdout } = run(['config', 'get'], 'https://as.example-company.com');
    expect(status).toBe(0);
    expect(stdout).toContain('as-url:  https://as.example-company.com\n');
    expect(stdout).not.toContain('test server');
  });

  it('config get as-url stays the bare address (scripts read it)', () => {
    expect(run(['config', 'get', 'as-url']).stdout.trim()).toBe(DEFAULT_AS_URL);
  });

  it('config help and the main help describe the default', () => {
    expect(run(['config', 'help']).stdout.replace(/\s+/g, ' ')).toContain(`saved as-url > ${DEFAULT_DESCRIPTION}.`);
    expect(run(['help']).stdout.replace(/\s+/g, ' ')).toContain(`> ${DEFAULT_DESCRIPTION}.`);
  });
});
