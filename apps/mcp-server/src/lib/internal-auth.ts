/**
 * How the control plane and the MCP server prove themselves to each other on `/internal/*` (security re-check R1, F1).
 *
 * Both halves know one shared secret (the supervisor hands it over a pipe on fd 3, see internal-secret.ts). Before
 * this module, every call carried that secret in an `X-Internal-Secret` header, and the control plane sent it, the
 * person's Authority Server session and the vault key to whatever listened on the MCP port. Binding a loopback port
 * needs no rights, so any local program that took the port while the MCP server was down got all three.
 *
 * Now the secret never leaves the process:
 * - **A peer proves itself before anything is signed for it.** The first call to an address is a challenge
 *   ({@link PEER_CHALLENGE_PATH}); the peer answers it, signed, with a random value it makes at every start (its
 *   boot id). Every later request is bound to that boot id, so a request a listener captured is refused by any other
 *   listener and by the peer after its next start. A listener on an address the caller never proved only ever sees
 *   the challenge. Known limit: a program that holds the caller's address while the real peer is reachable elsewhere
 *   (possible only when a half listens beyond 127.0.0.1, SUVEREN_BIND_HOST) can forward calls, read the answers and
 *   replay a request to that running peer; request bodies, the session and the keys stay sealed.
 * - **Every request is signed.** HMAC-SHA256 under a key derived from the secret, over the direction, the peer's boot
 *   id, method, path with query, a timestamp, a random nonce and the SHA-256 of the body as sent. The receiver
 *   accepts a timestamp within {@link SKEW_MS} and each nonce once. Redirects are not followed.
 * - **Every body is sealed.** AES-256-GCM under a second derived key, bound to the direction, path and nonce. A
 *   listener that is not the peer cannot read what was sent.
 * - **Every answer is signed.** The receiver signs its status and body together with the request's nonce. The caller
 *   refuses an answer without a valid signature ({@link InternalPeerUnproven}), so it never acts on what another
 *   program answered.
 * - **Proof before the keys.** Before the session and the vault keys go out (configure, rekey, key-state), the
 *   caller first sends a fresh challenge ({@link provePeer}) and sends the keys only when the answer is signed.
 *
 * A caller that already knows the secret may still send it as `X-Internal-Secret` (test stacks, operator scripts): it
 * gives nothing the secret itself does not (docs/managed-settings.md, the stated limit). The gateway's own two halves
 * never send it.
 *
 * Kept identical in apps/control-plane/src/lib and apps/mcp-server/src/lib (a test checks it).
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';

/** Who a request is addressed to. Part of every signature, so a request to one half cannot be replayed to the other. */
export type InternalPeer = 'mcp' | 'cp';

export const SKEW_MS = 30_000;
export const SEALED_TYPE = 'application/x-suveren-sealed';
export const H_TS = 'x-suveren-ts';
export const H_NONCE = 'x-suveren-nonce';
export const H_SIG = 'x-suveren-sig';
export const H_BOOT = 'x-suveren-boot';
export const H_REPLY = 'x-suveren-reply-sig';
export const LEGACY_HEADER = 'x-internal-secret';
export const PEER_CHALLENGE_PATH = '/internal/peer-challenge';
const V = 'suveren-internal-v1';
const NONCE_RE = /^[0-9a-f]{32}$/;

interface Keys { mac: Buffer; seal: Buffer }
let cached: { secret: string; keys: Keys } | null = null;
function keysFor(secret: string): Keys {
  if (cached?.secret === secret) return cached.keys;
  const keys = {
    mac: createHmac('sha256', secret).update(`${V} mac`).digest(),
    seal: createHmac('sha256', secret).update(`${V} seal`).digest(),
  };
  cached = { secret, keys };
  return keys;
}

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const mac = (secret: string, parts: string[]): string => createHmac('sha256', keysFor(secret).mac).update(parts.join('\n')).digest('hex');
function sameHex(a: string | undefined, b: string): boolean {
  if (typeof a !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The signature a request carries (exported for tests that build one by hand). */
export function requestMac(secret: string, to: InternalPeer, boot: string, method: string, path: string, ts: string, nonce: string, body: Buffer): string {
  return mac(secret, [V, 'req', to, boot, method.toUpperCase(), path, ts, nonce, sha256(body)]);
}
/** The signature {@link internalAuth} puts on an answer (exported for test stand-ins of the other half). */
export function replyMac(secret: string, from: InternalPeer, nonce: string, status: number, body: Buffer): string {
  return mac(secret, [V, 'reply', from, nonce, String(status), sha256(body)]);
}
function sealAad(to: InternalPeer, path: string, nonce: string): Buffer {
  return Buffer.from([V, 'seal', to, path, nonce].join('\n'));
}

/** Seal `plain` for `to`: iv (12) | tag (16) | ciphertext. */
export function sealBody(secret: string, to: InternalPeer, path: string, nonce: string, plain: Buffer): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', keysFor(secret).seal, iv);
  c.setAAD(sealAad(to, path, nonce));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

/** Open a body sealed by {@link sealBody}; throws when it was not sealed for this direction, path and nonce. */
export function openBody(secret: string, to: InternalPeer, path: string, nonce: string, sealed: Buffer): Buffer {
  if (sealed.length < 28) throw new Error('sealed body too short');
  const d = createDecipheriv('aes-256-gcm', keysFor(secret).seal, sealed.subarray(0, 12));
  d.setAAD(sealAad(to, path, nonce));
  d.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([d.update(sealed.subarray(28)), d.final()]);
}

// ─── Caller side ─────────────────────────────────────────────────────────────

/** Something answered on the peer's address but could not prove it is the peer (another program holds the port). */
export class InternalPeerUnproven extends Error {
  readonly code = 'internal_peer_unproven';
  constructor(readonly url: string, readonly status: number) {
    super(`The program answering at ${new URL(url).host} is not this gateway's other half (its answer carries no valid proof)`);
    this.name = 'InternalPeerUnproven';
  }
}

/** The last time a call found another program on the peer's address, or null since a proven answer came. */
let unprovenSince: number | null = null;
export function peerUnprovenSince(): number | null { return unprovenSince; }

export interface InternalInit {
  method?: string;
  /** A JSON string (as `fetch` takes it); sealed before it leaves. */
  body?: string;
  signal?: AbortSignal;
}

/** The most an answer may carry (an attachment preview is about 24 MB of base64); read no further. */
export const MAX_ANSWER_BYTES = 64 * 1024 * 1024;

/** Boot ids of the peers this process has proven, by direction and address. */
const proven = new Map<string, string>();

async function readCapped(res: globalThis.Response, url: string): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const parts: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error(`the answer from ${new URL(url).host} is larger than ${MAX_ANSWER_BYTES} bytes`);
    }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
}

async function send(url: string, to: InternalPeer, secret: string, boot: string, init: InternalInit): Promise<globalThis.Response> {
  const method = (init.method ?? 'GET').toUpperCase();
  const u = new URL(url);
  const path = u.pathname + u.search;
  const ts = String(Date.now());
  const nonce = randomBytes(16).toString('hex');
  const body = init.body !== undefined ? sealBody(secret, to, path, nonce, Buffer.from(init.body, 'utf8')) : Buffer.alloc(0);
  const headers: Record<string, string> = {
    [H_TS]: ts,
    [H_NONCE]: nonce,
    [H_BOOT]: boot,
    [H_SIG]: requestMac(secret, to, boot, method, path, ts, nonce, body),
  };
  if (init.body !== undefined) headers['Content-Type'] = SEALED_TYPE;
  // redirect 'error': a listener must not bounce our signed request on to the real peer and pass its answer back.
  const res = await fetch(url, { method, headers, redirect: 'error', ...(init.body !== undefined ? { body } : {}), ...(init.signal ? { signal: init.signal } : {}) });
  const answer = await readCapped(res, url);
  if (!sameHex(res.headers.get(H_REPLY) ?? undefined, replyMac(secret, to, nonce, res.status, answer))) {
    unprovenSince ??= Date.now();
    throw new InternalPeerUnproven(url, res.status);
  }
  unprovenSince = null;
  const noBody = res.status === 204 || res.status === 304;
  return new Response(noBody ? null : answer, { status: res.status, statusText: res.statusText, headers: res.headers });
}

/** Challenge the peer at `origin`; resolves with its boot id once it answered under the secret. */
async function challenge(origin: string, to: InternalPeer, secret: string, signal?: AbortSignal): Promise<string> {
  const url = `${origin}${PEER_CHALLENGE_PATH}`;
  const res = await send(url, to, secret, '', { method: 'POST', body: '{}', signal: signal ?? AbortSignal.timeout(5_000) });
  const b = (await res.json().catch(() => ({}))) as { boot?: unknown };
  if (!res.ok || typeof b.boot !== 'string' || !/^[0-9a-f]{32}$/.test(b.boot)) throw new InternalPeerUnproven(url, res.status);
  proven.set(`${to} ${origin}`, b.boot);
  return b.boot;
}

/**
 * `fetch` to the other half: the peer proven first (once per start of the peer), the request signed and bound to the
 * peer's boot id, the body sealed, the answer checked. Resolves with a Response whose body is the verified one; rejects
 * with {@link InternalPeerUnproven} when the program at the address is not the peer, and as `fetch` does otherwise.
 * A refused request (the peer restarted: another boot id) is sent again once, after a fresh challenge succeeded.
 */
export async function internalFetch(url: string, to: InternalPeer, secret: string, init: InternalInit = {}): Promise<globalThis.Response> {
  if (!secret) throw new Error('no internal secret');
  const origin = new URL(url).origin;
  const key = `${to} ${origin}`;
  const known = proven.get(key);
  if (known === undefined) return send(url, to, secret, await challenge(origin, to, secret, init.signal), init);
  try {
    return await send(url, to, secret, known, init);
  } catch (err) {
    // Resend only after a refusal (401/403 without proof: the peer restarted and no longer knows the boot id, so
    // the route did not run). Any other unproven answer is not resent: it may come after the route ran.
    if (!(err instanceof InternalPeerUnproven) || (err.status !== 401 && err.status !== 403)) throw err;
    proven.delete(key);
    return send(url, to, secret, await challenge(origin, to, secret, init.signal), init);
  }
}

/**
 * A fresh challenge the peer must answer under the secret. Call right before sending the session or a vault key;
 * resolves only when the program on the peer's address is the peer (and binds the calls after it to this start).
 */
export async function provePeer(base: string, to: InternalPeer, secret: string, timeoutMs = 5_000): Promise<void> {
  if (!secret) throw new Error('no internal secret');
  const origin = new URL(base).origin;
  proven.delete(`${to} ${origin}`);
  await challenge(origin, to, secret, AbortSignal.timeout(timeoutMs));
}

/** Test hook: forget every proven peer. */
export function forgetPeersForTest(): void { proven.clear(); }

// ─── Receiver side (Express) ─────────────────────────────────────────────────

/** Leaves a sealed body as a Buffer for {@link internalAuth}. A JSON body is the JSON parser's, as before. */
export const sealedBodyParser = express.raw({ type: SEALED_TYPE, limit: '1mb' });

/** This process's boot id: made at every start, given only in answer to a signed challenge. */
const BOOT = randomBytes(16).toString('hex');

const AUTHED = Symbol.for('suveren.internalAuthed');
type Marked = Request & { [AUTHED]?: true };

/** Nonces seen within the window, with when they may be forgotten. */
const seen = new Map<string, number>();
function rememberNonce(nonce: string, now: number): boolean {
  for (const [n, until] of seen) { if (until < now) seen.delete(n); else break; }
  if (seen.has(nonce)) return false;
  seen.set(nonce, now + 2 * SKEW_MS);
  return true;
}

/** Test hook: forget every nonce. */
export function forgetNoncesForTest(): void { seen.clear(); }

function legacySecretMatches(req: Request, secret: string): boolean {
  const provided = req.headers[LEGACY_HEADER];
  return !!secret && sameHex(typeof provided === 'string' ? provided : undefined, secret);
}

/** Did this request prove it knows the secret (signed, or the secret itself from a caller that has it)? */
export function isInternalCallerAuthed(req: Request, secret: string): boolean {
  return (req as Marked)[AUTHED] === true || legacySecretMatches(req, secret);
}

/**
 * Checks a signed request, opens its sealed body into `req.body`, and signs the answer. Mount after a parser that
 * leaves a sealed body as a Buffer ({@link sealedBodyParser}). A request without a signature passes through unmarked;
 * a bad one passes unmarked too, so the route's own check refuses it as before.
 */
export function internalAuth(getSecret: () => string, self: InternalPeer) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const sig = req.headers[H_SIG];
    if (typeof sig !== 'string') { next(); return; }
    const secret = getSecret();
    const ts = req.headers[H_TS];
    const nonce = req.headers[H_NONCE];
    const boot = req.headers[H_BOOT] ?? '';
    const now = Date.now();
    // Bound to this start; only the challenge itself is signed without (the caller does not know the boot id yet).
    if (typeof boot !== 'string' || (boot !== BOOT && !(boot === '' && req.originalUrl === PEER_CHALLENGE_PATH))) { next(); return; }
    if (!secret || typeof ts !== 'string' || typeof nonce !== 'string' || !NONCE_RE.test(nonce)) { next(); return; }
    const t = Number(ts);
    if (!Number.isFinite(t) || Math.abs(now - t) > SKEW_MS) { next(); return; }
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const sealed = (req.headers['content-type'] ?? '').toLowerCase().startsWith(SEALED_TYPE);
    if (!sameHex(sig, requestMac(secret, self, boot, req.method, req.originalUrl, ts, nonce, sealed ? raw : Buffer.alloc(0)))) { next(); return; }
    if (sealed) {
      try {
        const plain = openBody(secret, self, req.originalUrl, nonce, raw).toString('utf8');
        req.body = plain ? JSON.parse(plain) : {};
      } catch {
        next(); return;
      }
    } else {
      req.body = {};
    }
    if (!rememberNonce(nonce, now)) { next(); return; }
    (req as Marked)[AUTHED] = true;
    const end = res.end.bind(res) as (...a: unknown[]) => Response;
    (res as unknown as { end: (...a: unknown[]) => Response }).end = (chunk?: unknown, encoding?: unknown, cb?: unknown): Response => {
      if (!res.headersSent) {
        const body = chunk == null || typeof chunk === 'function' ? Buffer.alloc(0)
          : Buffer.isBuffer(chunk) ? chunk
          : Buffer.from(chunk as string, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8');
        res.setHeader(H_REPLY, replyMac(secret, self, nonce, res.statusCode, body));
      }
      return end(chunk, encoding, cb);
    };
    next();
  };
}

/** Answers {@link provePeer}: a signed challenge gets this start's boot id, signed; anything else a 401. */
export function peerChallengeHandler(getSecret: () => string) {
  return (req: Request, res: Response): void => {
    if ((req as Marked)[AUTHED] !== true || !getSecret()) { res.status(401).json({ error: 'unauthorized' }); return; }
    res.json({ ok: true, boot: BOOT });
  };
}

/**
 * The control plane's wiring in one call (src/index.ts and the tests that stand in for it): signed calls checked under
 * `/internal`, and the challenge answered, before any other route can refuse them.
 */
export function mountInternalAuth(app: express.Express, getSecret: () => string, self: InternalPeer): void {
  app.use('/internal', sealedBodyParser, internalAuth(getSecret, self));
  app.post(PEER_CHALLENGE_PATH, peerChallengeHandler(getSecret));
}
