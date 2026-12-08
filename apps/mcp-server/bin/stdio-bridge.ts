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

// The gateway binds 127.0.0.1 only (agent-access.ts). Not "localhost": Node
// resolves it to ::1 first, where any other program on this computer could
// listen on the same port and receive the agent's traffic and token
// (security review 2026-12-08).
const GATEWAY_HOST = '127.0.0.1';

export function bridgeUrl(raw: string | undefined): URL {
  let url: URL;
  try {
    url = new URL(raw ?? '');
  } catch {
    throw new Error('SUVEREN_MCP_URL is missing or not a URL.');
  }
  // The gateway listens on this computer only; a different host would send
  // the person's agent traffic somewhere else.
  if (url.protocol !== 'http:' || url.hostname !== GATEWAY_HOST) {
    throw new Error(`SUVEREN_MCP_URL must be http://${GATEWAY_HOST}:<port>/mcp, not ${url.origin}.`);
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

/** The gateway no longer knows our session (it restarted): worth opening a new one once. */
export function isSessionLost(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 404;
}

function idOf(message: JSONRPCMessage): string | number | undefined {
  return 'id' in message && 'method' in message ? message.id : undefined;
}

const REINIT_ID = 'suveren-bridge-reinitialize';

async function main(): Promise<void> {
  const url = bridgeUrl(process.env.SUVEREN_MCP_URL);
  const token = process.env.SUVEREN_MCP_TOKEN?.trim();
  const local = new StdioServerTransport();

  // The HTTP transport must send the negotiated protocol version on every
  // request after initialize (an SDK Client does this itself; a pass-through
  // has to read it from the initialize answer).
  let initializeId: string | number | undefined;
  // The person's initialize request, kept to open a new session after the
  // gateway restarted (update, unlock): the gateway then answers our old
  // session id with 404, and Claude Desktop would otherwise need a restart.
  let initializeRequest: JSONRPCMessage | undefined;
  // Until the gateway has answered initialize it has no session for us and
  // refuses everything else; hold later messages until then.
  let ready: Promise<void> = Promise.resolve();
  let markReady: () => void = () => {};
  // A pending re-initialize: resolved with the gateway's answer.
  let reinitAnswer: ((message: JSONRPCMessage) => void) | undefined;

  const newRemote = () => {
    const t = new StreamableHTTPClientTransport(url, {
      requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
    });
    t.onmessage = (message) => {
      if (reinitAnswer && 'id' in message && message.id === REINIT_ID) {
        reinitAnswer(message);
        return; // our own request: Claude Desktop never asked it
      }
      if (initializeId !== undefined && 'id' in message && message.id === initializeId) {
        if ('result' in message) {
          const version = (message.result as { protocolVersion?: unknown }).protocolVersion;
          if (typeof version === 'string') t.setProtocolVersion(version);
        }
        initializeId = undefined;
        markReady();
      }
      void local.send(message);
    };
    t.onerror = (err) => process.stderr.write(`suveren bridge: ${err.message}\n`);
    return t;
  };
  let remote = newRemote();

  /** Open a new session with the person's original initialize; true when the gateway accepted it. */
  const reopen = async (): Promise<boolean> => {
    if (!initializeRequest || !('params' in initializeRequest)) return false;
    const fresh = newRemote();
    await fresh.start();
    const answer = new Promise<JSONRPCMessage>((resolve) => { reinitAnswer = resolve; });
    try {
      await fresh.send({ ...initializeRequest, id: REINIT_ID } as JSONRPCMessage);
      const reply = await answer;
      if (!('result' in reply)) return false;
      const version = (reply.result as { protocolVersion?: unknown }).protocolVersion;
      if (typeof version === 'string') fresh.setProtocolVersion(version);
      await fresh.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    } catch {
      return false;
    } finally {
      reinitAnswer = undefined;
    }
    const old = remote;
    remote = fresh;
    void old.close().catch(() => {});
    return true;
  };

  const fail = (message: JSONRPCMessage, err: unknown) => {
    process.stderr.write(`suveren bridge: ${err instanceof Error ? err.message : String(err)}\n`);
    const id = idOf(message);
    if (id !== undefined) {
      void local.send({ jsonrpc: '2.0', id, error: { code: -32000, message: failureText(err) } });
    }
    if (id !== undefined && id === initializeId) markReady();
  };

  const forward = async (message: JSONRPCMessage): Promise<void> => {
    try {
      await remote.send(message);
    } catch (err) {
      if (isSessionLost(err) && message !== initializeRequest && (await reopen())) {
        try {
          await remote.send(message);
          return;
        } catch (again) {
          fail(message, again);
          return;
        }
      }
      fail(message, err);
    }
  };

  local.onmessage = (message) => {
    if ('method' in message && message.method === 'initialize') {
      initializeId = idOf(message);
      initializeRequest = message;
      ready = new Promise<void>((resolve) => { markReady = resolve; });
      void forward(message);
      return;
    }
    void ready.then(() => forward(message));
  };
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
