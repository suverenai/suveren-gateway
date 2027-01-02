/**
 * Which Authority Server routes the page's `/api` proxy forwards (security review 2026-12, finding 1a').
 *
 * The proxy attaches the signed-in person's Authority Server session to every request it forwards. Before this list it
 * forwarded EVERY `/api/*` path and method, so whoever held a page session could call any Authority Server route as the
 * person — `POST /api/as/ticket` included, which only the MCP server calls, on its own connection. Now a request reaches the
 * Authority Server only when its method and path are one of the routes below; everything else is answered here and never
 * leaves this process.
 *
 * The list is the page's own calls (apps/ui/src/lib/sp-client.ts) that no local route answers. The phone app (apps/approve)
 * talks to the Authority Server directly and never uses this proxy. The control plane and the MCP server call the
 * Authority Server through their own clients, not through this proxy. `as-proxy-allowlist.test.ts` reads the page's source
 * and fails when the page calls an `/api` path that is neither a local route nor on this list.
 *
 * A path is judged segment by segment, as the Authority Server will read it: each segment is decoded once, and a segment
 * that decodes to an empty string, `.` or `..`, or to anything containing `\`, is refused. An encoded `/` (`%2F`) is
 * allowed only in a profile id (`:profile`): profile ids are paths (`github.com/humanagencyprotocol/hap-profiles/email@0.4`)
 * and the page sends them encoded into one segment. Each part of such an id must again be non-empty and not `.` or `..`.
 * Every other `:id` that holds a `/` is refused, so `%2F` cannot smuggle a second path into it. The query string is not
 * judged; it is forwarded as it is.
 */

/** One forwarded route: a method and its path, `:x` standing for exactly one segment (`:profile`: one profile id). */
interface Route { method: 'GET' | 'POST' | 'PUT' | 'DELETE'; path: string }

const r = (method: Route['method'], path: string): Route => ({ method, path });

export const AS_PROXY_ROUTES: readonly Route[] = Object.freeze([
  // One profile. The list (`GET /api/profiles`) is answered by the control plane itself, split by what this gateway ships
  // (lib/shipped-profiles.ts), and never forwarded unchecked.
  r('GET', '/api/profiles/:profile'),
  // Mandates and the person's grants.
  r('GET', '/api/mandates'),
  r('GET', '/api/mandates/mine'),
  r('GET', '/api/authorizations/:id'),
  r('GET', '/api/authorizations/:id/intent'),
  r('POST', '/api/authorizations/:id/revoke'),
  // Tickets (read only: the page never requests one).
  r('GET', '/api/tickets/mine'),
  // Proposals: read, and the four decisions (with a device chain the gateway's own guard refuses approve/resolve in front).
  r('GET', '/api/proposals'),
  r('GET', '/api/proposals/:id'),
  r('POST', '/api/proposals/:id/approve'),
  r('POST', '/api/proposals/:id/reject'),
  r('POST', '/api/proposals/:id/resolve'),
  r('POST', '/api/proposals/:id/withdraw'),
  // Teams.
  r('GET', '/api/groups'),
  r('POST', '/api/groups'),
  r('GET', '/api/groups/me'),
  r('GET', '/api/groups/create/preview'),
  r('GET', '/api/groups/join/preview'),
  r('POST', '/api/groups/join'),
  r('DELETE', '/api/groups/join'),
  r('GET', '/api/groups/:id'),
  r('GET', '/api/groups/:id/earlier-rules'),
  r('POST', '/api/groups/:id/earlier-rules/dismiss'),
  r('POST', '/api/groups/:id/leave'),
  r('GET', '/api/groups/:id/mandates'),
  r('GET', '/api/groups/:id/tickets'),
  r('GET', '/api/groups/:id/profile-config/:profile'),
  r('GET', '/api/groups/:id/profile-config/:profile/approvers/pubkeys'),
  // People and keys.
  r('GET', '/api/users'),
  r('GET', '/api/users/me/identity-disclosure'),
  r('PUT', '/api/users/me/identity-disclosure'),
]);

/** The path's segments after decoding, or null when a segment cannot be read as one name. */
function segmentsOf(rawUrl: string): string[] | null {
  const q = rawUrl.search(/[?#]/);
  const path = q >= 0 ? rawUrl.slice(0, q) : rawUrl;
  if (!path.startsWith('/')) return null;
  const parts = path.slice(1).split('/');
  const out: string[] = [];
  for (const part of parts) {
    let decoded: string;
    try { decoded = decodeURIComponent(part); } catch { return null; }
    if (decoded === '' || decoded === '.' || decoded === '..' || decoded.includes('\\')) return null;
    // A decoded `/` is judged where the segment is matched (only a profile id may hold one); its parts must be real names.
    if (decoded.includes('/') && decoded.split('/').some((x) => x === '' || x === '.' || x === '..')) return null;
    out.push(decoded);
  }
  return out;
}

/**
 * Words the Authority Server uses as a fixed route segment beside an id (`/api/proposals/committed` beside
 * `/api/proposals/:id`). A `:x` never matches one, so an id position cannot reach that other route; a listed route that
 * names the word itself (`/api/groups/me`) still matches as a literal.
 */
const RESERVED = new Set(['committed', 'me', 'join', 'create', 'mine', 'pending', 'prepared', 'export']);

const COMPILED = AS_PROXY_ROUTES.map((route) => ({ method: route.method, segs: route.path.slice(1).split('/') }));

/**
 * Does the proxy forward this request? `rawUrl` is the request target as the proxy will send it (path and query).
 * A literal segment matches exactly (case included); `:x` matches any one segment that passed `segmentsOf` and is not RESERVED.
 */
export function asProxyAllowed(method: string | undefined, rawUrl: string | undefined): boolean {
  if (!method || !rawUrl) return false;
  const m = method.toUpperCase();
  const segs = segmentsOf(rawUrl);
  if (!segs) return false;
  return COMPILED.some((route) => route.method === m
    && route.segs.length === segs.length
    && route.segs.every((s, i) => {
      if (!s.startsWith(':')) return s === segs[i];
      if (segs[i].includes('/')) return s === ':profile';
      return !RESERVED.has(segs[i]);
    }));
}
