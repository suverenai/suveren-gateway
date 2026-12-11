/**
 * `suveren-gateway reset-data`: starting over for another account moves the data folder aside, but the gateway keeps
 * its settings (config.json: which Authority Server, CA file, proxy, TLS pin, simulation). Without them it would quietly
 * use the default Authority Server after the reset. The page's reset keeps config.json in place (lib/reset-pending.mjs);
 * the terminal reset must end in the same state.
 *
 * Spawns the REAL shipped CLI (`bundle/bin/suveren-gateway.js`), same convention as gateway-cli-simulation.test.ts.
 * SUVEREN_AS_URL is removed from the child's environment so only the saved value decides.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keepSettingsAfterMove } from '../lib/reset-data';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(__dirname, '../../../../bundle/bin/suveren-gateway.js');

const roots: string[] = [];
function dataDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'cli-reset-data-'));
  roots.push(root);
  return join(root, 'data');
}
afterEach(() => {
  for (const r of roots.splice(0)) { try { rmSync(r, { recursive: true, force: true }); } catch { /* ignore */ } }
});

function run(dir: string, args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, SUVEREN_DATA_DIR: dir, SUVEREN_CP_PORT: '19753', SUVEREN_MCP_PORT: '19754' };
  delete env.SUVEREN_AS_URL;
  const res = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf-8', timeout: 15_000 });
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

/** A data folder as a used gateway leaves it: settings plus the person's data. */
function usedGateway(dir: string, config: string | null) {
  mkdirSync(dir, { recursive: true });
  if (config !== null) writeFileSync(join(dir, 'config.json'), config, { mode: 0o600 });
  writeFileSync(join(dir, 'vault.enc.json'), '{"secret":"old-account"}');
  writeFileSync(join(dir, 'as-pairing.json'), '{"asUrl":"https://as.example.com","publicKeyHex":"aa"}');
}

function movedFolder(dir: string): string {
  const parent = dirname(dir);
  const moved = readdirSync(parent).filter((n) => n.startsWith('data.reset-'));
  expect(moved).toHaveLength(1);
  return join(parent, moved[0]);
}

describe('suveren-gateway reset-data keeps the Authority Server choice', () => {
  it('a self-hosted gateway: the settings stay byte for byte, the data is moved aside, and the server it uses is shown', () => {
    const dir = dataDir();
    const caFile = join(dirname(dir), 'ca.pem');
    writeFileSync(caFile, 'not checked here');
    const config = JSON.stringify({ asUrl: 'https://as.example.com', caFile, proxyUrl: 'http://proxy.example.com:8080', pinTls: true, simulation: true, deviceKeys: 'on' }, null, 2);
    usedGateway(dir, config);

    const r = run(dir, ['reset-data', '--yes']);
    expect(r.stderr).not.toContain('Could not keep');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('uses this Authority Server: https://as.example.com');

    expect(readFileSync(join(dir, 'config.json'), 'utf8')).toBe(config);
    // Owner-only, where the file system has POSIX modes (Windows reports none).
    if (process.platform !== 'win32') expect(statSync(join(dir, 'config.json')).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(['config.json']);
    // The person's data is in the moved folder, untouched, with its own copy of the settings.
    const moved = movedFolder(dir);
    expect(readFileSync(join(moved, 'vault.enc.json'), 'utf8')).toContain('old-account');
    expect(existsSync(join(moved, 'as-pairing.json'))).toBe(true);
    expect(readFileSync(join(moved, 'config.json'), 'utf8')).toBe(config);

    // And the CLI reads it back as before the reset.
    expect(run(dir, ['config', 'get', 'as-url']).stdout.trim()).toBe('https://as.example.com');
  });

  it('a gateway that never saved a server keeps the one it already used (set up while there was a default)', () => {
    const dir = dataDir();
    usedGateway(dir, null);
    const r = run(dir, ['reset-data', '--yes']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Kept Authority Server https://as.example.com, which this gateway already used.');
    expect(r.stdout).toContain('uses this Authority Server: https://as.example.com');
    expect(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).asUrl).toBe('https://as.example.com');
  });

  it('a folder with no server and nothing it used: says none is set (there is no default)', () => {
    const dir = dataDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'integrations.json'), '{}');
    const r = run(dir, ['reset-data', '--yes']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('No Authority Server is set');
    expect(r.stdout).not.toContain('suveren.ai');
    expect(existsSync(join(dir, 'config.json'))).toBe(false);
  });

  it('REFUSAL: a broken settings file is kept as it is and the reset says it cannot be used (never the default server)', () => {
    const dir = dataDir();
    usedGateway(dir, '{ not json');
    const r = run(dir, ['reset-data', '--yes']);
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('uses this Authority Server');
    expect(r.stderr).toContain('cannot be used');
    expect(r.stderr).toContain('Could not parse');
    expect(readFileSync(join(dir, 'config.json'), 'utf8')).toBe('{ not json');
  });
});

describe('keepSettingsAfterMove', () => {
  it('REFUSAL: a copy that fails throws (the CLI then stops and says what to copy), and the moved folder keeps the file', () => {
    const root = mkdtempSync(join(tmpdir(), 'keep-settings-'));
    roots.push(root);
    const moved = join(root, 'moved');
    mkdirSync(moved);
    writeFileSync(join(moved, 'config.json'), '{"asUrl":"https://as.example.com"}');
    const fresh = join(root, 'data');
    expect(() => keepSettingsAfterMove(moved, fresh, { copy: () => { throw new Error('EACCES'); } })).toThrow('EACCES');
    expect(existsSync(join(fresh, 'config.json'))).toBe(false);
    expect(existsSync(join(moved, 'config.json'))).toBe(true);
  });

  it('refuses to overwrite a settings file that is already there', () => {
    const root = mkdtempSync(join(tmpdir(), 'keep-settings-'));
    roots.push(root);
    const moved = join(root, 'moved');
    const fresh = join(root, 'data');
    mkdirSync(moved); mkdirSync(fresh);
    writeFileSync(join(moved, 'config.json'), '{"asUrl":"https://old.example.com"}');
    writeFileSync(join(fresh, 'config.json'), '{"asUrl":"https://new.example.com"}');
    expect(() => keepSettingsAfterMove(moved, fresh)).toThrow();
    expect(readFileSync(join(fresh, 'config.json'), 'utf8')).toContain('new.example.com');
  });
});
