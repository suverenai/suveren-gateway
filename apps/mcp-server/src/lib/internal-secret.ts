/**
 * The secret that opens the control plane <-> MCP server `/internal/*` routes.
 *
 * The installed gateway (bundle/server.js) makes one random secret per start and hands it to
 * both children over a pipe on file descriptor 3, then closes the pipe. It never goes into an
 * environment (readable by anything that can list the process) or onto a command line. The
 * child is told only THAT a secret waits on the descriptor (SUVEREN_INTERNAL_SECRET_FD=3).
 *
 * An explicit SUVEREN_INTERNAL_SECRET in the environment is still honoured where an operator
 * sets one on purpose (the test stacks start the two halves themselves); the installed
 * gateway never sets it. The same file sits in apps/control-plane/src/lib/ — keep the two equal.
 *
 * Read synchronously on purpose: the entry files are CommonJS under the development runner (no
 * top-level await), and nothing may serve a request before the secret is known.
 */
import { closeSync, readSync } from 'node:fs';

const MAX_SECRET_BYTES = 4096;
const READ_TIMEOUT_MS = 10_000;

let fromPipe: string | null = null;

/** Read the secret from the descriptor the supervisor named, once. Call before anything uses {@link internalSecret}. */
export function loadInternalSecret(env: NodeJS.ProcessEnv = process.env): void {
  const fd = Number(env.SUVEREN_INTERNAL_SECRET_FD);
  if (!Number.isInteger(fd) || fd < 3) return;
  delete env.SUVEREN_INTERNAL_SECRET_FD;
  const chunks: Buffer[] = [];
  let size = 0;
  const deadline = Date.now() + READ_TIMEOUT_MS;
  const nap = new Int32Array(new SharedArrayBuffer(4));
  const buf = Buffer.alloc(512);
  for (;;) {
    let n: number;
    try {
      n = readSync(fd, buf, 0, buf.length, null);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EOF') break; // Windows reports the closed end of a pipe this way
      if (code !== 'EAGAIN') throw err;
      if (Date.now() > deadline) throw new Error('the internal secret did not arrive');
      Atomics.wait(nap, 0, 0, 5); // nothing yet: wait a moment, ask again
      continue;
    }
    if (n === 0) break;
    size += n;
    if (size > MAX_SECRET_BYTES) throw new Error('the internal secret is too long');
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  try { closeSync(fd); } catch { /* already closed */ }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) throw new Error('the internal secret pipe was empty');
  fromPipe = text;
}

/** The secret in force: the one from the pipe, else an explicit environment value, else none ('' = not configured). */
export function internalSecret(): string {
  return fromPipe ?? process.env.SUVEREN_INTERNAL_SECRET ?? '';
}

/**
 * The secret, or a refusal to start. The MCP server serves `/internal/*` only behind this secret, so it does not
 * start without one: the installed gateway hands it over the pipe, the development scripts and test stacks set
 * SUVEREN_INTERNAL_SECRET.
 */
export function requireInternalSecret(): string {
  const secret = internalSecret();
  if (!secret) {
    throw new Error(
      'No internal secret. Start the gateway with `suveren-gateway start` (it hands one over), ' +
        'or set SUVEREN_INTERNAL_SECRET when starting the MCP server by hand.',
    );
  }
  return secret;
}
