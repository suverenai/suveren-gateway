/**
 * The CLI says when the gateway uses Suveren's test server, and says nothing for any other server. Approved words
 * 2026-12-10 (B3). There is no default Authority Server (2026-12-11): the test server is used only when it is set.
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
import { isTestServerAsUrl, testServerStartNote, describeAsUrl, TEST_SERVER_START_NOTE } from '../../../../bundle/lib/config.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(__dirname, '../../../../bundle/bin/suveren-gateway.js');

const START_NOTE = "Note: this gateway uses Suveren's test server, for testing only. To use your own: suveren-gateway config set as-url <address>";
/** Suveren's test server, as an existing install has it saved (the migration writes this address). */
const TEST_SERVER = 'https://www.suveren.ai';
const TEST_SERVER_DESCRIPTION = "https://www.suveren.ai (Suveren's test server, for testing only)";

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

describe('isTestServerAsUrl — compared by origin', () => {
  it('the test server, however written', () => {
    for (const u of [TEST_SERVER, 'https://www.suveren.ai/', 'https://suveren.ai', 'https://WWW.SUVEREN.AI/x']) expect(isTestServerAsUrl(u), u).toBe(true);
  });
  it('any other server, or nothing', () => {
    for (const u of ['https://as.example-company.com', 'http://localhost:4100', 'http://www.suveren.ai', 'https://www.suveren.ai:8443',
      'https://staging.suveren.ai', 'https://suveren.ai.example.com', 'not a url', '', undefined, null]) expect(isTestServerAsUrl(u), String(u)).toBe(false);
  });
});

describe('start: the note', () => {
  it('has the approved words', () => expect(TEST_SERVER_START_NOTE).toBe(START_NOTE));
  it('is printed for the test server', () => expect(testServerStartNote(TEST_SERVER)).toBe(START_NOTE));
  it('is not printed when no Authority Server is set', () => expect(testServerStartNote(undefined)).toBeNull());
  it('is not printed for another Authority Server', () => expect(testServerStartNote('https://as.example-company.com')).toBeNull());
});

describe('config get: the test server says it is one', () => {
  it('describeAsUrl', () => {
    expect(describeAsUrl(TEST_SERVER)).toBe(TEST_SERVER_DESCRIPTION);
    expect(describeAsUrl('https://as.example-company.com')).toBe('https://as.example-company.com');
  });

  it('config get, the test server set: says it is the test server', () => {
    const { status, stdout } = run(['config', 'get'], TEST_SERVER);
    expect(status).toBe(0);
    expect(stdout).toContain(`as-url:  ${TEST_SERVER_DESCRIPTION}`);
  });

  it('config get, none set: not set, and no test server', () => {
    const { status, stdout } = run(['config', 'get']);
    expect(status).toBe(0);
    expect(stdout).toContain('as-url:  (not set)');
    expect(stdout).not.toContain('test server');
  });

  it('config get, another Authority Server: the address only, no note', () => {
    const { status, stdout } = run(['config', 'get'], 'https://as.example-company.com');
    expect(status).toBe(0);
    expect(stdout).toContain('as-url:  https://as.example-company.com\n');
    expect(stdout).not.toContain('test server');
  });

  it('config get as-url stays the bare address (scripts read it)', () => {
    expect(run(['config', 'get', 'as-url'], TEST_SERVER).stdout.trim()).toBe(TEST_SERVER);
  });

  it('config help and the main help name no default server', () => {
    for (const args of [['config', 'help'], ['help']]) {
      const out = run(args).stdout.replace(/\s+/g, ' ');
      expect(out).toContain('There is no default');
      expect(out).not.toContain('test server');
    }
  });
});
