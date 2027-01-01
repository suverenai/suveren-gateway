#!/usr/bin/env node
/**
 * Security re-check R1, F3: another program holds the MCP port when the gateway starts.
 *
 * Before: the MCP server crashed on the taken port, the supervisor stopped both halves, the login service started them
 * again, in a loop, and nothing said why (12 restarts in 2 minutes under launchd; each start handed the program a fresh
 * internal secret, closed by R1 F1). Now, on the login-service path (`node server.js`):
 *   1. with a program on 127.0.0.1:<MCP port>, server.js keeps running, the page port answers, and the log says plainly
 *      that another program uses the port (MCP server) and answers there (control plane);
 *   2. the unauthenticated /health says so with the port (and only that), the signed-in /mcp/health refuses without a
 *      session, and `status` says the AI connection is not running (SMOKE_HEALTH_OUT=<file>: that /health answer is
 *      written there; apps/ui McpPortHeldBanner.test.tsx renders the banner from it);
 *   3. once that program is gone, the MCP server starts by itself on the next try, and /health no longer says it.
 *
 * SMOKE_SERVER=<path to server.js> runs another assembled bundle. Needs SUVEREN_CP_PORT / SUVEREN_MCP_PORT free.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, chmodSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = process.env.SMOKE_SERVER ?? join(ROOT, 'bundle', 'dist', 'server.js');
const CLI = join(dirname(SERVER), 'bin', 'suveren-gateway.js');
const CP = Number(process.env.SUVEREN_CP_PORT ?? 3966);
const MCP = Number(process.env.SUVEREN_MCP_PORT ?? 3967);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const fail = (m) => { console.error(`::error::port-held smoke: ${m}`); failed = true; };

const WIN = process.platform === 'win32';

/** pid, parent pid and command line of every process. */
function processTable() {
  if (WIN) {
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.CommandLine)" }'],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    return (r.stdout ?? '').split(/\r?\n/).filter(Boolean).map((l) => { const [pid, ppid, ...c] = l.split('\t'); return { pid: Number(pid), ppid: Number(ppid), cmd: c.join('\t') }; });
  }
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return (r.stdout ?? '').split('\n').filter((l) => l.trim()).map((l) => { const m = l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/); return m ? { pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] } : null; }).filter(Boolean);
}

/** The pids below `root` (not `root` itself). */
function descendants(root, table = processTable()) {
  const out = [];
  const queue = [root];
  while (queue.length) {
    const p = queue.shift();
    for (const row of table) if (row.ppid === p && row.pid !== root && !out.includes(row.pid)) { out.push(row.pid); queue.push(row.pid); }
  }
  return out;
}

/** Stop the gateway the way the product does on this platform (bundle/bin/suveren-gateway.js stop): on Windows a
 * signal is TerminateProcess of server.js alone, so the whole tree goes with taskkill /T; elsewhere SIGTERM, and
 * server.js stops both halves. */
async function stopGateway(sup) {
  const gone = new Promise((r) => sup.once('exit', r));
  if (WIN) spawnSync('taskkill', ['/PID', String(sup.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else sup.kill('SIGTERM');
  await Promise.race([gone, sleep(15_000)]);
  if (sup.exitCode === null && sup.signalCode === null) { fail('server.js did not stop within 15 s'); try { sup.kill('SIGKILL'); } catch { /* gone */ } }
}

/** Wait (bounded) until none of `pids`, nor anything below them or below `root`, runs any more; what is left. */
async function waitGone(pids, root, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const table = processTable();
    const watch = new Set([...pids, ...descendants(root, table)]);
    for (const pid of [...watch]) for (const d of descendants(pid, table)) watch.add(d);
    const left = table.filter((row) => watch.has(row.pid));
    if (!left.length || Date.now() > end) return left;
    await sleep(500);
  }
}

/** Remove the data folder; on Windows a handle can be released a moment after its process ended: retry, bounded. */
async function removeDir(path) {
  for (let i = 0; ; i++) {
    try { rmSync(path, { recursive: true, force: true }); return; } catch (err) {
      if (i >= 20 || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(err.code)) throw err;
      await sleep(500);
    }
  }
}

async function health(port) {
  try { const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) }); return r.ok ? await r.json() : null; } catch { return null; }
}

async function main() {
  const squatter = createServer((_q, s) => { s.setHeader('content-type', 'application/json'); s.end('{"ok":true}'); });
  await new Promise((r) => squatter.listen(MCP, '127.0.0.1', r));
  const dir = mkdtempSync(join(tmpdir(), 'suveren-port-held-smoke-'));
  chmodSync(dir, 0o700);
  const sup = spawn(process.execPath, [SERVER], {
    env: { ...process.env, SUVEREN_DATA_DIR: dir, SUVEREN_CP_PORT: String(CP), SUVEREN_MCP_PORT: String(MCP) },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let out = '';
  sup.stdout.on('data', (d) => { out += d; });
  sup.stderr.on('data', (d) => { out += d; });
  let exited = null;
  sup.once('exit', (c) => { exited = { code: c }; });
  try {
    await sleep(25_000);
    if (exited) fail(`server.js exited (${exited.code}) while another program held the MCP port:\n${out.slice(-2000)}`);
    else if (!(await health(CP))) fail('the page port does not answer while the MCP port is held');
    else if (!/Port \d+ is already used by another program/.test(out)) fail(`the MCP server did not say the port is used by another program:\n${out.slice(-2000)}`);
    else if (!/is used by another program, so the AI connection is not running/.test(out)) fail(`the supervisor did not say why the AI connection is not running:\n${out.slice(-2000)}`);
    else console.log('port-held smoke: held port: server.js stays up, the page answers, the log says why');
    // Review M1/M3: the unauthenticated /health carries the state and the port (nothing else), for the sign-in screen.
    const held = await health(CP);
    if (JSON.stringify(held?.mcpPortHeld) !== JSON.stringify({ state: 'other_program', port: MCP })) {
      fail(`/health does not say another program holds port ${MCP}: ${JSON.stringify(held?.mcpPortHeld)}`);
    } else {
      console.log(`port-held smoke: /health says another program holds port ${MCP}`);
      // The banner test (apps/ui McpPortHeldBanner.test.tsx) renders from this real answer.
      if (process.env.SMOKE_HEALTH_OUT) writeFileSync(process.env.SMOKE_HEALTH_OUT, JSON.stringify(held));
    }
    // The signed-in answer is behind the page session; while the port is held nobody can sign in (the hand-off to the
    // MCP server cannot finish), so it only refuses here.
    // (No Authority Server is set here, so the refusal is that one: 503 as_not_configured; with one it is 401.)
    const signedIn = await fetch(`http://127.0.0.1:${CP}/mcp/health`).catch(() => null);
    const signedInBody = signedIn ? await signedIn.text() : '';
    if (!signedIn || ![401, 503].includes(signedIn.status) || signedInBody.includes('mcp_port_other_program')) {
      fail(`GET /mcp/health without a session answered ${signedIn?.status} ${signedInBody}`);
    }
    // Review low: `status` must not read as all fine in the wait state.
    const st = spawnSync(process.execPath, [CLI, 'status'], { env: { ...process.env, SUVEREN_DATA_DIR: dir, SUVEREN_CP_PORT: String(CP), SUVEREN_MCP_PORT: String(MCP) }, encoding: 'utf8', windowsHide: true });
    if (!st.stdout.includes(`AI connection: not working. Another program uses port ${MCP}, so your AI cannot reach the gateway.`)) fail(`\`status\` does not say the AI connection is not running:\n${st.stdout}${st.stderr}`);
    else console.log('port-held smoke: `status` says the AI connection is not running, and why');
    const restarts = (out.match(/\] Start-up checks done/g) ?? []).length;
    console.log(`port-held smoke: MCP server start attempts so far: ${restarts}`);

    await new Promise((r) => squatter.close(r));
    if (!failed) {
      let up = null;
      const t0 = Date.now();
      while (!up && Date.now() - t0 < 40_000) { up = await health(MCP); if (!up) await sleep(1000); }
      if (!up) fail(`the MCP server did not start within 40 s after the port was free:\n${out.slice(-2000)}`);
      else console.log(`port-held smoke: port free: the MCP server started by itself after ${((Date.now() - t0) / 1000).toFixed(0)} s`);
      if (up) {
        await sleep(1000); // the supervisor's word reaches the control plane right after the MCP server listens
        const after = await health(CP);
        if (after && 'mcpPortHeld' in after) fail(`/health still says the port is held after the MCP server started: ${JSON.stringify(after.mcpPortHeld)}`);
        else console.log('port-held smoke: /health no longer says the port is held');
      }
    }
  } finally {
    try { squatter.close(); } catch { /* closed */ }
    // Every process this gateway started (both halves, connectors, a connector install and its npm), taken before the
    // stop: none may outlive it. Windows keeps the parent id of an orphan, so the tree is found there after the stop too.
    const tree = new Set(descendants(sup.pid));
    if (!exited) await stopGateway(sup);
    const left = await waitGone(tree, sup.pid, 20_000);
    if (left.length) {
      fail(`processes of the gateway still run after it stopped: ${left.map((p) => `${p.pid} ${p.cmd}`).join(' | ')}`);
      for (const p of left) { try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ } }
    }
    await removeDir(dir);
  }
  if (failed) process.exit(1);
  console.log('port-held smoke: passed');
}

main().catch((err) => { console.error(`::error::port-held smoke: ${err.message}`); process.exit(1); });
