#!/usr/bin/env node
/**
 * B1 — the shipped bundle fails closed until the Authority Server's protocol versions are known.
 *
 * Starts the assembled gateway the way a person does (`bundle/dist/bin/suveren-gateway.js start --detach --as-url …`) against a
 * stand-in Authority Server on 127.0.0.1 whose /api/as/compat gives no answer (503) at first, then answers. Checks, on the real
 * processes:
 *   1. both the control plane and the MCP server report `unreachable` (not compatible) while there is no answer;
 *   2. a change that hands out authority is refused by the control plane with `as_versions_unconfirmed` — before its sign-in check;
 *   3. once the server answers with a common version, both report `compatible` by themselves (the retry), and the same request
 *      now reaches the sign-in check (401);
 *   4. a stand-in that answers with no common version: `incompatible`, refused as `as_incompatible`;
 *   5. a stand-in without /api/as/compat (404, too old): `incompatible` too.
 *
 * Usage: node scripts/as-versions-smoke.mjs   (after `pnpm build && node bundle/build.mjs` and the bundle's `npm install`).
 * Needs SUVEREN_CP_PORT / SUVEREN_MCP_PORT free; uses its own throwaway data folder.
 */
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bundle', 'dist', 'bin', 'suveren-gateway.js');
const CP = Number(process.env.SUVEREN_CP_PORT ?? 3960);
const MCP = Number(process.env.SUVEREN_MCP_PORT ?? 3961);

function fail(msg) { console.error(`::error::as-versions smoke: ${msg}`); process.exitCode = 1; throw new Error(msg); }

async function standIn() {
  const as = { mode: 'down' };
  const server = createServer((req, res) => {
    if (req.url === '/api/as/compat') {
      if (as.mode === 'down') { res.writeHead(503).end(); return; }
      if (as.mode === 'gone') { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(as.mode === 'ok' ? { protocolVersion: '0.7', supportedVersions: ['0.7'] } : { protocolVersion: '0.6', supportedVersions: ['0.6'] }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' }).end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { as, server, url: `http://127.0.0.1:${server.address().port}` };
}

async function health(port) {
  try { return await (await fetch(`http://127.0.0.1:${port}/health`)).json(); } catch { return null; }
}

async function waitFor(what, fn, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

const statesAre = (s) => async () => {
  const [a, b] = [await health(CP), await health(MCP)];
  return a?.asVersions?.state === s && b?.asVersions?.state === s ? [a, b] : null;
};

async function grant() {
  const r = await fetch(`http://127.0.0.1:${CP}/api/mandate/sign`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  let body = {};
  try { body = await r.json(); } catch { /* not JSON */ }
  return { status: r.status, code: body.code ?? body.error };
}

function gateway(args, data) {
  const env = { ...process.env, SUVEREN_DATA_DIR: data, SUVEREN_CP_PORT: String(CP), SUVEREN_MCP_PORT: String(MCP) };
  delete env.SUVEREN_AS_URL;
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 120_000 });
  if (r.status !== 0 && args[0] === 'start') fail(`start failed: ${r.stdout}\n${r.stderr}`);
  return r;
}

async function round(mode, data) {
  const { as, server, url } = await standIn();
  as.mode = mode;
  try {
    gateway(['start', '--detach', '--as-url', url], data);
    return { as, url };
  } catch (e) { server.close(); throw e; }
  finally { as.server = server; }
}

const data1 = mkdtempSync(join(tmpdir(), 'as-versions-smoke-'));
const data2 = mkdtempSync(join(tmpdir(), 'as-versions-smoke-'));
const data3 = mkdtempSync(join(tmpdir(), 'as-versions-smoke-'));
let r1; let r2; let r3;
try {
  // 1–3: no answer, then an answer with a common version
  r1 = await round('down', data1);
  await waitFor('both processes to report unreachable', statesAre('unreachable'));
  const refused = await grant();
  if (refused.status !== 503 || refused.code !== 'as_versions_unconfirmed') fail(`while unreachable a grant answered ${refused.status} ${refused.code}`);
  console.log('unreachable: both processes refuse; a grant is refused with as_versions_unconfirmed');
  r1.as.mode = 'ok';
  await waitFor('both processes to report compatible after the retry', statesAre('compatible'), 90_000);
  const through = await grant();
  if (through.status !== 401) fail(`once compatible a grant without a session answered ${through.status} ${through.code} (expected the sign-in check, 401)`);
  console.log('compatible: reached by the retry in both processes; a grant now reaches the sign-in check');
  gateway(['stop'], data1);
  r1.as.server.close();

  // 4: an answer without a common version
  r2 = await round('old', data2);
  await waitFor('both processes to report incompatible', statesAre('incompatible'));
  const old = await grant();
  if (old.status !== 503 || old.code !== 'as_incompatible') fail(`incompatible: a grant answered ${old.status} ${old.code}`);
  console.log('incompatible: both processes refuse; a grant is refused with as_incompatible');
  gateway(['stop'], data2);
  r2.as.server.close();

  // 5: no /api/as/compat at all (404): too old, incompatible
  r3 = await round('gone', data3);
  await waitFor('both processes to report incompatible for a 404', statesAre('incompatible'));
  const gone = await grant();
  if (gone.status !== 503 || gone.code !== 'as_incompatible') fail(`404: a grant answered ${gone.status} ${gone.code}`);
  console.log('404: both processes report incompatible; a grant is refused with as_incompatible');
  gateway(['stop'], data3);
  r3.as.server.close();
  console.log('as-versions smoke: OK');
} finally {
  for (const [r, d] of [[r1, data1], [r2, data2], [r3, data3]]) {
    try { gateway(['stop'], d); } catch { /* already stopped */ }
    try { r?.as.server?.close(); } catch { /* closed */ }
    try { rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold a log open */ }
  }
}
