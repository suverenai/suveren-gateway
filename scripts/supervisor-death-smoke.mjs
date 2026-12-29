#!/usr/bin/env node
/**
 * Security re-check R1, F2: no half of the gateway outlives its supervisor.
 *
 * Runs the assembled gateway the way the login service does (`node server.js`, the secret over fd 3), with a
 * throwaway data folder, waits until the page port and the MCP port answer, then kills ONLY the supervising process
 * (SIGKILL; on Windows TerminateProcess), as a crash or `kill -9` would. Both ports must stop answering within
 * 20 seconds. Before the fix both halves kept serving with no parent (R1: parent pid 1, page fully working).
 *
 * SMOKE_SERVER=<path to server.js> runs another assembled bundle (to see it fail on an older one).
 * Usage: node scripts/supervisor-death-smoke.mjs  (after `pnpm build && node bundle/build.mjs` and the bundle's
 * `npm install`). Needs SUVEREN_CP_PORT / SUVEREN_MCP_PORT free.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = process.env.SMOKE_SERVER ?? join(ROOT, 'bundle', 'dist', 'server.js');
const CP = Number(process.env.SUVEREN_CP_PORT ?? 3964);
const MCP = Number(process.env.SUVEREN_MCP_PORT ?? 3965);
const WIN = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function answers(port) {
  try { await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) }); return true; } catch { return false; }
}

/** Stop whatever still listens on the two ports (only after a failure: the orphans this test is about). */
function killListeners() {
  for (const port of [CP, MCP]) {
    if (WIN) {
      spawnSync('powershell', ['-NoProfile', '-Command',
        `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }`]);
    } else {
      const r = spawnSync('lsof', ['-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' });
      for (const pid of (r.stdout ?? '').split('\n').map(Number).filter(Boolean)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    }
  }
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'suveren-supervisor-smoke-'));
  chmodSync(dir, 0o700);
  const env = { ...process.env, SUVEREN_DATA_DIR: dir, SUVEREN_CP_PORT: String(CP), SUVEREN_MCP_PORT: String(MCP) };
  const sup = spawn(process.execPath, [SERVER], { env, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
  let failed = false;
  try {
    const t0 = Date.now();
    while (!((await answers(CP)) && (await answers(MCP)))) {
      if (sup.exitCode !== null) throw new Error(`server.js exited (${sup.exitCode}) before both ports answered`);
      if (Date.now() - t0 > 120_000) throw new Error('the gateway did not answer on both ports within 120 s');
      await sleep(500);
    }
    console.log(`supervisor smoke: gateway up (page ${CP}, MCP ${MCP}); killing only the supervisor (pid ${sup.pid})`);
    process.kill(sup.pid, 'SIGKILL');
    const t1 = Date.now();
    let cpUp = true;
    let mcpUp = true;
    while (Date.now() - t1 < 20_000) {
      cpUp = await answers(CP);
      mcpUp = await answers(MCP);
      if (!cpUp && !mcpUp) break;
      await sleep(500);
    }
    if (cpUp || mcpUp) {
      failed = true;
      console.error(`::error::supervisor smoke: 20 s after the supervisor died, still answering: ${[cpUp && `page port ${CP}`, mcpUp && `MCP port ${MCP}`].filter(Boolean).join(', ')}`);
    } else {
      console.log(`supervisor smoke: both halves stopped ${((Date.now() - t1) / 1000).toFixed(1)} s after the supervisor died`);
    }
  } finally {
    if (sup.exitCode === null && sup.signalCode === null) { try { process.kill(sup.pid, 'SIGKILL'); } catch { /* gone */ } }
    killListeners();
    await sleep(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
  if (failed) process.exit(1);
}

main().catch((err) => { console.error(`::error::supervisor smoke: ${err.message}`); killListeners(); process.exit(1); });
