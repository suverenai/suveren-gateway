/**
 * Hold BOTH loopback addresses (security review A7-1).
 *
 * The gateway listens on 127.0.0.1, but the addresses it hands to the person say `localhost`, and browsers try
 * `localhost` on the IPv6 loopback [::1] first. Without this, any program on the computer, also one another OS user
 * runs, could listen on [::1] with the same port (no privilege needed above 1024) and the person's browser would open
 * that program's page instead of the gateway's: it reads the first-start opener in the address, sees the unlock
 * password, can change what an approval card shows.
 *
 * So when the gateway listens on one loopback address it also holds the other on the same port, and it does not start
 * when the other one is taken. A computer without the other address (IPv6 switched off) has nothing to hold: nobody can
 * listen there either, so the gateway starts on the one it has.
 *
 * The browser address stays `localhost` on purpose: the page's origin decides the page-session cookie, the browser's
 * Touch ID key in local storage, and the OAuth redirect address a person registered with Google or LinkedIn
 * (`http://localhost:<port>/auth/oauth/<id>/callback`). Moving the page to 127.0.0.1 would break all three for every
 * existing install; holding [::1] closes the gap without that.
 *
 * Kept identical in apps/control-plane/src/lib and apps/mcp-server/src/lib.
 */
import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import type { Socket } from 'node:net';

/** Connections that came in on the held companion address (see {@link requestLocalAddress}). */
const heldSockets = new WeakSet<Socket>();

/** The other loopback address to hold beside `bindHost`, or null when `bindHost` is not a loopback address. */
export function otherLoopback(bindHost: string): string | null {
  const h = bindHost.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (h === '127.0.0.1' || h === 'localhost') return '::1';
  if (h === '::1') return '127.0.0.1';
  return null;
}

/**
 * The address the main listener binds: `localhost` is bound as 127.0.0.1 (Node would resolve it to [::1] first, where
 * the held companion already listens); everything else as given.
 */
export function mainListenHost(bindHost: string): string {
  return bindHost.trim().toLowerCase() === 'localhost' ? '127.0.0.1' : bindHost;
}

/** The other loopback address is taken by another program: the gateway must not start. */
export class LoopbackTaken extends Error {
  constructor(readonly address: string, readonly port: number, readonly code: string | undefined) {
    super(
      `Port ${port} is already in use on ${address.includes(':') ? `[${address}]` : address} by another program ` +
      `(${code ?? 'error'}). Browsers open localhost there too, so that program would get this gateway's page. ` +
      `Not starting. Find and stop it, or choose another port.`,
    );
    this.name = 'LoopbackTaken';
  }
}

/** Errors meaning "this computer has no such address": nothing to hold, nobody else can listen there either. */
const NO_SUCH_ADDRESS = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EPROTONOSUPPORT']);

/**
 * Listen on the other loopback address of `bindHost` with the same handler and port. Resolves with the server, or with
 * null when there is nothing to hold (not a loopback bind, or the computer has no such address). Rejects with
 * {@link LoopbackTaken} when another program holds it.
 */
export function holdOtherLoopback(handler: RequestListener, port: number, bindHost: string): Promise<Server | null> {
  const other = otherLoopback(bindHost);
  if (!other) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.on('connection', (socket) => heldSockets.add(socket));
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code && NO_SUCH_ADDRESS.has(err.code)) resolve(null);
      else reject(new LoopbackTaken(other, port, err.code));
    });
    // ipv6Only: hold exactly [::1], never the IPv4 side through a dual-stack socket (that one is the main listener's).
    server.listen({ port, host: other, ...(other === '::1' ? { ipv6Only: true } : {}) }, () => resolve(server));
  });
}

/**
 * The local address to judge a request by when the Authority Server will redirect to it (Connect, recovery): a request
 * that came in on the held companion [::1] counts as 127.0.0.1, because this same process listens there on the same port
 * (the redirect to http://127.0.0.1:<port> arrives). Any other request: its socket's own local address.
 */
export function requestLocalAddress(req: IncomingMessage): string | undefined {
  const s = req.socket;
  if (heldSockets.has(s) && s.localAddress === '::1') return '127.0.0.1';
  return s.localAddress;
}
