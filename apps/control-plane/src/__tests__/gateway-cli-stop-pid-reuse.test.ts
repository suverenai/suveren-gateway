/**
 * `suveren-gateway stop` must never end another program. gateway.pid outlives its process (crash, reboot, kill -9),
 * and the system later gives the same number to something else; `stop` used to signal whatever had that number.
 * It must still always stop a real gateway.
 *
 * Spawns the REAL shipped CLI (`bundle/bin/suveren-gateway.js`) against a throwaway data folder, on every OS the
 * unit job runs on (bundle-smoke.yml: ubuntu, windows, macos). The "other program" and the "gateway" are real
 * processes; the gateway stand-in runs a file named server.js, as the real one does.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { processStartTime, parseStartRecord, startRecordText, looksLikeGatewayCommand, parsePid, judgePid } from '../../../../bundle/lib/process-identity.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(__dirname, '../../../../bundle/bin/suveren-gateway.js');

const roots: string[] = [];
const pids: number[] = [];
afterEach(() => {
  for (const pid of pids.splice(0)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  for (const r of roots.splice(0)) { try { rmSync(r, { recursive: true, force: true }); } catch { /* ignore */ } }
});

function root(): string {
  const r = mkdtempSync(join(tmpdir(), 'cli-stop-pid-'));
  roots.push(r);
  return r;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

async function waitGone(pid: number, ms = 15_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (!alive(pid)) return true; await new Promise((r) => setTimeout(r, 100)); }
  return !alive(pid);
}

/**
 * A long-running process running `fileName` (the gateway stand-in's is called server.js). Started through a short-lived
 * launcher, as `start --detach` starts the gateway: it is not this test's child, so once it ends nobody keeps it as a
 * zombie that still answers "alive".
 */
function longRunning(dir: string, fileName: string): number {
  const file = join(dir, fileName);
  writeFileSync(file, 'setInterval(() => {}, 1000);\n');
  const launcher =
    "const { spawn } = require('node:child_process');" +
    "const c = spawn(process.execPath, [process.argv[1]], { detached: true, stdio: 'ignore', windowsHide: true });" +
    "c.unref(); process.stdout.write(String(c.pid));";
  const res = spawnSync(process.execPath, ['-e', launcher, file], { encoding: 'utf-8', windowsHide: true, timeout: 15_000 });
  const pid = parseInt(res.stdout, 10);
  if (!Number.isFinite(pid)) throw new Error(`launcher failed: ${res.stderr}`);
  pids.push(pid);
  return pid;
}

function stop(dataDir: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, SUVEREN_DATA_DIR: dataDir, SUVEREN_CP_PORT: '19763', SUVEREN_MCP_PORT: '19764' };
  delete env.SUVEREN_AS_URL;
  const res = spawnSync(process.execPath, [CLI, 'stop'], { env, encoding: 'utf-8', timeout: 60_000 });
  return { status: res.status ?? -1, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

/** A data folder with gateway.pid (a bare number, as every CLI writes it) and, if given, the start-time record. */
function dataDirWithPidFile(r: string, pid: number, startTime: string | null = null): string {
  const dir = join(r, 'data');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'gateway.pid'), String(pid));
  if (startTime) writeFileSync(join(dir, 'gateway.pid-start'), startRecordText(pid, startTime));
  return dir;
}

describe('suveren-gateway stop: a reused process id', () => {
  it('an old PID file (no start time) whose number now belongs to another program: that program keeps running', async () => {
    const r = root();
    const other = longRunning(r, 'other-program.js');
    const dir = dataDirWithPidFile(r, other);

    const res = stop(dir);
    expect(alive(other)).toBe(true);
    expect(res.out).toContain(`process ${other} is another program now`);
    expect(res.status).toBe(0);
    expect(existsSync(join(dir, 'gateway.pid'))).toBe(false);
  }, 90_000);

  it('a PID file with a start time: another process under that number is left alone, even one that runs a server.js', async () => {
    const r = root();
    // The gateway started, recorded its start time, and ended; later the system gave its number to another program.
    // (macOS reports start times to the second, so the two starts are more than a second apart.)
    const gateway = longRunning(r, 'gateway-that-ended.js');
    const recorded = processStartTime(gateway);
    expect(recorded).not.toBeNull();
    await new Promise((res) => setTimeout(res, 1100));
    const other = longRunning(r, 'server.js');
    const dir = dataDirWithPidFile(r, other, recorded);
    expect(processStartTime(other)).not.toBeNull();

    const res = stop(dir);
    expect(alive(other)).toBe(true);
    expect(res.out).toContain(`process ${other} is another program now`);
    expect(existsSync(join(dir, 'gateway.pid'))).toBe(false);
  }, 90_000);

  it('the gateway with a matching start time is stopped', async () => {
    const r = root();
    const gw = longRunning(r, 'server.js');
    await new Promise((res) => setTimeout(res, 300));
    const dir = dataDirWithPidFile(r, gw, processStartTime(gw));

    const res = stop(dir);
    expect(res.out).toContain(`suveren-gateway stopped (pid ${gw})`);
    expect(res.status).toBe(0);
    expect(await waitGone(gw)).toBe(true);
    expect(existsSync(join(dir, 'gateway.pid'))).toBe(false);
    expect(existsSync(join(dir, 'gateway.pid-start'))).toBe(false);
  }, 90_000);

  it('the gateway with an old PID file (no start time) is stopped: its command line runs server.js', async () => {
    const r = root();
    const gw = longRunning(r, 'server.js');
    await new Promise((res) => setTimeout(res, 300));
    const dir = dataDirWithPidFile(r, gw);

    const res = stop(dir);
    expect(res.out).toContain(`suveren-gateway stopped (pid ${gw})`);
    expect(res.status).toBe(0);
    expect(await waitGone(gw)).toBe(true);
  }, 90_000);
});

describe('suveren-gateway restart: a reused process id', () => {
  it('a PID file whose number now belongs to another program: restart leaves that program running and goes on to start', async () => {
    const r = root();
    const other = longRunning(r, 'other-program.js');
    const dir = dataDirWithPidFile(r, other);
    // The page's port is held, so the start that follows refuses at once instead of starting a gateway in the test.
    const { createServer } = await import('node:net');
    const holder = createServer();
    await new Promise<void>((ok) => holder.listen(19765, '127.0.0.1', () => ok()));
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, SUVEREN_DATA_DIR: dir, SUVEREN_PORT: '19765', SUVEREN_CP_PORT: '19765', SUVEREN_MCP_PORT: '19766' };
      delete env.SUVEREN_AS_URL;
      const res = spawnSync(process.execPath, [CLI, 'restart'], { env, encoding: 'utf-8', timeout: 60_000 });
      const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
      expect(out).not.toMatch(/SyntaxError/);
      expect(alive(other)).toBe(true);
      expect(out).not.toContain(`stopped (pid ${other})`);
      expect(existsSync(join(dir, 'gateway.pid'))).toBe(false);
    } finally {
      await new Promise<void>((ok) => holder.close(() => ok()));
    }
  }, 90_000);
});

describe('process identity helpers', () => {
  it('a process has a start time on this OS, stable between two reads, and different from another process', async () => {
    const r = root();
    const a = longRunning(r, 'a.js');
    await new Promise((res) => setTimeout(res, 1100));
    const b = longRunning(r, 'b.js');
    await new Promise((res) => setTimeout(res, 300));
    const ta = processStartTime(a);
    expect(ta).not.toBeNull();
    expect(processStartTime(a)).toBe(ta);
    expect(processStartTime(b)).not.toBe(ta);
  }, 90_000);

  it('a recorded start time of another kind (another way of reading it) is not proof of another program', async () => {
    const r = root();
    const gw = longRunning(r, 'server.js');
    const other = longRunning(r, 'other-program.js');
    await new Promise((res) => setTimeout(res, 300));
    // "x:" is no kind this OS reads, so the command line decides.
    expect(judgePid(gw, 'x:1')).toBe('ours');
    expect(judgePid(other, 'x:1')).toBe('other');
  }, 90_000);

  it('gateway.pid must hold a positive integer: 0, -1 or text are no pid', () => {
    expect(parsePid('4242\n')).toBe(4242);
    expect(parsePid('-1')).toBeNull();
    expect(parsePid('0')).toBeNull();
    expect(parsePid('123abc')).toBeNull();
    expect(parsePid('')).toBeNull();
  });

  it('gateway.pid stays a bare number; the start-time record applies only to the pid it names', () => {
    expect(startRecordText(4242, 'proc:123456')).toBe('4242 proc:123456\n');
    expect(parseStartRecord('4242 proc:123456\n', 4242)).toBe('proc:123456');
    expect(parseStartRecord('4242 ps:Tue Dec 29 16:39:31 2026', 4242)).toBe('ps:Tue Dec 29 16:39:31 2026');
    expect(parseStartRecord('4242 win:2026-12-29T10:00:00.0000000Z\r\n', 4242)).toBe('win:2026-12-29T10:00:00.0000000Z');
    // A record left over from an earlier start, for another pid, does not count.
    expect(parseStartRecord('4242 proc:123456', 4243)).toBeNull();
    expect(parseStartRecord('', 4242)).toBeNull();
    expect(parseStartRecord(null, 4242)).toBeNull();
  });

  it('the gateway command line on each OS', () => {
    expect(looksLikeGatewayCommand('/usr/local/bin/node /usr/local/lib/node_modules/@suveren/gateway/server.js')).toBe(true);
    expect(looksLikeGatewayCommand('"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\a b\\AppData\\Roaming\\npm\\node_modules\\@suveren\\gateway\\server.js" --autostart')).toBe(true);
    expect(looksLikeGatewayCommand('/usr/bin/node /home/a/app/other-server.js')).toBe(false);
    expect(looksLikeGatewayCommand('/usr/bin/python3 -m http.server')).toBe(false);
    expect(looksLikeGatewayCommand('/usr/bin/node /home/a/server.jsx')).toBe(false);
  });
});
