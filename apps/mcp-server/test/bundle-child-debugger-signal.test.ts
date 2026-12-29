/**
 * The control plane (unlocked vault) and the MCP server (every connector login) must not open a debugger on SIGUSR1.
 * Any program running as the same user may send that signal; without `--disable-sigusr1` Node then listens on
 * 127.0.0.1:9229 and whoever connects runs code inside the process (security review, connector report).
 *
 * Runs the real `bundle/server.js` (copied next to its `lib/`, with two stand-in children), sends each child SIGUSR1
 * and asks it whether its debugger is open, then sends the supervisor itself SIGUSR1 (it holds the internal secret).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const BUNDLE = resolve(__dirname, '..', '..', '..', 'bundle');
const CHILDREN = ['control-plane', 'mcp-server'] as const;
// Writes its pid and Node flags, then answers "is my debugger open?" once the test drops a `.check` file.
const STAND_IN = `import { writeFileSync, existsSync } from 'node:fs';
import inspector from 'node:inspector';
const name = process.argv[1].split(/[\\\\/]/).slice(-2, -1)[0];
const out = process.env.STAND_IN_OUT + '.' + name;
writeFileSync(out, JSON.stringify({ pid: process.pid, execArgv: process.execArgv }));
const t = setInterval(() => {
  if (existsSync(process.env.STAND_IN_OUT + '.check')) {
    writeFileSync(out + '.debugger', String(inspector.url() ?? 'closed'));
    clearInterval(t);
  }
}, 50);
setTimeout(() => process.exit(0), 60000);
`;

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

async function waitFor(paths: string[], ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (paths.every((p) => existsSync(p))) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

describe('bundle/server.js starts its children with the debugger signal off', () => {
  it('control plane and MCP server: --disable-sigusr1; SIGUSR1 opens no debugger there nor in the supervisor', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bundle-sigusr1-')));
    dirs.push(root);
    mkdirSync(join(root, 'bundle'), { recursive: true });
    cpSync(join(BUNDLE, 'server.js'), join(root, 'bundle', 'server.js'));
    cpSync(join(BUNDLE, 'lib'), join(root, 'bundle', 'lib'), { recursive: true });
    writeFileSync(join(root, 'bundle', 'package.json'), '{"type":"module"}');
    for (const [d, f] of [['control-plane', 'index.mjs'], ['mcp-server', 'http.mjs']]) {
      mkdirSync(join(root, 'bundle', 'dist', d), { recursive: true });
      writeFileSync(join(root, 'bundle', 'dist', d, f), STAND_IN);
    }
    const out = join(root, 'out');
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'windir', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'ProgramData', 'ProgramFiles', 'ComSpec', 'PATHEXT']
        .filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])),
      SUVEREN_DATA_DIR: join(root, 'data'),
      SUVEREN_CP_PORT: '38412',
      SUVEREN_MCP_PORT: '38441',
      SUVEREN_INSTALL_SETTINGS_FILE: join(root, 'install-settings.json'),
      SUVEREN_POLICY_FILE: join(root, 'no-policy.json'),
      STAND_IN_OUT: out,
    };
    writeFileSync(env.SUVEREN_POLICY_FILE!, '{}');
    // --inspect-port=0: if SIGUSR1 opened the supervisor's debugger it would take a free port, never 9229 (and say so on stderr).
    const gw = spawn(process.execPath, ['--inspect-port=0', join(root, 'bundle', 'server.js')], { env, stdio: ['ignore', 'ignore', 'pipe', 'ignore'] });
    let stderr = '';
    gw.stderr!.on('data', (b) => { stderr += String(b); });
    try {
      expect(await waitFor(CHILDREN.map((c) => `${out}.${c}`), 20_000), stderr).toBe(true);
      const started = Object.fromEntries(CHILDREN.map((c) => [c, JSON.parse(readFileSync(`${out}.${c}`, 'utf8')) as { pid: number; execArgv: string[] }]));
      // Every Node the gateway supports (22.14 and newer, the image's 22.23.5) knows the flag; this test's Node does.
      expect(process.allowedNodeEnvironmentFlags.has('--disable-sigusr1')).toBe(true);
      for (const c of CHILDREN) expect(started[c]!.execArgv, c).toContain('--disable-sigusr1');
      if (process.platform !== 'win32') {
        for (const c of CHILDREN) process.kill(started[c]!.pid, 'SIGUSR1');
        // The supervisor holds the internal secret, and nothing starts it with the flag (CLI, launchd, systemd, Docker).
        process.kill(gw.pid!, 'SIGUSR1');
        await new Promise((r) => setTimeout(r, 500));
        writeFileSync(`${out}.check`, '');
        expect(await waitFor(CHILDREN.map((c) => `${out}.${c}.debugger`), 10_000), stderr).toBe(true);
        for (const c of CHILDREN) expect(readFileSync(`${out}.${c}.debugger`, 'utf8'), c).toBe('closed');
        expect(gw.exitCode, stderr).toBeNull();
        expect(stderr).not.toContain('Debugger listening');
      }
    } finally {
      gw.kill('SIGKILL');
      for (const c of CHILDREN) {
        try { process.kill((JSON.parse(readFileSync(`${out}.${c}`, 'utf8')) as { pid: number }).pid, 'SIGKILL'); } catch { /* gone */ }
      }
    }
  }, 40_000);
});
