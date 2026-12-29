/**
 * Test stand-ins for the MCP server, speaking lib/internal-auth.ts the way bin/http.ts does: a signed call's sealed
 * body is opened and handed to the stand-in as plain JSON, its answer is signed, and the fresh challenge before the
 * session and the vault keys is answered. Calls without a signature (the Authority Server stand-in, the test's own
 * calls to the route under test) reach the stand-in unchanged.
 */
import express from 'express';
import { getInternalSecret, setInternalSecret } from '../../lib/mcp-bridge';
import {
  H_NONCE, H_REPLY, H_SIG, PEER_CHALLENGE_PATH, SEALED_TYPE,
  internalAuth, openBody, peerChallengeHandler, replyMac, sealedBodyParser,
} from '../../lib/internal-auth';

export const TEST_INTERNAL_SECRET = 'test-internal-secret';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type FetchLike = (...args: any[]) => unknown;

function secretInForce(): string {
  if (!getInternalSecret()) setInternalSecret(TEST_INTERNAL_SECRET);
  return getInternalSecret();
}

function headerOf(init: RequestInit | undefined, name: string): string | undefined {
  const h = init?.headers;
  if (!h) return undefined;
  if (h instanceof Headers) return h.get(name) ?? undefined;
  if (Array.isArray(h)) return h.find(([k]) => k.toLowerCase() === name)?.[1];
  const rec = h as Record<string, string>;
  const key = Object.keys(rec).find(k => k.toLowerCase() === name);
  return key ? rec[key] : undefined;
}

async function answerBytes(r: unknown): Promise<{ status: number; statusText: string; headers: Headers; body: Buffer }> {
  const a = r as Partial<Response> & { headers?: unknown };
  const status = typeof a.status === 'number' ? a.status : a.ok === false ? 500 : 200;
  const headers = new Headers(a.headers instanceof Headers ? a.headers : undefined);
  let body: Buffer;
  if (typeof a.arrayBuffer === 'function') body = Buffer.from(await a.arrayBuffer());
  else if (typeof a.text === 'function') body = Buffer.from(await a.text());
  else if (typeof a.json === 'function') body = Buffer.from(JSON.stringify(await a.json()));
  else body = Buffer.alloc(0);
  if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  return { status, statusText: a.statusText ?? '', headers, body };
}

/**
 * Wrap a `fetch` stand-in so that it answers the control plane's signed calls as the MCP server does. The stand-in
 * sees `init.body` as the plain JSON string the bridge meant to send.
 */
export function asMcpPeer<F>(stand: F): F {
  const fake = stand as unknown as FetchLike;
  secretInForce(); // the caller signs with it from its first call on
  const wrapped = async (input: string | URL | Request, init?: RequestInit): Promise<unknown> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const nonce = headerOf(init, H_NONCE);
    if (!headerOf(init, H_SIG) || !nonce) return fake(url, init);
    const secret = secretInForce();
    const u = new URL(url);
    const path = u.pathname + u.search;
    let plain: string | undefined;
    if ((headerOf(init, 'content-type') ?? '').startsWith(SEALED_TYPE) && init?.body) {
      plain = openBody(secret, 'mcp', path, nonce, Buffer.from(init.body as Uint8Array)).toString('utf8');
    }
    let r: unknown;
    if (u.pathname === PEER_CHALLENGE_PATH) r = new Response(JSON.stringify({ ok: true, boot: 'b'.repeat(32) }), { status: 200 });
    else {
      r = await fake(url, {
        ...init,
        headers: { 'Content-Type': 'application/json' },
        ...(plain !== undefined ? { body: plain } : { body: undefined }),
      });
    }
    const a = await answerBytes(r);
    a.headers.set(H_REPLY, replyMac(secret, 'mcp', nonce, a.status, a.body));
    const noBody = a.status === 204 || a.status === 304;
    return new Response(noBody ? null : a.body, { status: a.status, statusText: a.statusText, headers: a.headers });
  };
  return wrapped as unknown as F;
}

/**
 * Make a real Express stand-in of the MCP server speak the signed calls: mount before its routes. Its routes read
 * `req.body` as plain JSON.
 */
export function mcpPeerRoutes(app: express.Express, secret: () => string = secretInForce): void {
  app.use(sealedBodyParser);
  app.use(internalAuth(secret, 'mcp'));
  app.post(PEER_CHALLENGE_PATH, peerChallengeHandler(secret));
}
