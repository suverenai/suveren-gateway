/**
 * The go-between inside "Suveren for Claude Desktop" (a .mcpb extension).
 *
 * Claude Desktop starts local MCP servers as programs that talk over
 * stdin/stdout; it cannot take a URL. This program passes every message
 * unchanged between Claude Desktop (stdio) and this computer's gateway
 * (Streamable HTTP at SUVEREN_MCP_URL). It adds nothing, reads nothing and
 * decides nothing: the gateway does all checks.
 *
 * It replaces `npx mcp-remote@latest`, which needed Node.js on the computer
 * and downloaded an outside package each time it ran. Claude Desktop runs this
 * file with its own Node.js; the file is built into the gateway release
 * (tsup, everything bundled), so nothing is fetched.
 *
 * Environment (set by the extension's manifest, see
 * apps/control-plane/src/lib/claude-desktop-extension.ts):
 *   SUVEREN_MCP_URL    http://localhost:<port>/mcp — loopback only
 *   SUVEREN_MCP_TOKEN  only when the gateway was started with one (Docker)
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export function bridgeUrl(raw: string | undefined): URL {
  let url: URL;
  try {
    url = new URL(raw ?? '');
  } catch {
    throw new Error('SUVEREN_MCP_URL is missing or not a URL.');
  }
  // The gateway listens on this computer only; a different host would send
  // the person's agent traffic somewhere else.
  if (url.protocol !== 'http:' || !LOOPBACK.has(url.hostname)) {
    throw new Error(`SUVEREN_MCP_URL must be http://localhost:<port>/mcp, not ${url.origin}.`);
  }
  return url;
}

const UNREACHABLE =
  'The Suveren gateway on this computer did not answer. It may not be running, or it is locked: ' +
  'the person opens the gateway page in their own browser and unlocks it, then restarts Claude Desktop.';

const REFUSED =
  'The Suveren gateway on this computer refused the connection: it needs a token, and the one set in ' +
  'the Suveren extension is missing or wrong.';

/** The answer for a message the gateway did not take: refused (401/403), or not there at all. */
export function failureText(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 401 || code === 403 ? REFUSED : UNREACHABLE;
}

function idOf(message: JSONRPCMessage): string | number | undefined {
  return 'id' in message && 'method' in message ? message.id : undefined;
}

async function main(): Promise<void> {
  const url = bridgeUrl(process.env.SUVEREN_MCP_URL);
  const token = process.env.SUVEREN_MCP_TOKEN?.trim();
  const remote = new StreamableHTTPClientTransport(url, {
    requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
  });
  const local = new StdioServerTransport();

  // The HTTP transport must send the negotiated protocol version on every
  // request after initialize (an SDK Client does this itself; a pass-through
  // has to read it from the initialize answer).
  let initializeId: string | number | undefined;
  // Until the gateway has answered initialize it has no session for us and
  // refuses everything else; hold later messages until then.
  let ready: Promise<void> = Promise.resolve();
  let markReady: () => void = () => {};

  const forward = (message: JSONRPCMessage) =>
    remote.send(message).catch((err: unknown) => {
      process.stderr.write(`suveren bridge: ${err instanceof Error ? err.message : String(err)}\n`);
      const id = idOf(message);
      if (id !== undefined) {
        void local.send({ jsonrpc: '2.0', id, error: { code: -32000, message: failureText(err) } });
      }
      if (id !== undefined && id === initializeId) markReady();
    });

  local.onmessage = (message) => {
    if ('method' in message && message.method === 'initialize') {
      initializeId = idOf(message);
      ready = new Promise<void>((resolve) => { markReady = resolve; });
      void forward(message);
      return;
    }
    void ready.then(() => forward(message));
  };
  remote.onmessage = (message) => {
    if (initializeId !== undefined && 'id' in message && message.id === initializeId && !('result' in message)) {
      initializeId = undefined;
      markReady();
    }
    if (initializeId !== undefined && 'id' in message && message.id === initializeId && 'result' in message) {
      const version = (message.result as { protocolVersion?: unknown }).protocolVersion;
      if (typeof version === 'string') remote.setProtocolVersion(version);
      initializeId = undefined;
      markReady();
    }
    void local.send(message);
  };
  remote.onerror = (err) => process.stderr.write(`suveren bridge: ${err.message}\n`);
  const shutdown = () => { void remote.close().finally(() => process.exit(0)); };
  local.onclose = shutdown;
  // Claude Desktop closing our stdin means it is done with us.
  process.stdin.on('end', shutdown);

  await remote.start();
  await local.start();
}

// Run only as the program, not when a test imports bridgeUrl.
const isProgram = (() => {
  try {
    // Windows paths compare without case (a drive letter may come either way).
    const norm = (p: string) => (process.platform === 'win32' ? realpathSync(p).toLowerCase() : realpathSync(p));
    return Boolean(process.argv[1]) && norm(process.argv[1]) === norm(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isProgram) {
  main().catch((err: unknown) => {
    process.stderr.write(`suveren bridge: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
