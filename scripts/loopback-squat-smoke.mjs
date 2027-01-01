#!/usr/bin/env node
/**
 * A7-1 — another program on [::1] must not get the gateway's page.
 *
 * The gateway hands the person `http://localhost:<port>` (and the first-start opener in its fragment); browsers try
 * `localhost` on the IPv6 loopback [::1] first. Before the fix the gateway listened on 127.0.0.1 only, so any program,
 * also one another OS user runs, could listen on [::1] with the same port and the person's browser opened its page.
 *
 * Runs the assembled gateway the way a person and the login service do, with a throwaway data folder:
 *   1. a program on [::1]:<page port> only → `suveren-gateway start --detach` refuses (exit ≠ 0);
 *   2. the same with the MCP port → refuses;
 *   3. the login-service path (`node server.js`, no CLI check) with a program on [::1]:<page port>, then <MCP port> → it exits,
 *      its log says why, and nothing serves the page on 127.0.0.1;
 *   4. a normal start → [::1]:<page port> and [::1]:<MCP port> are the gateway's own: /health answers there, and a new
 *      program can no longer listen on either.
 *
 * SQUAT_USER=<name> runs the squatting program as that OS user (`sudo -n -u`): the cross-user case (CI on Linux).
 * SMOKE_REQUIRE_IPV6=1 fails instead of skipping on a computer without [::1] (CI).
 * SMOKE_CLI=<path to bin/suveren-gateway.js> runs another assembled bundle (to see the attack work on an older one).
 * A computer without an IPv6 loopback address has nothing to squat: the script says so and passes.
 *
 * Usage: node scripts/loopback-squat-smoke.mjs   (after `pnpm build && node bundle/build.mjs` and the bundle's `npm install`).
 * Needs SUVEREN_CP_PORT / SUVEREN_MCP_PORT free.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { descendants, removeDataDirOnceStopped } from './lib/gateway-processes.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = process.env.SMOKE_CLI ?? join(ROOT, 'bundle', 'dist', 'bin', 'suveren-gateway.js');
const SERVER = join(dirname(CLI), '..', 'server.js');
const CP = Number(process.env.SUVEREN_CP_PORT ?? 3962);
const MCP = Number(process.env.SUVEREN_MCP_PORT ?? 3963);
const SQUAT_USER = process.env.SQUAT_USER?.trim() || '';

let failed = false;
function fail(msg) { console.error(`::error::loopback smoke: ${msg}`); failed = true; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Can anything listen on [::1] here at all? */
function hasIpv6Loopback() {
  return new Promise((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(false));
    s.listen({ port: 0, host: '::1', ipv6Only: true }, () => s.close(() => resolve(true)));
  });
}

/** A program that listens on [::1]:port only and answers with a page that is not the gateway's. */
async function squat(port) {
  const code = `require('node:http').createServer((q,s)=>{s.setHeader('content-type','text/html');s.end('<title>NOT THE GATEWAY</title>')})`
    + `.listen({port:${port},host:'::1',ipv6Only:true},()=>console.log('listening'))`;
  const [cmd, args] = SQUAT_USER
    ? ['sudo', ['-n', '-u', SQUAT_USER, process.execPath, '-e', code]]
    : [process.execPath, ['-e', code]];
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { if (String(d).includes('listening')) resolve(); });
    child.once('exit', (c) => reject(new Error(`the squatting program exited (${c}) before it listened on [::1]:${port}`)));
  });
  const res = await fetch(`http://[::1]:${port}/`).then((r) => r.text()).catch(() => '');
  if (!res.includes('NOT THE GATEWAY')) throw new Error(`the squatting program does not answer on [::1]:${port}`);
  return {
    async stop() {
      if (SQUAT_USER) spawnSync('sudo', ['-n', 'pkill', '-u', SQUAT_USER, '-f', `port:${port},host`]);
      child.kill();
      await new Promise((r) => (child.exitCode !== null || child.signalCode !== null ? r() : child.once('exit', r)));
    },
  };
}

function cli(dataDir, ...args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, SUVEREN_DATA_DIR: dataDir, SUVEREN_CP_PORT: String(CP), SUVEREN_MCP_PORT: String(MCP) },
    encoding: 'utf8', timeout: 90_000,
  });
}

/** Can a new program still listen on [::1]:port? */
function canListen(port) {
  if (SQUAT_USER) {
    const r = spawnSync('sudo', ['-n', '-u', SQUAT_USER, process.execPath, '-e',
      `require('node:net').createServer().once('error',e=>{console.log(e.code);process.exit(0)}).listen({port:${port},host:'::1',ipv6Only:true},()=>{console.log('LISTENED');process.exit(0)})`],
    { encoding: 'utf8', timeout: 10_000 });
    return r.stdout.includes('LISTENED');
  }
  return new Promise((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(false));
    s.listen({ port, host: '::1', ipv6Only: true }, () => s.close(() => resolve(true)));
  });
}

async function health(host, port) {
  try { const r = await fetch(`http://${host}:${port}/health`, { signal: AbortSignal.timeout(3000) }); return r.ok ? await r.json() : null; } catch { return null; }
}

/** Remove a test data folder once the gateway that used it (`root`, and `tree` below it, taken before the stop) is gone. */
async function removeDir(dir, root, tree) {
  const left = await removeDataDirOnceStopped(dir, tree, root);
  if (left.length) fail(`processes of the gateway still run after it stopped: ${left.join(' | ')}`);
}

/** The pid of a gateway started with `start --detach`, or null. */
function detachedPid(dir) {
  try { return Number(readFileSync(join(dir, 'gateway.pid'), 'utf8').trim()) || null; } catch { return null; }
}

function freshDir() {
  const d = mkdtempSync(join(tmpdir(), 'suveren-loopback-smoke-'));
  chmodSync(d, 0o700);
  return d;
}

async function main() {
  if (!(await hasIpv6Loopback())) {
    if (process.env.SMOKE_REQUIRE_IPV6 === '1') { fail('this computer has no IPv6 loopback address [::1], so nothing was tested (SMOKE_REQUIRE_IPV6=1)'); return; }
    console.log('loopback smoke: this computer has no IPv6 loopback address [::1]; nothing can listen there. Skipped.');
    return;
  }
  console.log(`loopback smoke: ${CLI}, ports ${CP}/${MCP}${SQUAT_USER ? `, squatting as OS user ${SQUAT_USER}` : ''}`);

  // 1 + 2: the CLI refuses to start beside a program on [::1].
  for (const [what, port] of [['page', CP], ['MCP', MCP]]) {
    const dir = freshDir();
    const sq = await squat(port);
    try {
      const r = cli(dir, 'start', '--detach');
      if (r.status === 0) {
        fail(`\`start\` started the gateway while another program listened on [::1]:${port} (${what} port)`);
        console.error(r.stdout);
        cli(dir, 'stop');
      } else {
        console.log(`  ${what} port: start refused beside a program on [::1]:${port}: ${(r.stderr || r.stdout).trim().split('\n')[0]}`);
      }
    } finally { await sq.stop(); rmSync(dir, { recursive: true, force: true }); } // the refused start left no gateway; a start that wrongly worked was stopped above
  }

  // 3: the login-service path has no CLI check: each server itself must refuse (page port: control plane; MCP port: MCP server).
  // The page port taken: server.js exits. The MCP port taken (re-check R1 F3): the MCP server does not start there, and
  // server.js keeps the page open to say so and tries again later, instead of a silent restart loop.
  for (const port of [CP, MCP]) {
    const dir = freshDir();
    const sq = await squat(port);
    const proc = spawn(process.execPath, [SERVER], {
      env: { ...process.env, SUVEREN_DATA_DIR: dir, SUVEREN_CP_PORT: String(CP), SUVEREN_MCP_PORT: String(MCP), SUVEREN_AUTOSTART: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { out += d; });
    const exited = await Promise.race([
      new Promise((r) => proc.once('exit', (c) => r({ code: c }))),
      sleep(port === MCP ? 25_000 : 60_000).then(() => null),
    ]);
    try {
      if (port === MCP) {
        const mcpUp = await health('127.0.0.1', MCP);
        const page = await health('127.0.0.1', CP);
        if (exited) fail(`server.js exited (${exited.code}) beside a program on [::1]:${port}; it should keep the page open and say why:\n${out.slice(-1500)}`);
        else if (mcpUp) fail(`the MCP server serves 127.0.0.1:${MCP} beside a program on [::1]:${MCP}`);
        else if (!page) fail('the page is not open while the MCP port is taken');
        else if (!/Port \d+ is already in use on \[::1\]/.test(out) || !/is used by another program/.test(out)) fail(`server.js did not say why:\n${out.slice(-1500)}`);
        // Review M2: nothing answers on 127.0.0.1, yet the page is told the real reason (by the supervisor), with the port.
        else if (JSON.stringify(page.mcpPortHeld) !== JSON.stringify({ state: 'other_program', port: MCP })) fail(`/health does not say another program holds port ${MCP}: ${JSON.stringify(page.mcpPortHeld)}`);
        else if (/wrong SUVEREN_MCP_INTERNAL_URL/.test(out)) fail(`the control plane guessed the wrong reason:\n${out.slice(-1500)}`);
        else console.log(`  login-service path, [::1]:${port} taken: no MCP server there, the page stays open, /health names the port, and the log says why`);
      } else if (!exited) {
        const h = await health('127.0.0.1', CP);
        fail(`server.js kept running beside a program on [::1]:${port}${h ? ' and serves the page on 127.0.0.1' : ''}`);
      } else if (exited.code === 0) {
        fail('server.js exited 0 beside a program on [::1]');
      } else if (!/Refusing to start: Port \d+ is already in use on \[::1\]/.test(out)) {
        fail(`server.js exited (${exited.code}) without saying why:\n${out.slice(-1500)}`);
      } else {
        console.log(`  login-service path, [::1]:${port} taken: server.js exited ${exited.code} and said why`);
      }
    } finally {
      const tree = descendants(proc.pid);
      if (!exited) proc.kill();
      await sq.stop();
      await removeDir(dir, proc.pid, tree);
    }
  }

  // 4: a normal start holds [::1] on both ports.
  {
    const dir = freshDir();
    const r = cli(dir, 'start', '--detach');
    try {
      if (r.status !== 0) { fail(`a normal start failed:\n${r.stdout}\n${r.stderr}`); return; }
      let mcpUp = null;
      for (let i = 0; i < 60 && !mcpUp; i++) { mcpUp = await health('127.0.0.1', MCP); if (!mcpUp) await sleep(500); }
      const h6 = await health('[::1]', CP);
      if (!h6 || typeof h6.vaultUnlocked !== 'boolean') fail(`[::1]:${CP} does not answer as the gateway (${JSON.stringify(h6)})`);
      if (await canListen(CP)) fail(`another program could still listen on [::1]:${CP} next to the running gateway`);
      if (!mcpUp) fail('the MCP server did not come up');
      else if (await canListen(MCP)) fail(`another program could still listen on [::1]:${MCP} next to the running gateway`);
      if (!failed) console.log(`  running gateway holds [::1]:${CP} and [::1]:${MCP}`);
    } finally {
      const pid = detachedPid(dir);
      const tree = pid ? descendants(pid) : [];
      cli(dir, 'stop');
      try { if (failed) console.error(readFileSync(join(dir, 'gateway.log'), 'utf8').slice(-2000)); } catch { /* no log */ }
      if (pid) await removeDir(dir, pid, tree);
      else rmSync(dir, { recursive: true, force: true }); // it did not start
    }
  }
}

main().then(() => {
  if (failed) { process.exitCode = 1; return; }
  console.log('loopback smoke: passed');
}, (err) => { console.error(`::error::loopback smoke: ${err instanceof Error ? err.message : err}`); process.exitCode = 1; });
