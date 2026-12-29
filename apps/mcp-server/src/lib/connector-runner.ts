/**
 * How the gateway starts a shipped connector: `node --disable-sigusr1 --import <loader> <the connector's own file> ...args`,
 * with the connector's credentials on a pipe at file descriptor 3, never in its environment.
 *
 * Why: anything running as the same person can read another program's starting environment (`ps eww`, `ps -E`,
 * `/proc/<pid>/environ`), so one connector could read another's live credential (security review A5-1). A value set inside
 * the process after it started is not part of that starting environment. Measured on macOS and Linux
 * (temp/1.0/connector-hardening-design.md): a launcher that reads the pipe and then starts the connector with the value in
 * its environment leaks again; only a loader running inside the connector's own process does not.
 *
 * The loader reads the pipe once, closes it and puts the values into `process.env`, so connectors keep reading
 * `process.env.X` unchanged. It is a constant of this file, given to Node as a `data:` URL: no file on disk a connector
 * could replace. It also takes the home-folder lookups (`~/.node_modules`, `~/.node_libraries`) out of CommonJS resolution,
 * so nothing placed there can be loaded by the connector (ES modules never look there).
 *
 * `--disable-sigusr1`: a Node process opens its debugger on SIGUSR1, which any same-user process may send; through it the
 * connector's `process.env` would be readable again. Older Node 22 releases do not know the flag; then the connector starts
 * without it (logged once).
 *
 * Not covered, stated in docs/security.md: the memory of a running connector (readable by the same user where the system
 * allows it, e.g. Linux without ptrace restrictions), the pipe in the moment before the connector read it (Linux
 * `/proc/<pid>/fd/3`), and helpers the connector starts itself (they inherit `process.env`).
 */

/** Read by the loader; only says THAT values wait on the descriptor. Never a value itself. */
export const SECRETS_FD_VAR = 'SUVEREN_CONNECTOR_SECRETS_FD';
export const SECRETS_FD = 3;
const MAX_SECRETS_BYTES = 1024 * 1024;

/**
 * The loader, as ES module source. Kept self-contained (only `node:` builtins): it runs in the connector's process before
 * the connector's own code. Mirrors internal-secret.ts's read loop (Windows reports the closed end of a pipe as EOF; a
 * pipe that has nothing yet answers EAGAIN).
 */
export const LOADER_SOURCE = `
import { readSync, closeSync } from 'node:fs';
import Module from 'node:module';
const fdName = ${JSON.stringify(SECRETS_FD_VAR)};
const raw = process.env[fdName];
delete process.env[fdName];
// CommonJS global folders: without HOME/USERPROFILE and NODE_PATH, Module._initPaths keeps only Node's own lib folder.
try {
  const keep = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  delete process.env.NODE_PATH;
  if (process.platform === 'win32') process.env.USERPROFILE = ''; else process.env.HOME = '';
  try { Module._initPaths(); } finally {
    for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
} catch { /* an internal Node detail; the shipped-file check still sees the folders */ }
if (raw !== undefined) {
  const fd = Number(raw);
  if (!Number.isInteger(fd) || fd < 3) throw new Error('connector start: bad secrets descriptor');
  const chunks = []; let size = 0;
  const buf = Buffer.alloc(16384);
  const nap = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 10000;
  for (;;) {
    let n;
    try { n = readSync(fd, buf, 0, buf.length, null); } catch (err) {
      if (err && err.code === 'EOF') break;
      if (!err || err.code !== 'EAGAIN') throw err;
      if (Date.now() > deadline) throw new Error('connector start: the credentials did not arrive');
      Atomics.wait(nap, 0, 0, 5);
      continue;
    }
    if (n === 0) break;
    size += n;
    if (size > ${MAX_SECRETS_BYTES}) throw new Error('connector start: too much on the credentials pipe');
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  try { closeSync(fd); } catch { /* already closed */ }
  const values = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  for (const [k, v] of Object.entries(values)) if (typeof v === 'string') process.env[k] = v;
}
`;

const LOADER_URL = `data:text/javascript;base64,${Buffer.from(LOADER_SOURCE, 'utf8').toString('base64')}`;

let warnedNoFlag = false;

/** Does the Node at `process.execPath` (this one) know `--disable-sigusr1`? */
export function nodeKnowsDisableSigusr1(): boolean {
  return process.allowedNodeEnvironmentFlags.has('--disable-sigusr1');
}

/** The command and arguments that start `entryFile` through the loader. `entryFile` must be an absolute path. */
export function connectorRunnerCommand(entryFile: string, args: readonly string[], log: (l: string) => void = (l) => console.error(l)): { command: string; args: string[] } {
  const flags: string[] = [];
  if (nodeKnowsDisableSigusr1()) flags.push('--disable-sigusr1');
  else if (!warnedNoFlag) {
    warnedNoFlag = true;
    log(`[Connectors] this Node (${process.version}) does not know --disable-sigusr1: connectors start with their debugger signal on`);
  }
  return { command: process.execPath, args: [...flags, '--import', LOADER_URL, entryFile, ...args] };
}
