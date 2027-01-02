/**
 * The page's /api proxy forwards only the Authority Server routes the page uses (lib/as-proxy-allowlist.ts; security review
 * 2026-12, finding 1a'). Three parts:
 *   1. the rule: listed routes pass, everything else (the ticket routes first) is refused, and no encoding turns one listed
 *      `:id` into another route;
 *   2. the page's own calls: every `/api` call in apps/ui/src/lib/sp-client.ts is either answered by a local route of the
 *      control plane or on the list — a new page call that would now be refused fails here, not in front of the person;
 * The wiring (a real control plane and a real Authority Server) is tested in suveren-e2e, test/page-proxy-allowlist.test.ts.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AS_PROXY_ROUTES, asProxyAllowed } from '../lib/as-proxy-allowlist';

const SRC = join(__dirname, '..');
const SP_CLIENT = join(SRC, '..', '..', 'ui', 'src', 'lib', 'sp-client.ts');

describe('the rule', () => {
  it.each([
    ['POST', '/api/as/ticket'],
    ['POST', '/api/as/verify-ticket'],
    ['GET', '/api/as/pubkey'],
    ['POST', '/api/proposals'],
    ['POST', '/api/proposals/p1/spend'],
    ['POST', '/api/proposals/p1/release'],
    ['GET', '/api/proposals/p1/wraps'],
    ['GET', '/api/tickets/export'],
    ['GET', '/api/tickets/t1'],
    ['POST', '/api/authorizations/a1/delete'],
    ['POST', '/api/groups/g1/admin-transfer'],
    ['POST', '/api/groups/g1/members/u1/disable'],
    ['POST', '/api/groups/g1/requests/u1'],
    ['GET', '/api/admin/users'],
    ['POST', '/api/auth/session'],
    ['POST', '/api/devices/session'],
    ['GET', '/api/mandates/m1/grants'],
    ['GET', '/api/proposals/committed'],
    ['GET', '/api/groups/join'],
    ['POST', '/api/as/mandate'],
    ['PUT', '/api/users/me/pubkey'],
    ['PUT', '/api/groups/g1/profile-config/p1'],
    ['POST', '/api/groups/g1/invite'],
    ['GET', '/api'],
    ['GET', '/api/'],
  ])('refuses %s %s', (method, path) => {
    expect(asProxyAllowed(method, path)).toBe(false);
  });

  it('judges the method too', () => {
    // the unchecked list of areas is never forwarded: the control plane answers it, split by what this gateway ships
    expect(asProxyAllowed('GET', '/api/profiles')).toBe(false);
    expect(asProxyAllowed('GET', '/api/groups')).toBe(true);
    expect(asProxyAllowed('POST', '/api/profiles')).toBe(false);
    expect(asProxyAllowed('DELETE', '/api/proposals/p1')).toBe(false);
    expect(asProxyAllowed('PATCH', '/api/groups')).toBe(false);
    expect(asProxyAllowed('get', '/api/groups')).toBe(true);
  });

  it('forwards the query string untouched and does not judge it', () => {
    expect(asProxyAllowed('GET', '/api/proposals?domain=x&creator=me')).toBe(true);
    expect(asProxyAllowed('GET', '/api/mandates?authorization_id=a%2F..%2Fx')).toBe(true);
    expect(asProxyAllowed('GET', '/api/as/ticket?x=/api/profiles')).toBe(false);
  });

  it.each([
    '/api/authorizations/x%2F..%2F..%2Fas%2Fticket/revoke',
    '/api/authorizations/..%2Fas/revoke',
    '/api/groups/%2e%2e/invite',
    '/api/groups/./invite',
    '/api/groups//invite',
    '/api/groups/a%5Cb/invite',
    '/api/groups/%ZZ/invite',
    '/api/profiles/',
    '/API/profiles',
    'api/profiles',
  ])('no encoding stretches one segment into another route: %s', (path) => {
    expect(asProxyAllowed(path.includes('revoke') || path.includes('invite') ? 'POST' : 'GET', path)).toBe(false);
  });

  it('a profile id is a path, encoded into one segment, and is forwarded (the page reads profiles by their full id)', () => {
    const id = encodeURIComponent('github.com/humanagencyprotocol/hap-profiles/email@0.4');
    expect(asProxyAllowed('GET', `/api/profiles/${id}`)).toBe(true);
    expect(asProxyAllowed('GET', `/api/groups/g1/profile-config/${id}`)).toBe(true);
    expect(asProxyAllowed('GET', `/api/groups/g1/profile-config/${id}/approvers/pubkeys`)).toBe(true);
  });

  it.each([
    ['GET', `/api/profiles/${encodeURIComponent('a/../as/ticket')}`],
    ['GET', `/api/profiles/${encodeURIComponent('a//b')}`],
    ['GET', `/api/profiles/${encodeURIComponent('/a')}`],
    ['GET', `/api/proposals/${encodeURIComponent('x/approve')}`],
    ['GET', `/api/groups/${encodeURIComponent('g/x')}`],
  ])('an encoded `/` outside a profile id, or a profile id with an empty or dot part, is refused: %s %s', (method, path) => {
    expect(asProxyAllowed(method, path)).toBe(false);
  });

  it('an id may carry encoded characters that are not a separator', () => {
    expect(asProxyAllowed('GET', `/api/profiles/${encodeURIComponent('records@0.6')}`)).toBe(true);
    expect(asProxyAllowed('GET', `/api/authorizations/${encodeURIComponent('did:key:z6Mk')}`)).toBe(true);
  });

  it('refuses what cannot be read', () => {
    expect(asProxyAllowed(undefined, '/api/profiles')).toBe(false);
    expect(asProxyAllowed('GET', undefined)).toBe(false);
  });
});

/** The first argument of every `this.fetch(...)` / `this.decisionPath(...)` call in the page's client, with its method. */
function pageCalls(src: string): Array<{ method: string; path: string; at: number }> {
  const out: Array<{ method: string; path: string; at: number }> = [];
  const lineOf = (i: number) => src.slice(0, i).split('\n').length;
  // Decisions: their path is built by decisionPath; without a device chain they go to the proxy.
  for (const m of src.matchAll(/this\.decisionPath\([^,]+,\s*'(\w+)'\)/g)) out.push({ method: 'POST', path: `/api/proposals/:x/${m[1]}`, at: lineOf(m.index!) });
  // A quoted path, or a template whose `${...}` may hold quotes of its own.
  for (const m of src.matchAll(/this\.fetch\(\s*(?:'(\/api[^']*)'|`(\/api(?:[^`$]|\$\{[^}]*\})*)`)/g)) {
    // The call's own text up to its closing parenthesis (balanced), to read its method.
    let depth = 0; let end = m.index!;
    for (let i = m.index! + 'this.fetch'.length; i < src.length; i++) {
      if (src[i] === '(') depth++;
      else if (src[i] === ')') { depth--; if (depth === 0) { end = i; break; } }
    }
    const call = src.slice(m.index!, end);
    const method = /method:\s*'(\w+)'/.exec(call)?.[1] ?? 'GET';
    // A template's `${...}` is one segment (or, at the end after a `?`, a query); a query is not part of the route.
    // A `${...}` glued to the end of a segment (`/mine${qs}`) is a query; `${team-join}${path}` keeps its prefix for the local check.
    // An id is filled in as the page fills it: a profile id is a path, encoded into one segment (e2e 2026-12-28: the first
    // list refused `%2F` everywhere, so every profile read failed while this test, filling in `x`, stayed green).
    const PROFILE_ID = encodeURIComponent('github.com/humanagencyprotocol/hap-profiles/email@0.4');
    const path = (m[1] ?? m[2]).replace(/([^/])\$\{[^}]*\}$/, '$1')
      .replace(/\$\{([^}]*)\}/g, (_x, expr: string) => (/profile|\bid\b/i.test(expr) && /\/api\/(profiles|groups\/[^/]+\/profile-config)\/$/.test((m[1] ?? m[2]).slice(0, (m[1] ?? m[2]).indexOf(_x))) ? PROFILE_ID : 'x'))
      .split('?')[0];
    out.push({ method, path, at: lineOf(m.index!) });
  }
  return out;
}

/** Every .ts/.tsx file under `dir` that is not a test. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return ['node_modules', 'dist', '__tests__', '__fixtures__'].includes(e.name) ? [] : sources(p);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [p] : [];
  });
}

/**
 * Is the client method around `line` called by the page? A method counts when the page's code outside sp-client.ts names
 * it (`.name(`, or `name:` handed to a host), or when another counted method of the client calls it (`this.name(`).
 */
function methodIsCalled(src: string, line: number, outside: string): boolean {
  const lines = src.split('\n');
  const starts: Array<{ name: string; at: number }> = [];
  lines.forEach((l, i) => {
    const m = /^  (?:readonly |private |async |private async )*([A-Za-z_]\w*)\s*(?:[(<:=])/.exec(l);
    if (m && !['if', 'for', 'while', 'return', 'switch', 'constructor'].includes(m[1])) starts.push({ name: m[1], at: i + 1 });
  });
  const methodAt = (n: number) => [...starts].reverse().find((s) => s.at <= n)?.name;
  const spanOf = (name: string) => {
    const i = starts.findIndex((s) => s.name === name);
    return lines.slice(starts[i].at - 1, (starts[i + 1]?.at ?? lines.length + 1) - 1).join('\n');
  };
  const seen = new Set<string>();
  const called = (name: string): boolean => {
    if (seen.has(name)) return false;
    seen.add(name);
    if (new RegExp(`[.\\s]${name}\\b`).test(outside)) return true;
    return starts.some((s) => s.name !== name && new RegExp(`this\\.${name}\\(`).test(spanOf(s.name)) && called(s.name));
  };
  const name = methodAt(line);
  return name !== undefined && called(name);
}

/** The control plane's own /api mounts (answered locally, before the proxy), read from index.ts. */
function localMounts(index: string): string[] {
  return [...index.matchAll(/app\.(?:use|get|post|put|delete)\(\s*'(\/api\/[^']+)'/g)].map((m) => m[1]);
}
/** Mounts that answer only their own path: a local `GET /api/profiles` does not answer `/api/profiles/<id>`. */
function exactMounts(index: string): Set<string> {
  const under = new Set([...index.matchAll(/app\.use\(\s*'(\/api\/[^']+)'/g)].map((m) => m[1]));
  return new Set(localMounts(index).filter((p) => !under.has(p)));
}

describe("the page's own calls", () => {
  const src = readFileSync(SP_CLIENT, 'utf8');
  const calls = pageCalls(src);
  const index = readFileSync(join(SRC, 'index.ts'), 'utf8');
  const local = localMounts(index);
  const exact = exactMounts(index);
  const isLocal = (path: string) => local.some((p) => path === p || (!exact.has(p) && path.startsWith(`${p}/`)));

  it('finds the calls and the local mounts it is meant to check', () => {
    expect(calls.length).toBeGreaterThan(60);
    expect(local).toEqual(expect.arrayContaining(['/api/mandate', '/api/evidence', '/api/report', '/api/decrypt-proposal-content']));
  });

  it('every /api call of the page is a local route or a forwarded one', () => {
    const lost = calls.filter((c) => {
      if (isLocal(c.path)) return false;
      return !asProxyAllowed(c.method, c.path);
    });
    expect(lost.map((c) => `${c.method} ${c.path} (sp-client.ts:${c.at})`)).toEqual([]);
  });

  it('every forwarded route is one the page calls (nothing listed "just in case")', () => {
    const outside = [join(SRC, '..', '..', 'ui', 'src'), ...['approval-card', 'team-trust-walk', 'pairing'].map((p) => join(SRC, '..', '..', '..', 'packages', p, 'src'))]
      .flatMap(sources).filter((f) => f !== SP_CLIENT).map((f) => readFileSync(f, 'utf8')).join('\n');
    // A forwarded call counts only when the page really calls its method: a dead client method keeps nothing on the list.
    const forwarded = calls.filter((c) => !isLocal(c.path) && methodIsCalled(src, c.at, outside));
    const unused = AS_PROXY_ROUTES.filter((r) => !forwarded.some((c) => c.method === r.method
      && c.path.split('/').length === r.path.split('/').length
      && r.path.split('/').every((s, i) => s.startsWith(':') || s === c.path.split('/')[i])));
    expect(unused.map((r) => `${r.method} ${r.path}`)).toEqual([]);
  });
});

