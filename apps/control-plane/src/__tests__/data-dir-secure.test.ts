/**
 * A7-2 / A7-6: the data folder is the person's alone. Runs the shipped module and the REAL shipped CLI and server.js
 * paths it guards (bundle/lib/data-dir-secure.mjs, bundle/lib/log-file.mjs, `reset-data`).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { secureDataDir, DataDirRefused } from '../../../../bundle/lib/data-dir-secure.mjs';
import { openLogForAppend } from '../../../../bundle/lib/log-file.mjs';
import { closeSync, writeSync } from 'node:fs';

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../bundle/bin/suveren-gateway.js');
const posix = process.platform !== 'win32';
const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) { try { chmodSync(r, 0o700); rmSync(r, { recursive: true, force: true }); } catch { /* ignore */ } }
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});
function root(): string { const r = mkdtempSync(join(tmpdir(), 'data-dir-secure-')); roots.push(r); return r; }
const modeOf = (p: string) => statSync(p).mode & 0o777;

describe.skipIf(!posix)('secureDataDir (macOS, Linux)', () => {
  it('makes a new data folder owner-only (start used to make it 0755)', () => {
    const dir = join(root(), 'a', 'data');
    expect(secureDataDir(dir)).toBeNull();
    expect(modeOf(dir)).toBe(0o700);
  });

  it('makes an existing 0755 folder owner-only and says so', () => {
    const dir = join(root(), 'data');
    mkdirSync(dir); chmodSync(dir, 0o755);
    expect(secureDataDir(dir)).toMatch(/now yours alone/);
    expect(modeOf(dir)).toBe(0o700);
  });

  it('closes a folder its group may write to (umask 002 made 0775; the group is usually the person\'s own)', () => {
    const dir = join(root(), 'data');
    mkdirSync(dir); chmodSync(dir, 0o775);
    expect(secureDataDir(dir)).toMatch(/now yours alone/);
    expect(modeOf(dir)).toBe(0o700);
  });

  it('a file in place of the folder: refused with a sentence, not a stack trace', () => {
    const p = join(root(), 'data');
    writeFileSync(p, 'x');
    expect(() => secureDataDir(p)).toThrow(DataDirRefused);
  });

  it('refuses a folder others can write to, and leaves it as it was', () => {
    const dir = join(root(), 'data');
    mkdirSync(dir); chmodSync(dir, 0o777);
    expect(() => secureDataDir(dir)).toThrow(DataDirRefused);
    expect(modeOf(dir)).toBe(0o777);
  });

  it('refuses a folder another user owns', () => {
    const dir = join(root(), 'data');
    mkdirSync(dir, { mode: 0o700 });
    expect(() => secureDataDir(dir, { uid: (process.getuid?.() ?? 0) + 1 })).toThrow(/belongs to another user/);
  });

  it('checks nothing in a container (the volume is the host\'s business)', () => {
    const dir = join(root(), 'data');
    mkdirSync(dir); chmodSync(dir, 0o777);
    expect(secureDataDir(dir, { container: true })).toBeNull();
  });

  it('the shipped CLI refuses to start in a folder others can write to', () => {
    const dir = join(root(), 'data');
    mkdirSync(dir); chmodSync(dir, 0o777);
    const r = spawnSync(process.execPath, [CLI, 'start', '--detach'], {
      env: { ...process.env, SUVEREN_DATA_DIR: dir, SUVEREN_CP_PORT: '19761', SUVEREN_MCP_PORT: '19762' }, encoding: 'utf8', timeout: 20_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Every user of this computer can write to the data folder/);
  });
});

describe.skipIf(!posix)('the log is never written through a link (A7-6)', () => {
  it('refuses a link in place of gateway.log, and the file it points to keeps its mode', () => {
    const r = root();
    const dir = join(r, 'data');
    mkdirSync(dir, { mode: 0o700 });
    const outside = join(r, 'outside.txt');
    writeFileSync(outside, 'theirs'); chmodSync(outside, 0o644);
    symlinkSync(outside, join(dir, 'gateway.log'));
    expect(() => openLogForAppend(dir)).toThrow(/ELOOP|EMLINK|symbolic/i);
    expect(readFileSync(outside, 'utf8')).toBe('theirs');
    expect(modeOf(outside)).toBe(0o644);
  });

  it('an existing 0644 log is made owner-only', () => {
    const dir = join(root(), 'data');
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, 'gateway.log'), ''); chmodSync(join(dir, 'gateway.log'), 0o644);
    const fd = openLogForAppend(dir); writeSync(fd, 'x'); closeSync(fd);
    expect(modeOf(join(dir, 'gateway.log'))).toBe(0o600);
  });
});

describe('reset-data asks the port, not only the PID file (A7-5)', () => {
  it('refuses while a gateway the login service started answers on the port', async () => {
    const dir = join(root(), 'data');
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, 'vault.enc.json'), '{}');
    const s = createServer((_q, res) => res.end('{}'));
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const port = (s.address() as { port: number }).port;
    const r = spawnSync(process.execPath, [CLI, 'reset-data', '--yes'], {
      env: { ...process.env, SUVEREN_DATA_DIR: dir, SUVEREN_CP_PORT: String(port), SUVEREN_MCP_PORT: String(port + 1) }, encoding: 'utf8', timeout: 20_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/A gateway is running on port/);
    expect(readFileSync(join(dir, 'vault.enc.json'), 'utf8')).toBe('{}');
  });
});
