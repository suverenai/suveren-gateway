#!/usr/bin/env node
/**
 * Security re-check R1, F2: no half of the gateway outlives its supervisor.
 *
 * Runs the assembled gateway the way the login service does (`node server.js`, the secret over fd 3), with a
 * throwaway data folder, waits until the page port and the MCP port answer, then kills ONLY the supervising process
 * (SIGKILL; on Windows TerminateProcess), as a crash or `kill -9` would. Both ports must stop answering within
 * 20 seconds. Before the fix both halves kept serving with no parent (R1: parent pid 1, page fully working). A second
 * round starts with a saved CA file, where server.js runs itself twice; the outer process is the one killed.
 *
 * On Windows Node may already end a child together with its parent (a job object), so a pass there shows the end
 * state, not that the channel did it.
 *
 * SMOKE_SERVER=<path to server.js> runs another assembled bundle (to see it fail on an older one).
 * Usage: node scripts/supervisor-death-smoke.mjs  (after `pnpm build && node bundle/build.mjs` and the bundle's
 * `npm install`). Needs SUVEREN_CP_PORT / SUVEREN_MCP_PORT free.
 */
import { spawn, spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import { mkdtempSync, chmodSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { descendants, removeDataDirOnceStopped, onlyConnectorInstall } from './lib/gateway-processes.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = process.env.SMOKE_SERVER ?? join(ROOT, 'bundle', 'dist', 'server.js');
const CP = Number(process.env.SUVEREN_CP_PORT ?? 3964);
const MCP = Number(process.env.SUVEREN_MCP_PORT ?? 3965);
const WIN = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Does anything still accept connections on the port? Only a refused connection counts as closed (a slow answer is not). */
function answers(port) {
  return new Promise((resolve) => {
    const sock = connect({ port, host: '127.0.0.1' });
    sock.setTimeout(5000);
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('timeout', () => { sock.destroy(); resolve(true); });
    sock.once('error', (err) => resolve(err.code !== 'ECONNREFUSED'));
  });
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

async function round(label, withCaFile) {
  const dir = mkdtempSync(join(tmpdir(), 'suveren-supervisor-smoke-'));
  chmodSync(dir, 0o700);
  // A saved CA file makes server.js start itself a second time (one more supervisor layer); the outer one is killed.
  if (withCaFile) {
    writeFileSync(join(dir, 'ca.pem'), '-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n');
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ caFile: join(dir, 'ca.pem') }));
  }
  const env = { ...process.env, SUVEREN_DATA_DIR: dir, SUVEREN_CP_PORT: String(CP), SUVEREN_MCP_PORT: String(MCP) };
  const sup = spawn(process.execPath, [SERVER], { env, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
  let failed = false;
  let tree = [];
  try {
    const t0 = Date.now();
    while (!((await answers(CP)) && (await answers(MCP)))) {
      if (sup.exitCode !== null) throw new Error(`server.js exited (${sup.exitCode}) before both ports answered`);
      if (Date.now() - t0 > 120_000) throw new Error('the gateway did not answer on both ports within 120 s');
      await sleep(500);
    }
    console.log(`supervisor smoke (${label}): gateway up (page ${CP}, MCP ${MCP}); killing only the supervisor (pid ${sup.pid})`);
    tree = descendants(sup.pid); // both halves, a running connector or connector install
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
      console.error(`::error::supervisor smoke (${label}): 20 s after the supervisor died, still answering: ${[cpUp && `page port ${CP}`, mcpUp && `MCP port ${MCP}`].filter(Boolean).join(', ')}`);
    } else {
      console.log(`supervisor smoke (${label}): both halves stopped ${((Date.now() - t1) / 1000).toFixed(1)} s after the supervisor died`);
    }
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    if (sup.exitCode === null && sup.signalCode === null) { try { process.kill(sup.pid, 'SIGKILL'); } catch { /* gone */ } }
    if (failed) killListeners(); // only the orphans this test is about
    const left = await removeDataDirOnceStopped(dir, tree, sup.pid);
    // Known on Windows, not fixed: Windows ends the MCP server together with the supervisor (job object), so it cannot end a
    // connector install it was running, and that npm runs on by itself. Said loudly, ended here. Anything else left fails.
    if (WIN && onlyConnectorInstall(left)) console.error(`::warning::supervisor smoke (${label}): a connector install (npm) outlived the killed gateway: ${left.join(' | ')}`);
    else if (left.length) {
      failed = true;
      console.error(`::error::supervisor smoke (${label}): still running after the supervisor died: ${left.join(' | ')}`);
    }
  }
  return !failed;
}

/** The one tolerated leftover, checked on every run: a real one appears only now and then. */
function checkTolerated() {
  const npm = '"C:\\node\\node.exe" "C:\\node\\node_modules\\npm\\bin\\npm-cli.js"';
  const install = `12 ${npm} ci --ignore-scripts --no-fund --no-audit --loglevel http`;
  const conhost = '13 \\??\\C:\\WINDOWS\\system32\\conhost.exe 0x4';
  const cases = [
    [[install], true], [[install, conhost], true],
    [[], false], [[conhost], false], [[`12 ${npm} exec some-server`], false], [[`12 ${npm} ci`], false],
    [[install, '14 "C:\\node\\node.exe" server.js'], false], [[install, '15 node some-connector/dist/index.js'], false],
  ];
  for (const [left, want] of cases) if (onlyConnectorInstall(left) !== want) throw new Error(`onlyConnectorInstall(${JSON.stringify(left)}) is not ${want}`);
}

async function main() {
  checkTolerated();
  const plain = await round('plain start', false);
  const withCa = await round('saved CA file, two supervisor layers', true);
  if (!plain || !withCa) process.exit(1);
}

main().catch((err) => { console.error(`::error::supervisor smoke: ${err.message}`); process.exit(1); });
