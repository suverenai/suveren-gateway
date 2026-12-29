#!/usr/bin/env node
/**
 * Security re-check R1, F3: another program holds the MCP port when the gateway starts.
 *
 * Before: the MCP server crashed on the taken port, the supervisor stopped both halves, the login service started them
 * again, in a loop, and nothing said why (12 restarts in 2 minutes under launchd; each start handed the program a fresh
 * internal secret, closed by R1 F1). Now, on the login-service path (`node server.js`):
 *   1. with a program on 127.0.0.1:<MCP port>, server.js keeps running, the page port answers, and the log says plainly
 *      that another program uses the port (MCP server) and answers there (control plane);
 *   2. once that program is gone, the MCP server starts by itself on the next try.
 *
 * SMOKE_SERVER=<path to server.js> runs another assembled bundle. Needs SUVEREN_CP_PORT / SUVEREN_MCP_PORT free.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = process.env.SMOKE_SERVER ?? join(ROOT, 'bundle', 'dist', 'server.js');
const CP = Number(process.env.SUVEREN_CP_PORT ?? 3966);
const MCP = Number(process.env.SUVEREN_MCP_PORT ?? 3967);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const fail = (m) => { console.error(`::error::port-held smoke: ${m}`); failed = true; };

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
    const restarts = (out.match(/\] Start-up checks done/g) ?? []).length;
    console.log(`port-held smoke: MCP server start attempts so far: ${restarts}`);

    await new Promise((r) => squatter.close(r));
    if (!failed) {
      let up = null;
      const t0 = Date.now();
      while (!up && Date.now() - t0 < 40_000) { up = await health(MCP); if (!up) await sleep(1000); }
      if (!up) fail(`the MCP server did not start within 40 s after the port was free:\n${out.slice(-2000)}`);
      else console.log(`port-held smoke: port free: the MCP server started by itself after ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    }
  } finally {
    try { squatter.close(); } catch { /* closed */ }
    if (!exited) { sup.kill('SIGTERM'); await Promise.race([new Promise((r) => sup.once('exit', r)), sleep(15_000)]); }
    if (sup.exitCode === null && sup.signalCode === null) { try { sup.kill('SIGKILL'); } catch { /* gone */ } }
    await sleep(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
  if (failed) process.exit(1);
  console.log('port-held smoke: passed');
}

main().catch((err) => { console.error(`::error::port-held smoke: ${err.message}`); process.exit(1); });
